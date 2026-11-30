import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import { aiKeysService, type VerifyFailure } from '../services/aiKeys/aiKeys.service';
import { keyBans } from '../services/aiKeys/keyBans';
import { normalizeIp } from '../services/aiKeys/ipEntries';
import { matchKeyRoute, needsApproval, type KeyRoute } from '../services/aiKeys/keyRoutes';
import { runGuard, applyMask, GuardRefusal } from '../services/aiKeys/keyGuards';
import { consumeReplayGrant, fileApproval, REPLAY_HEADER, AI_KEY_APPROVAL_MESSAGE } from '../services/aiKeys/keyApprovals';
import { keyStore, keySessionRole, type AiKeyContext } from '../services/aiKeys/keyContext';
import { auditKey } from '../services/aiKeys/keyAudit';
import { logger } from '../utils/logger';

// ─── Access-key authentication (MCP / key API) ───────────────────────────────
//
// Order: ban gate (banned → 403; strict regime and an address outside every key → permanent ban,
// 403) → `Authorization: Bearer ohk_…` (or a connector token on /mcp) → verification (creator's
// current rights). A failure from a gate-passing address is counted (keyBans.recordFailure: ban
// past the threshold).
//
// On success the request runs as the key's creator through a DETACHED session (no session row, no
// cookie: express-session neither saves nor sets one without a sessionID), and inside
// keyStore.run(): every guard downstream reads req.session unchanged, and the permission / team
// services narrow to the key (keyContext.ts).

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      aiKey?: AiKeyContext;
    }
  }
}

const MESSAGES: Record<VerifyFailure, string> = {
  malformed: 'Invalid access key',
  unknown: 'Invalid access key',
  revoked: 'This access key was revoked',
  expired: 'This access key has expired',
  owner_inactive: 'The account of this access key is disabled',
  no_permission: 'The creator of this access key no longer holds the permission to use AI access keys',
  ip_not_allowed: 'This access key is not allowed from your address',
  ip_required: 'This access key must be restricted to an address (IP or CIDR) before it can be used',
  no_rights: 'The creator of this access key no longer holds any of its rights',
};

function bearer(req: Request): string | null {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m ? m[1] : null;
}

// ── Calls of the MCP server into the key API (loopback) ─────────────────────
// The MCP tools call the REST routes of this same server over loopback, with the agent's key: every
// route guard runs unchanged. The agent's real address travels in X-Oblihub-Mcp-Client-Ip, believed
// ONLY when the request comes from a loopback socket AND carries this process's random secret.
const INTERNAL_SECRET = crypto.randomBytes(32).toString('hex');
const INTERNAL_HEADER = 'x-oblihub-mcp-internal';
const INTERNAL_IP_HEADER = 'x-oblihub-mcp-client-ip';

export function internalCallHeaders(clientAddress: string): Record<string, string> {
  return { [INTERNAL_HEADER]: INTERNAL_SECRET, [INTERNAL_IP_HEADER]: clientAddress };
}

function isLoopback(addr: string | undefined): boolean {
  const a = normalizeIp(addr ?? '');
  return a === '127.0.0.1' || a === '::1';
}

/** Is this a call of the MCP server into its own API (loopback socket + this process's secret)? */
export function isInternalCall(req: Request): boolean {
  const secret = req.headers[INTERNAL_HEADER];
  return typeof secret === 'string' && typeof req.headers[INTERNAL_IP_HEADER] === 'string' && isLoopback(req.socket?.remoteAddress)
    && secret.length === INTERNAL_SECRET.length
    && crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(INTERNAL_SECRET));
}

/** The agent's address: the relayed one for an internal MCP call, else req.ip (trust proxy: TRUSTED_PROXIES). */
export function keyClientIp(req: Request): string {
  if (isInternalCall(req)) return normalizeIp(String(req.headers[INTERNAL_IP_HEADER]));
  return normalizeIp(req.ip ?? req.socket?.remoteAddress ?? '');
}

