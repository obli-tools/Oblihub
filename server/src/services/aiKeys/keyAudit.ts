import { db } from '../../db';
import { logger } from '../../utils/logger';

// Every call made with an access key: the key, its creator, the surface (api / mcp / oauth), the
// route or tool, its target, the agent's address and the outcome. Fire and forget: an audit write
// never blocks nor fails the call. Kept 180 days (purgeOld, daily job).

export interface KeyAuditEntry {
  keyId: number | null;
  userId: number | null;
  ip: string | null;
  surface: 'api' | 'mcp' | 'oauth' | 'shell';
  action: string;
  target?: string | null;
  status?: number | null;
  outcome: 'ok' | 'refused' | 'error' | 'approval' | 'failed_auth';
  details?: Record<string, unknown> | null;
}

export function auditKey(e: KeyAuditEntry): void {
  void db('ai_key_audit').insert({
    key_id: e.keyId,
    user_id: e.userId,
    ip: e.ip ? e.ip.slice(0, 64) : null,
    surface: e.surface,
    action: e.action.slice(0, 200),
    target: e.target ? e.target.slice(0, 300) : null,
    status: e.status ?? null,
    outcome: e.outcome,
    details: e.details ? JSON.stringify(e.details) : null,
  }).catch((err: unknown) => logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'AI key audit write failed'));
}

export async function listKeyAudit(filter: { keyId?: number; userId?: number; limit?: number }): Promise<Array<Record<string, unknown>>> {
  const q = db('ai_key_audit').orderBy('id', 'desc').limit(Math.min(500, Math.max(1, filter.limit ?? 100)));
  if (filter.keyId !== undefined) q.where({ key_id: filter.keyId });
  if (filter.userId !== undefined) q.where({ user_id: filter.userId });
  return q;
}

export async function purgeOldKeyAudit(days = 180): Promise<number> {
  return db('ai_key_audit').where('at', '<', new Date(Date.now() - days * 86_400_000)).delete();
}
