import crypto from 'crypto';
import type { Request } from 'express';
import { AI_KEY_APPROVAL_MESSAGE } from '@oblihub/shared';
import { db } from '../../db';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { AppError } from '../../middleware/errorHandler';
import type { AiKeyContext } from './keyContext';
import { auditKey } from './keyAudit';

// ─── Approvals of the actions of AI access keys ──────────────────────────────
//
// An agent has no second factor. An action of a category the key's owner protected (console,
// compose, deploy, proxy), and every deletion, is filed as an approval instead of running: the exact
// request (method, path under /api, body). The owner approves it from their profile with a FRESH
// second factor. The server then replays the request ONCE over loopback, as the key (re-verified
// then: active, creator active, rights, perimeter, address). The replay carries a one-time token of
// this process (in memory), bound to the approval, the method and the path: nothing else can pass
// for it. An approval is worth that one request — never a wider one.

export { AI_KEY_APPROVAL_MESSAGE };
export const REPLAY_HEADER = 'x-oblihub-ai-replay';
const PENDING_MS = 30 * 60_000;
const RESULT_MAX = 50_000;

interface ReplayGrant { approvalId: number; keyId: number; method: string; path: string; ip: string; expiresAt: number }
const grants = new Map<string, ReplayGrant>();

/** aiKeyApi: a replay header → its grant, consumed (one use). */
export function consumeReplayGrant(req: Request): ReplayGrant | null {
  const raw = req.headers[REPLAY_HEADER];
  if (typeof raw !== 'string' || raw.length > 200) return null;
  const g = grants.get(raw);
  if (!g) return null;
  grants.delete(raw);
  if (g.expiresAt < Date.now()) return null;
  const path = req.originalUrl.replace(/^\/api(?=\/)/, '');
  if (req.method.toUpperCase() !== g.method || path !== g.path) return null;
  return g;
}

export interface KeyApproval {
  id: number;
  keyId: number;
  keyName: string;
  userId: number;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'executed' | 'failed';
  category: string;
  method: string;
  path: string;
  summary: string;
  ip: string | null;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  executedAt: string | null;
  result: unknown;
  error: string | null;
  /** The request body (the owner reviews what will run). */
  body: unknown;
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

function toApproval(r: Record<string, any>): KeyApproval {
  const parse = (v: unknown) => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return v; } })() : v);
  return {
    id: r.id, keyId: r.key_id, keyName: r.key_name, userId: r.user_id, status: r.status, category: r.category,
    method: r.method, path: r.path, summary: r.summary, ip: r.ip,
    createdAt: iso(r.created_at)!, expiresAt: iso(r.expires_at)!, decidedAt: iso(r.decided_at), executedAt: iso(r.executed_at),
    result: parse(r.result), error: r.error, body: parse(r.body),
  };
}

/** Pending requests past their deadline become 'expired'. */
async function expireOld(): Promise<void> {
  await db('ai_key_approvals').where({ status: 'pending' }).where('expires_at', '<', new Date()).update({ status: 'expired' });
}

export async function listApprovals(filter: { userId?: number; keyId?: number; id?: number; status?: string; limit?: number }): Promise<KeyApproval[]> {
  await expireOld();
  const q = db('ai_key_approvals as a').join('ai_access_keys as k', 'k.id', 'a.key_id').select('a.*', 'k.name as key_name')
    .orderBy('a.id', 'desc').limit(Math.min(200, Math.max(1, filter.limit ?? 50)));
  if (filter.userId !== undefined) q.where('a.user_id', filter.userId);
  if (filter.keyId !== undefined) q.where('a.key_id', filter.keyId);
  if (filter.id !== undefined) q.where('a.id', filter.id);
  if (filter.status) q.where('a.status', filter.status);
  return (await q).map(toApproval);
}