// Per-key request budget (in memory): 600 requests a minute.
const KEY_BUDGET_PER_MIN = 600;
const budgets = new Map<number, { minute: number; count: number }>();
function spendBudget(keyId: number): boolean {
  const minute = Math.floor(Date.now() / 60_000);
  const b = budgets.get(keyId);
  if (!b || b.minute !== minute) {
    if (budgets.size > 10_000) budgets.clear();
    budgets.set(keyId, { minute, count: 1 });
    return true;
  }
  b.count += 1;
  return b.count <= KEY_BUDGET_PER_MIN;
}

/** Install the creator's identity on the request (detached session). */
export function installKeySession(req: Request, ctx: AiKeyContext): void {
  const noop = (cb?: (err?: unknown) => void) => {
    if (typeof cb === 'function') cb(null);
  };
  const carrier = req as unknown as { session: unknown; sessionID?: string };
  carrier.session = {
    userId: ctx.userId,
    username: ctx.username,
    role: keySessionRole(ctx),
    touch: noop, save: noop, reload: noop, destroy: noop, regenerate: noop,
  };
  delete carrier.sessionID;
  req.aiKey = ctx;
}

/**
 * Gate + key check. Answers the refusal itself and returns null, or returns the verified context
 * (nothing installed yet).
 */
export async function authenticateKey(req: Request, res: Response, surface: 'api' | 'mcp', challenge?: (req: Request) => string): Promise<AiKeyContext | null> {
  const ip = keyClientIp(req);
  const gate = await keyBans.gate(ip, surface === 'mcp' ? '/mcp' : 'the key API');
  if (!gate.allowed) {
    auditKey({ keyId: null, userId: null, ip, surface, action: `${req.method} ${req.originalUrl.split('?')[0]}`, outcome: 'refused', status: 403, details: { reason: gate.reason } });
    res.status(403).json({ success: false, error: 'Your address is banned', reason: gate.reason });
    return null;
  }
  const raw = bearer(req);
  if (!raw) {
    if (challenge) res.setHeader('WWW-Authenticate', challenge(req));
    res.status(401).json({ success: false, error: 'Access key required (Authorization: Bearer ohk_…, or a connector OAuth token)' });
    return null;
  }
  const result = await aiKeysService.verify(raw, ip);
  if (!result.ok) {
    const { banned } = await keyBans.recordFailure(ip, surface === 'mcp' ? '/mcp' : 'the key API', result.reason);
    logger.warn({ ip, surface, reason: result.reason, keyId: result.keyId, banned }, 'AI access key refused');
    auditKey({ keyId: result.keyId ?? null, userId: null, ip, surface, action: `${req.method} ${req.originalUrl.split('?')[0]}`, outcome: 'failed_auth', status: banned ? 403 : 401, details: { reason: result.reason, banned } });
    if (banned) {
      res.status(403).json({ success: false, error: 'Your address is banned', reason: 'banned' });
      return null;
    }
    if (challenge) res.setHeader('WWW-Authenticate', challenge(req));
    // ip_not_allowed comes after the secret was checked: only the key's holder learns the address we saw.
    const error = result.reason === 'ip_not_allowed' ? `${MESSAGES.ip_not_allowed} (seen as ${ip})` : MESSAGES[result.reason];
    res.status(401).json({ success: false, error, reason: result.reason });
    return null;
  }
  if (!spendBudget(result.ctx.keyId)) {
    res.setHeader('Retry-After', '60');
    res.status(429).json({ success: false, error: 'Too many requests for this access key' });
    return null;
  }
  return result.ctx;
}

/** Audit the call once the response is sent. */
function auditOnFinish(req: Request, res: Response, ctx: AiKeyContext, surface: 'api' | 'mcp'): void {
  const action = `${req.method} ${req.originalUrl.split('?')[0]}`.slice(0, 200);
  res.on('finish', () => {
    auditKey({
      keyId: ctx.keyId, userId: ctx.userId, ip: ctx.ip, surface, action,
      status: res.statusCode, outcome: res.statusCode < 400 ? 'ok' : res.statusCode === 403 ? 'refused' : 'error',
      details: isInternalCall(req) ? { via: 'mcp' } : null,
    });
  });
}

