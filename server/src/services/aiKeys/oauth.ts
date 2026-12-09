import crypto from 'crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { aiConnectorRedirectAllowed, type AiOAuthAuthorizeInfo } from '@oblihub/shared';
import { db } from '../../db';
import { AppError } from '../../middleware/errorHandler';
import { requireAuth } from '../../middleware/auth';
import { logger } from '../../utils/logger';
import { keyBans } from './keyBans';
import { aiKeysService, type KeyRow } from './aiKeys.service';
import { CLIENT_ID_RE, clientSecretMatches, hashSecret, newOAuthToken } from './keyFormat';
import { auditKey } from './keyAudit';

// ─────────────────────────────────────────────────────────────────────────────
// OAuth 2.1 authorization server of the MCP connectors (AI access keys of kind 'connector'), as
// the MCP authorization spec expects it (2025-06-18) — the Obliance / Oblimint model:
//
//   GET  /.well-known/oauth-protected-resource[/mcp]    RFC 9728 (resource /mcp)
//   GET  /.well-known/oauth-authorization-server[/mcp]  RFC 8414
//   GET  /oauth/authorize          the SPA consent page (client OAuthAuthorizePage)
//   GET  /api/ai-keys/oauth/authorize   (session) what the consent page shows
//   POST /api/ai-keys/oauth/authorize   (session) approve / deny → { redirectUrl }
//   POST /oauth/token              authorization_code (PKCE S256) | refresh_token
//
// Confidential pre-registered clients only (client id / secret shown once when the connector is
// created; claude.ai « Advanced settings », or another AI client): no dynamic registration. Redirect
// URIs: the connector's own list (oauth_redirect_uris, set by its owner with a fresh second factor),
// by default Claude's callbacks (AI_CONNECTOR_REDIRECT_URIS), plus loopback. Only the connector's OWNER may approve it: the
// tokens act as the key, i.e. its creator's current rights within its rights and perimeter
// (aiKeysService.verifyAccessToken → contextFor, every request). Codes live 5 min and are single
// use, access tokens 1 h, refresh tokens 60 days and rotate at each use — a code or refresh token
// presented twice revokes everything of its authorization (stolen copy). The token endpoint is a key
// surface: banned addresses are refused there and failed client authentications count towards a ban.
// ─────────────────────────────────────────────────────────────────────────────

const CODE_TTL_MS = 5 * 60_000;
export const ACCESS_TTL_SEC = 3600;
const REFRESH_TTL_MS = 60 * 86_400_000;

/** Origin the OAuth URLs are built on: APP_URL, else the request's own (behind our trusted proxies). */
export function oauthOrigin(req: Request): string {
  const app = (process.env.APP_URL ?? '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[^/\s]+$/.test(app)) return app;
  return `${req.protocol}://${req.get('host') ?? 'localhost'}`;
}

export function resourceMetadataUrl(req: Request): string {
  return `${oauthOrigin(req)}/.well-known/oauth-protected-resource`;
}

/** WWW-Authenticate of /mcp on 401 (RFC 9728: where a connector finds the authorization server). */
export function mcpChallenge(req: Request): string {
  return `Bearer realm="oblihub-mcp", resource_metadata="${resourceMetadataUrl(req)}"`;
}

async function loadConnector(clientId: unknown): Promise<KeyRow | null> {
  if (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId)) return null;
  const row = await db('ai_access_keys').where({ oauth_client_id: clientId, kind: 'connector' }).first() as KeyRow | undefined;
  if (!row || row.revoked_at) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return null;
  return row;
}

const str = (v: unknown, max = 2048): string => (typeof v === 'string' ? v.slice(0, max) : '');

interface AuthorizeParams { clientId: string; redirectUri: string; state: string; codeChallenge: string }

/** Checks an authorization request. Errors about the client or the redirect URI are shown on the page (never redirected: RFC 6749 §4.1.2.1). */
async function checkAuthorize(q: Record<string, unknown>, userId: number): Promise<{ p: AuthorizeParams; connector: KeyRow }> {
  const connector = await loadConnector(q.client_id);
  if (!connector) throw new AppError(400, 'Unknown, expired or revoked connector (client_id)');
  if (connector.user_id !== userId) throw new AppError(403, 'Only the account that created this connector can authorize it');
  const redirectUri = str(q.redirect_uri);
  const own = Array.isArray(connector.oauth_redirect_uris) ? (connector.oauth_redirect_uris as unknown[]).filter((u): u is string => typeof u === 'string') : null;
  if (!redirectUri || !aiConnectorRedirectAllowed(redirectUri, own)) throw new AppError(400, 'This redirect address is not allowed for a connector');
  if (str(q.response_type) !== 'code') throw new AppError(400, 'Only response_type=code is supported');
  const codeChallenge = str(q.code_challenge, 256);
  if (str(q.code_challenge_method) !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
    throw new AppError(400, 'PKCE is required (code_challenge_method=S256)');
  }
  return { p: { clientId: str(q.client_id), redirectUri, state: str(q.state, 1024), codeChallenge }, connector };
}

function withParams(uri: string, params: Record<string, string>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return u.toString();
}