/** File the approval of a key's action (aiKeyApi). */
export async function fileApproval(req: Request, key: AiKeyContext, category: string, summary: string): Promise<KeyApproval> {
  const path = req.originalUrl.replace(/^\/api(?=\/)/, '');
  const [row] = await db('ai_key_approvals').insert({
    key_id: key.keyId, user_id: key.userId, status: 'pending', category,
    method: req.method.toUpperCase(), path: path.slice(0, 500),
    body: req.method === 'GET' || req.body == null ? null : JSON.stringify(req.body),
    summary: summary.slice(0, 500), ip: key.ip, expires_at: new Date(Date.now() + PENDING_MS),
  }).returning('id');
  const id = typeof row === 'object' ? row.id : row;
  auditKey({ keyId: key.keyId, userId: key.userId, ip: key.ip, surface: 'api', action: `${req.method} ${path}`, outcome: 'approval', status: 202, details: { approvalId: id, category } });
  try {
    const { emitToUser } = await import('../../socket');
    emitToUser(key.userId, 'AI_KEY_APPROVAL', { approvalId: id, keyId: key.keyId, keyName: key.keyName, category, summary });
  } catch { /* the socket layer is optional here */ }
  logger.info({ approvalId: id, keyId: key.keyId, category, path }, 'AI key action waiting for approval');
  return (await listApprovals({ id }))[0];
}

/** The owner refuses a pending request. */
export async function rejectApproval(id: number, userId: number): Promise<void> {
  const n = await db('ai_key_approvals').where({ id, user_id: userId, status: 'pending' }).update({ status: 'rejected', decided_at: new Date() });
  if (!n) throw new AppError(404, 'No pending request with this id');
}

/**
 * The owner approved (fresh second factor checked by the route): replay the request once, as the
 * key. Returns the updated approval (executed or failed).
 */
export async function approveAndRun(id: number, userId: number): Promise<KeyApproval> {
  await expireOld();
  // Atomic claim: a request is approved (and run) once.
  const n = await db('ai_key_approvals').where({ id, user_id: userId, status: 'pending' }).update({ status: 'approved', decided_at: new Date() });
  if (!n) throw new AppError(404, 'No pending request with this id (already decided or expired)');
  const row = await db('ai_key_approvals').where({ id }).first();
  const { internalCallHeaders } = await import('../../middleware/aiKeyAuth');
  const token = crypto.randomBytes(32).toString('hex');
  grants.set(token, { approvalId: id, keyId: row.key_id, method: row.method, path: row.path, ip: row.ip ?? '127.0.0.1', expiresAt: Date.now() + 60_000 });
  let status = 0;
  let body: unknown = null;
  try {
    const parsedBody = typeof row.body === 'string' ? row.body : row.body == null ? null : JSON.stringify(row.body);
    const res = await fetch(`http://127.0.0.1:${config.port}/api${row.path}`, {
      method: row.method,
      headers: { [REPLAY_HEADER]: token, ...internalCallHeaders(row.ip ?? '127.0.0.1'), ...(parsedBody == null ? {} : { 'Content-Type': 'application/json' }) },
      body: parsedBody ?? undefined,
      signal: AbortSignal.timeout(300_000),
    });
    status = res.status;
    const text = await res.text();
    try { body = text ? JSON.parse(text) : null; } catch { body = text.slice(0, RESULT_MAX); }
  } catch (err) {
    body = { error: err instanceof Error ? err.message : String(err) };
  } finally {
    grants.delete(token);
  }
  const ok = status >= 200 && status < 300;
  const capped = JSON.stringify(body ?? null);
  const stored = capped.length > RESULT_MAX ? { truncated: true, text: capped.slice(0, RESULT_MAX) } : body;
  const errText = ok ? null : String((body && typeof body === 'object' ? (body as { error?: unknown }).error : body) ?? `HTTP ${status}`).slice(0, 1000);
  await db('ai_key_approvals').where({ id }).update({
    status: ok ? 'executed' : 'failed', executed_at: new Date(), result: JSON.stringify({ status, body: stored }), error: errText,
  });
  logger.info({ approvalId: id, keyId: row.key_id, status }, 'AI key action replayed after approval');
  return (await listApprovals({ id }))[0];
}