/**
 * /mcp (lot 2): key or connector token. `challenge` adds the WWW-Authenticate header MCP clients
 * expect on 401.
 */
export function aiKeyAuth(challenge?: (req: Request) => string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    let ctx: AiKeyContext | null;
    try {
      ctx = await authenticateKey(req, res, 'mcp', challenge);
    } catch (err) {
      // Fail closed: never fall through to a cookie session.
      logger.error({ err }, 'AI access key authentication error — refusing');
      if (!res.headersSent) res.status(401).json({ success: false, error: 'Access key could not be verified' });
      return;
    }
    if (!ctx) return;
    installKeySession(req, ctx);
    keyStore.run({ key: ctx }, () => next());
  };
}

/** A short description of the action, for the approval request the owner reviews. */
function describeAction(req: Request, route: KeyRoute & { params: number[] }): string {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const path = req.originalUrl.replace(/^\/api(?=\/)/, '').split('?')[0];
  if (route.scope === 'console' && typeof body.command === 'string') return `Run in container #${route.params[0]}: ${body.command.slice(0, 300)}`;
  if (path === '/managed-stacks' && req.method === 'POST') return `Create the managed stack "${String(body.name ?? '').slice(0, 80)}"`;
  if (path === '/proxy/hosts/quick-setup') return `Publish container #${String(body.containerId)} on ${(Array.isArray(body.domainNames) ? body.domainNames : []).join(', ').slice(0, 200)}`;
  return `${req.method} ${path}`;
}

/** Wrap res.json: masks secrets, and adds what the key created to its perimeter. */
function wrapAnswer(res: Response, ctx: AiKeyContext, route: KeyRoute): void {
  if (!route.mask && !route.created) return;
  const original = res.json.bind(res);
  res.json = ((payload: unknown) => {
    const ok = res.statusCode < 300 && payload && typeof payload === 'object';
    if (ok && route.created) {
      const id = Number((payload as { data?: { id?: unknown } }).data?.id);
      if (Number.isSafeInteger(id) && id > 0) {
        void (async () => {
          const { aiKeysService } = await import('../services/aiKeys/aiKeys.service');
          if (route.created === 'managed-stack') await aiKeysService.addCreatedManagedStack(ctx.keyId, id);
          else await aiKeysService.addCreatedProxyHost(ctx.keyId, id);
        })().catch((err) => logger.warn({ err, keyId: ctx.keyId, id }, 'AI key: could not record what it created'));
      }
    }
    if (ok && route.mask && 'data' in (payload as object)) {
      return original({ ...(payload as object), data: applyMask(route.mask, ctx, (payload as { data: unknown }).data) });
    }
    return original(payload);
  }) as Response['json'];
}

/** Guards, then the approval (or not), then the route — inside the key's context. */
async function proceed(req: Request, res: Response, next: NextFunction, ctx: AiKeyContext, route: KeyRoute & { params: number[] }, replayed: boolean): Promise<void> {
  installKeySession(req, ctx);
  await keyStore.run({ key: ctx }, async () => {
    try {
      if (route.guard) await runGuard(route.guard, req, ctx, route.params);
      if (!replayed && needsApproval(route, ctx.approvals)) {
        const approval = await fileApproval(req, ctx, route.approval!, describeAction(req, route));
        res.status(202).json({
          success: true,
          data: { status: 'pending_approval', approvalId: approval.id, message: AI_KEY_APPROVAL_MESSAGE, expiresAt: approval.expiresAt },
        });
        return;
      }
    } catch (err) {
      const status = err instanceof GuardRefusal ? err.status : 500;
      const message = err instanceof GuardRefusal ? err.message : 'The action could not be checked';
      if (!(err instanceof GuardRefusal)) logger.error({ err, keyId: ctx.keyId }, 'AI key guard error — refusing');
      auditKey({ keyId: ctx.keyId, userId: ctx.userId, ip: ctx.ip, surface: 'api', action: `${req.method} ${req.originalUrl.split('?')[0]}`, outcome: 'refused', status, details: { reason: 'guard', message } });
      res.status(status).json({ success: false, error: message, reason: 'guard' });
      return;
    }
    auditOnFinish(req, res, ctx, 'api');
    wrapAnswer(res, ctx, route);
    next();
  });
}