export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const computed = Buffer.from(crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url'));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && crypto.timingSafeEqual(computed, expected);
}

interface TokenRow {
  id: number; key_id: number; kind: string; family: string; code_challenge: string | null;
  redirect_uri: string | null; expires_at: Date | string; used_at: Date | string | null;
}

type TokenResponse = { status: number; body: Record<string, unknown> };

async function issue(connector: KeyRow, family: string, ip: string): Promise<TokenResponse> {
  // The same checks as every MCP request (owner active, rights, address…).
  const ctx = await aiKeysService.contextFor(connector, ip);
  if (!ctx.ok) {
    if (ctx.reason !== 'ip_not_allowed') await db('ai_key_oauth_tokens').where({ family }).del();
    return { status: 400, body: { error: 'invalid_grant', error_description: `This connector cannot be used now (${ctx.reason})` } };
  }
  const access = newOAuthToken('oha');
  const refresh = newOAuthToken('ohr');
  await db.transaction(async (trx) => {
    // Older access tokens of the authorization stop with the rotation.
    await trx('ai_key_oauth_tokens').where({ family, kind: 'access' }).del();
    await trx('ai_key_oauth_tokens').insert([
      { key_id: connector.id, kind: 'access', token_hash: hashSecret(access), family, expires_at: new Date(Date.now() + ACCESS_TTL_SEC * 1000) },
      { key_id: connector.id, kind: 'refresh', token_hash: hashSecret(refresh), family, expires_at: new Date(Date.now() + REFRESH_TTL_MS) },
    ]);
  });
  return {
    status: 200,
    body: { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_SEC, refresh_token: refresh, scope: ctx.ctx.scopes.join(' ') },
  };
}

export const oauthService = {
  /** GET /api/ai-keys/oauth/authorize: the consent page. */
  async authorizeInfo(userId: number, q: Record<string, unknown>): Promise<AiOAuthAuthorizeInfo> {
    const { p, connector } = await checkAuthorize(q, userId);
    const key = (await aiKeysService.get(connector.id))!;
    const stackNames = key.stackScope === 'all'
      ? []
      : await db('stacks').whereIn('id', key.stackIds.length ? key.stackIds : [-1]).orderBy('name').pluck('name') as string[];
    return {
      connector: {
        id: key.id, name: key.name, scopes: key.scopes, stackScope: key.stackScope, stackNames,
        domains: key.domains, domainScope: key.domainScope, approvals: key.approvals, allowedIps: key.allowedIps,
      },
      redirectHost: new URL(p.redirectUri).host,
    };
  },

  /** POST /api/ai-keys/oauth/authorize: approve (code) or deny; the page then goes to redirectUrl. */
  async authorize(req: Request, userId: number, body: Record<string, unknown>): Promise<{ redirectUrl: string }> {
    const { p, connector } = await checkAuthorize(body, userId);
    const iss = oauthOrigin(req);
    if (body.approve !== true) {
      return { redirectUrl: withParams(p.redirectUri, { error: 'access_denied', state: p.state, iss }) };
    }
    const code = newOAuthToken('ohc');
    await db('ai_key_oauth_tokens').insert({
      key_id: connector.id, kind: 'code', token_hash: hashSecret(code), family: crypto.randomUUID(),
      code_challenge: p.codeChallenge, redirect_uri: p.redirectUri, expires_at: new Date(Date.now() + CODE_TTL_MS),
    });
    auditKey({ keyId: connector.id, userId, ip: req.ip ?? null, surface: 'oauth', action: 'connector authorized', target: new URL(p.redirectUri).host, outcome: 'ok' });
    return { redirectUrl: withParams(p.redirectUri, { code, state: p.state, iss }) };
  },

  /** POST /oauth/token → token response, or an OAuth error (RFC 6749 §5.2). */
  async token(body: Record<string, unknown>, authorization: string | undefined, ip: string): Promise<TokenResponse> {
    const fail = (status: number, error: string, description: string): TokenResponse => ({ status, body: { error, error_description: description } });
    // Client authentication: client_secret_basic or client_secret_post.
    let clientId = str(body.client_id, 128);
    let secret = str(body.client_secret, 256);
    const basic = typeof authorization === 'string' && /^Basic\s+/i.test(authorization) ? authorization.replace(/^Basic\s+/i, '') : '';
    if (basic) {
      const decoded = Buffer.from(basic, 'base64').toString('utf8');
      const i = decoded.indexOf(':');
      if (i > 0) {
        try { clientId = decodeURIComponent(decoded.slice(0, i)); secret = decodeURIComponent(decoded.slice(i + 1)); } catch { /* invalid client below */ }
      }
    }
    const connector = await loadConnector(clientId);
    const secretOk = clientSecretMatches(secret, connector?.oauth_secret_hash ?? null); // same work whatever the client
    if (!connector || !secretOk) {
      const { banned } = await keyBans.recordFailure(ip, '/oauth/token', 'invalid_client');
      logger.warn({ ip, banned }, 'oauth: client authentication refused');
      auditKey({ keyId: connector?.id ?? null, userId: null, ip, surface: 'oauth', action: 'token', outcome: 'failed_auth', status: 401, details: { banned } });
      return fail(401, 'invalid_client', 'Unknown client or wrong client secret');
    }

    // Housekeeping: rows of this connector expired for a day.
    db('ai_key_oauth_tokens').where({ key_id: connector.id }).where('expires_at', '<', new Date(Date.now() - 86_400_000)).del()
      .catch((err: unknown) => logger.warn({ err }, 'oauth: cleanup failed'));

    const grant = str(body.grant_type, 64);
    if (grant === 'authorization_code') {
      const code = str(body.code, 128);
      const row = code ? await db('ai_key_oauth_tokens').where({ token_hash: hashSecret(code), kind: 'code', key_id: connector.id }).first() as TokenRow | undefined : undefined;
      if (!row) return fail(400, 'invalid_grant', 'Unknown authorization code');
      if (row.used_at) {
        await db('ai_key_oauth_tokens').where({ family: row.family }).del(); // code replayed: revoke what it produced
        return fail(400, 'invalid_grant', 'Authorization code already used');
      }
      if (new Date(row.expires_at).getTime() <= Date.now()) return fail(400, 'invalid_grant', 'Authorization code expired');
      if (str(body.redirect_uri) !== row.redirect_uri) return fail(400, 'invalid_grant', 'redirect_uri does not match the authorization request');
      if (!pkceMatches(str(body.code_verifier, 256), row.code_challenge ?? '')) return fail(400, 'invalid_grant', 'PKCE verification failed');
      const used = await db('ai_key_oauth_tokens').where({ id: row.id }).whereNull('used_at').update({ used_at: db.fn.now() });
      if (!used) return fail(400, 'invalid_grant', 'Authorization code already used');
      return issue(connector, row.family, ip);
    }

    if (grant === 'refresh_token') {
      const raw = str(body.refresh_token, 128);
      const row = raw ? await db('ai_key_oauth_tokens').where({ token_hash: hashSecret(raw), kind: 'refresh', key_id: connector.id }).first() as TokenRow | undefined : undefined;
      if (!row) return fail(400, 'invalid_grant', 'Unknown or revoked refresh token');
      if (row.used_at) {
        await db('ai_key_oauth_tokens').where({ family: row.family }).del(); // rotated token replayed: revoke the authorization
        logger.warn({ keyId: connector.id }, 'oauth: refresh token reused, authorization revoked');
        return fail(400, 'invalid_grant', 'Refresh token already used: the authorization is revoked');
      }
      if (new Date(row.expires_at).getTime() <= Date.now()) return fail(400, 'invalid_grant', 'Refresh token expired');
      const used = await db('ai_key_oauth_tokens').where({ id: row.id }).whereNull('used_at').update({ used_at: db.fn.now() });
      if (!used) return fail(400, 'invalid_grant', 'Refresh token already used');
      return issue(connector, row.family, ip);
    }

    return fail(400, 'unsupported_grant_type', 'grant_type is authorization_code or refresh_token');
  },
};

