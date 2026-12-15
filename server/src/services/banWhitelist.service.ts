import { appConfigService } from './appConfig.service';
import { canonicalIpEntry, ipMatcher, parseIpEntry } from './aiKeys/ipEntries';
import { AppError } from '../middleware/errorHandler';
import { logger } from '../utils/logger';
import type { BanWhitelistEntry } from '@oblihub/shared';

/**
 * Global ban whitelist: addresses / CIDR ranges that are NEVER banned, whatever the source
 * (honeypot, manual ban, AI keys, …). Stored in app_config `ban_whitelist` as JSON
 * `[{ entry, note }]`, written only through PUT /api/bans/whitelist (validated here; the generic
 * Settings PATCH refuses the key).
 *
 * Enforced in banService: create() drops a whitelisted address, listActiveIps() (nginx ban_map)
 * and isBanned() skip one, and saving the list lifts the active bans it now covers (unban →
 * Obliguard delete-through). keyBans.exempt() reads it too.
 */
export const BAN_WHITELIST_KEY = 'ban_whitelist';
export const BAN_WHITELIST_MAX = 500;
const NOTE_MAX = 200;
const CACHE_MS = 10_000;

let cache: { entries: BanWhitelistEntry[]; match: (ip: string) => boolean; at: number } | null = null;

function parseStored(raw: string | null): BanWhitelistEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: BanWhitelistEntry[] = [];
    for (const item of parsed) {
      const entry = canonicalIpEntry(typeof item === 'string' ? item : item?.entry);
      if (!entry) continue;
      const note = typeof item?.note === 'string' ? item.note.slice(0, NOTE_MAX) : '';
      out.push({ entry, note });
    }
    return out;
  } catch {
    return [];
  }
}

async function load(): Promise<NonNullable<typeof cache>> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  const entries = parseStored(await appConfigService.get(BAN_WHITELIST_KEY));
  cache = { entries, match: ipMatcher(entries.map((e) => e.entry)), at: Date.now() };
  return cache;
}

/** Validate and canonicalize an admin-supplied list. Throws 400 with the offending entry. */
export function normalizeWhitelist(input: unknown): BanWhitelistEntry[] {
  if (!Array.isArray(input)) throw new AppError(400, 'entries must be a list');
  const seen = new Set<string>();
  const out: BanWhitelistEntry[] = [];
  for (const item of input) {
    const rawEntry = typeof item === 'string' ? item : (item as { entry?: unknown })?.entry;
    const rawNote = typeof item === 'string' ? '' : (item as { note?: unknown })?.note;
    if (typeof rawEntry !== 'string' || !rawEntry.trim()) continue;
    const entry = canonicalIpEntry(rawEntry.trim());
    if (!entry) throw new AppError(400, `Invalid address or CIDR range: ${rawEntry.trim().slice(0, 64)}`);
    // A huge range would switch banning off for a whole part of the internet: refuse it.
    const parsed = parseIpEntry(entry)!;
    if (parsed.bits < (parsed.family === 'ipv4' ? 8 : 16)) {
      throw new AppError(400, `Range too wide for a whitelist: ${entry} (at most /8 in IPv4, /16 in IPv6)`);
    }
    if (seen.has(entry)) continue;
    seen.add(entry);
    if (rawNote != null && typeof rawNote !== 'string') throw new AppError(400, 'note must be text');
    out.push({ entry, note: (rawNote ?? '').trim().slice(0, NOTE_MAX) });
  }
  if (out.length > BAN_WHITELIST_MAX) throw new AppError(400, `At most ${BAN_WHITELIST_MAX} whitelist entries`);
  return out;
}

export const banWhitelistService = {
  async list(): Promise<BanWhitelistEntry[]> {
    return (await load()).entries;
  },

  async isWhitelisted(ip: string): Promise<boolean> {
    try {
      return (await load()).match(ip);
    } catch (err) {
      // Unreadable setting: never block a ban path on it, but say so.
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'ban whitelist unreadable');
      return false;
    }
  },

  /** Synchronous matcher over the current list (one read), for filtering many addresses. */
  async matcher(): Promise<(ip: string) => boolean> {
    return (await load()).match;
  },

  /**
   * Replace the list, then lift every active ban it now covers (kept in the audit trail as
   * inactive, deleted from Obliguard) and rewrite the nginx ban_map. Returns the lifted count.
   */
  async replace(input: unknown): Promise<{ entries: BanWhitelistEntry[]; lifted: number }> {
    const entries = normalizeWhitelist(input);
    await appConfigService.set(BAN_WHITELIST_KEY, JSON.stringify(entries));
    cache = null;
    const { db } = await import('../db');
    const { banService } = await import('./ban.service');
    const match = ipMatcher(entries.map((e) => e.entry));
    const active = await db('banned_ips').where({ is_active: true }).select('id', 'ip') as Array<{ id: number; ip: string }>;
    let lifted = 0;
    for (const row of active) {
      if (match(row.ip) && (await banService.unban(row.id))) lifted++;
    }
    const { keyBans } = await import('./aiKeys/keyBans');
    keyBans.invalidate();
    const { nginxService } = await import('./nginx.service');
    await nginxService.writeBanMap().catch((err) => {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'ban_map rewrite after whitelist change failed');
    });
    if (lifted) logger.info({ lifted }, 'Ban whitelist saved: active bans on whitelisted addresses lifted');
    return { entries, lifted };
  },
};