/**
 * /api with `Authorization: Bearer ohk_…` (the key API, and the MCP tools' loopback calls).
 * Requests without such a header pass through unchanged. Only the routes of KEY_ROUTES whose right
 * the key carries. A connector token works here only on the MCP tools' own loopback calls.
 */
export async function aiKeyApi(req: Request, res: Response, next: NextFunction): Promise<void> {
  // The server's own replay of an action the owner approved (keyApprovals.ts): only over loopback
  // with this process's secret and a one-time grant bound to that approval, method and path.
  if (req.headers[REPLAY_HEADER] !== undefined) {
    try {
      const grant = isInternalCall(req) ? consumeReplayGrant(req) : null;
      if (!grant) { res.status(403).json({ success: false, error: 'Invalid replay' }); return; }
      const result = await aiKeysService.verifyById(grant.keyId, grant.ip);
      if (!result.ok) { res.status(403).json({ success: false, error: MESSAGES[result.reason], reason: result.reason }); return; }
      const route = matchKeyRoute(req.method, req.path);
      if (!route || !result.ctx.scopes.includes(route.scope)) {
        res.status(403).json({ success: false, error: 'This access key no longer holds the right for this action' });
        return;
      }
      await proceed(req, res, next, result.ctx, route, true);
    } catch (err) {
      logger.error({ err }, 'approved AI key action replay error — refusing');
      if (!res.headersSent) res.status(403).json({ success: false, error: 'Invalid replay' });
    }
    return;
  }

  const raw = bearer(req);
  if (!raw || !(raw.startsWith('ohk_') || raw.startsWith('oha_'))) {
    next();
    return;
  }
  if (raw.startsWith('oha_') && !isInternalCall(req)) {
    res.status(401).json({ success: false, error: 'Connector tokens work on /mcp only', reason: 'oauth_token_on_api' });
    return;
  }
  let ctx: AiKeyContext | null;
  try {
    ctx = await authenticateKey(req, res, 'api');
  } catch (err) {
    logger.error({ err }, 'AI access key API authentication error — refusing');
    if (!res.headersSent) res.status(401).json({ success: false, error: 'Access key could not be verified' });
    return;
  }
  if (!ctx) return;
  const route = matchKeyRoute(req.method, req.path);
  if (!route) {
    auditKey({ keyId: ctx.keyId, userId: ctx.userId, ip: ctx.ip, surface: 'api', action: `${req.method} ${req.originalUrl.split('?')[0]}`, outcome: 'refused', status: 403, details: { reason: 'route_not_allowed' } });
    res.status(403).json({ success: false, error: 'This route is not available to access keys', reason: 'route_not_allowed' });
    return;
  }
  if (!ctx.scopes.includes(route.scope)) {
    auditKey({ keyId: ctx.keyId, userId: ctx.userId, ip: ctx.ip, surface: 'api', action: `${req.method} ${req.originalUrl.split('?')[0]}`, outcome: 'refused', status: 403, details: { reason: 'scope_missing', scope: route.scope } });
    res.status(403).json({ success: false, error: `This access key lacks the right "${route.scope}"`, reason: 'scope_missing' });
    return;
  }
  try {
    await proceed(req, res, next, ctx, route, false);
  } catch (err) {
    logger.error({ err }, 'AI access key API error — refusing');
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Access key request failed' });
  }
}