// ── HTTP ─────────────────────────────────────────────────────────────────────

/** Public part, mounted at the root (no session). */
export const oauthPublicRouter = Router({ caseSensitive: true });

const publicJson = (res: Response, body: unknown) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json(body);
};

oauthPublicRouter.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (req, res) => {
  const origin = oauthOrigin(req);
  publicJson(res, { resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ['header'], resource_name: 'Oblihub' });
});

oauthPublicRouter.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp'], (req, res) => {
  const origin = oauthOrigin(req);
  publicJson(res, {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    authorization_response_iss_parameter_supported: true,
    scopes_supported: [],
  });
});

// Form bodies (RFC 6749) or JSON. No cookie is involved: the client secret, the single-use code and
// PKCE authenticate the request.
oauthPublicRouter.post('/oauth/token', express.urlencoded({ extended: false, limit: '16kb' }), async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    const { keyClientIp } = await import('../../middleware/aiKeyAuth');
    const ip = keyClientIp(req);
    const gate = await keyBans.gate(ip, '/oauth/token');
    if (!gate.allowed) {
      res.status(403).json({ error: 'access_denied', error_description: 'Your address is banned' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const out = await oauthService.token(body, req.headers.authorization, ip);
    if (out.status === 401) res.setHeader('WWW-Authenticate', 'Basic realm="oblihub"');
    res.status(out.status).json(out.body);
  } catch (err) { next(err); }
});

/** Session part: /api/ai-keys/oauth (cookie users; a key never reaches it). */
export const oauthApiRouter = Router({ caseSensitive: true });
oauthApiRouter.use(requireAuth);
oauthApiRouter.use((req: Request, _res: Response, next: NextFunction) => {
  if (req.aiKey) return next(new AppError(403, 'An access key cannot authorize a connector'));
  next();
});

oauthApiRouter.get('/authorize', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: await oauthService.authorizeInfo(req.session.userId!, req.query as Record<string, unknown>) });
  } catch (err) { next(err); }
});

oauthApiRouter.post('/authorize', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: await oauthService.authorize(req, req.session.userId!, (req.body ?? {}) as Record<string, unknown>) });
  } catch (err) { next(err); }
});
