import { db } from '../../db';
import { logger } from '../../utils/logger';
import { ipMatcher, isInfraIp, normalizeIp } from './ipEntries';

// ─── Bans of the key surfaces (/mcp, /api with a key, /oauth/token) ──────────
//
// Two regimes, picked from the ACTIVE keys of every user:
//  - mode A (strict): every active key carries allowed addresses. Their union is the global
//    whitelist. An address outside it that touches a key surface is banned AT ONCE, permanently
//    (intrusion attempt).
//  - mode B: at least one key is "open bar" (no address) — or there is no active key at all, so the
//    owner's first try never bans their own office. Every address is then a whitelisted one.
// In both modes a (whitelisted) address that presents a wrong / invalid / expired / revoked key, or
// a key not allowed from it, is counted; past maxFailures within the window it is banned (BAN_SEC).
//
// The bans are Oblihub's common ones (banService, source 'ai-keys'): listed and lifted in Bans,
// written to the nginx ban_map (an address banned here is refused by every proxy host too), pushed
// to Obliguard by banService (fire and forget; Obliguard must list 'oblihub' in ALLOWED_SOURCE_APPS).
// Never banned: infrastructure addresses (isInfraIp), the admin's "never ban" list and the global
// ban whitelist (banWhitelist.service, Bans page).

export const SETTINGS_KEYS = {
  forceIp: 'ai_keys_force_ip',
  neverBan: 'ai_keys_never_ban',
  maxFailures: 'ai_keys_max_failures',
} as const;
export const DEFAULT_MAX_FAILURES = 5;

const FAILURE_WINDOW_MS = 15 * 60_000;
const BAN_SEC = 24 * 60 * 60;
const CACHE_MS = 10_000;
/** Obliguard keeps an external ban 7 days at most: a permanent ban is pushed again after 6. */
const OBLIGUARD_REPUSH_MS = 6 * 24 * 60 * 60_000;
const OBLIGUARD_PUSH_SPAN_MS = 7 * 24 * 60 * 60_000;

export type GateVerdict =
  | { allowed: true; whitelisted: boolean }
  | { allowed: false; reason: 'banned' | 'intrusion' };

/** Pure: the regime from the allowed-address lists of the active keys (exported for the tests). */
export function regimeOf(activeKeyIps: ReadonlyArray<readonly string[]>): { strict: boolean; whitelist: (ip: string) => boolean } {
  const all: string[] = [];
  let openBar = activeKeyIps.length === 0;
  for (const ips of activeKeyIps) {
    if (ips.length === 0) openBar = true;
    all.push(...ips);
  }
  return { strict: !openBar, whitelist: ipMatcher(all) };
}

class KeyBans {
  private banned = new Map<string, { until: number | null; at: number }>();
  private failures = new Map<string, number[]>();
  private regime: { strict: boolean; whitelist: (ip: string) => boolean; at: number } | null = null;
  private neverBan: { match: (ip: string) => boolean; at: number } | null = null;

  /** Keys changed (created, revoked, addresses edited) or settings changed: re-read. */
  invalidate(): void {
    this.regime = null;
    this.neverBan = null;
  }

  private async loadRegime(): Promise<{ strict: boolean; whitelist: (ip: string) => boolean }> {
    if (this.regime && Date.now() - this.regime.at < CACHE_MS) return this.regime;
    const rows = await db('ai_access_keys as k')
      .join('users as u', 'u.id', 'k.user_id')
      .whereNull('k.revoked_at')
      .where(function () { this.whereNull('k.expires_at').orWhere('k.expires_at', '>', new Date()); })
      .where('u.is_active', true)
      .select('k.allowed_ips') as Array<{ allowed_ips: unknown }>;
    const lists = rows.map((r) => (Array.isArray(r.allowed_ips) ? (r.allowed_ips as unknown[]).filter((x): x is string => typeof x === 'string') : []));
    this.regime = { ...regimeOf(lists), at: Date.now() };
    return this.regime;
  }

  private async neverBanMatch(ip: string): Promise<boolean> {
    if (!this.neverBan || Date.now() - this.neverBan.at > CACHE_MS) {
      const { appConfigService } = await import('../appConfig.service');
      let list: string[] = [];
      try {
        const raw = await appConfigService.get(SETTINGS_KEYS.neverBan);
        const parsed = raw ? JSON.parse(raw) : [];
        if (Array.isArray(parsed)) list = parsed.filter((x) => typeof x === 'string');
      } catch { /* unreadable setting = empty list */ }
      this.neverBan = { match: ipMatcher(list), at: Date.now() };
    }
    return this.neverBan.match(ip);
  }

  async exempt(ip: string): Promise<boolean> {
    if (isInfraIp(ip) || (await this.neverBanMatch(ip))) return true;
    const { banWhitelistService } = await import('../banWhitelist.service');
    return banWhitelistService.isWhitelisted(ip);
  }

  async isBanned(ip: string): Promise<boolean> {
    const now = Date.now();
    const hit = this.banned.get(ip);
    if (hit && now - hit.at < CACHE_MS) return hit.until === null || hit.until > now;
    const row = await db('banned_ips').where({ ip, is_active: true }).first('banned_until') as { banned_until: Date | null } | undefined;
    // until: null = permanent, 0 = not banned.
    const until = row ? (row.banned_until ? new Date(row.banned_until).getTime() : null) : 0;
    if (this.banned.size > 10_000) this.banned.clear();
    this.banned.set(ip, { until, at: now });
    return until === null || until > now;
  }

  /**
   * Before any key is looked at. Banned → refused. Strict regime and the address is outside the
   * global whitelist → banned now (permanent) and refused. Exempt addresses always pass; the key
   * check still applies to them.
   */
  async gate(rawIp: string, surface: string): Promise<GateVerdict> {
    const ip = normalizeIp(rawIp);
    if (await this.exempt(ip)) return { allowed: true, whitelisted: true };
    if (await this.isBanned(ip)) return { allowed: false, reason: 'banned' };
    const regime = await this.loadRegime();
    if (!regime.strict) return { allowed: true, whitelisted: false };
    if (regime.whitelist(ip)) return { allowed: true, whitelisted: true };
    await this.ban(ip, null, `Access attempt on ${surface} from an address outside every AI access key (intrusion attempt)`);
    return { allowed: false, reason: 'intrusion' };
  }

  /** A wrong / invalid / expired / revoked key, or a key used from an address it does not allow. */
  async recordFailure(rawIp: string, surface: string, why: string): Promise<{ banned: boolean }> {
    const ip = normalizeIp(rawIp);
    if (await this.exempt(ip)) return { banned: false };
    const now = Date.now();
    const list = (this.failures.get(ip) ?? []).filter((t) => now - t < FAILURE_WINDOW_MS);
    list.push(now);
    this.failures.set(ip, list);
    if (this.failures.size > 10_000) this.failures.clear();
    if (list.length < (await this.maxFailures())) return { banned: false };
    this.failures.delete(ip);
    await this.ban(ip, BAN_SEC, `${list.length} failed AI access-key attempts on ${surface} (${why})`);
    return { banned: true };
  }

  async maxFailures(): Promise<number> {
    const { appConfigService } = await import('../appConfig.service');
    const n = Number(await appConfigService.get(SETTINGS_KEYS.maxFailures));
    return Number.isInteger(n) && n >= 1 && n <= 100 ? n : DEFAULT_MAX_FAILURES;
  }

  /** Common ban (banService: dedup, Obliguard push) + nginx ban_map refresh. `seconds` null = permanent. */
  private async ban(ip: string, seconds: number | null, reason: string): Promise<void> {
    const { banService } = await import('../ban.service');
    const ban = await banService.create({ ip, reason, sourceType: 'ai-keys', banDurationSeconds: seconds });
    this.banned.set(ip, { until: seconds === null ? null : Date.now() + seconds * 1000, at: Date.now() });
    logger.warn({ ip, permanent: seconds === null, recorded: !!ban }, 'AI access keys: address banned');
    if (ban) {
      try {
        const { nginxService } = await import('../nginx.service');
        await nginxService.writeBanMap();
      } catch (err) {
        logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'AI access keys: ban_map refresh failed');
      }
    }
  }

  /** A ban was lifted (Bans page): forget the cached verdict and the failures of that address. */
  forget(ip: string): void {
    const n = normalizeIp(ip);
    this.banned.delete(n);
    this.failures.delete(n);
  }

  /**
   * Obliguard caps an external ban at 7 days: push the PERMANENT ai-keys bans again before that
   * (and the ones never confirmed). Periodic job (index.ts).
   */
  async refreshObliguard(): Promise<number> {
    const rows = await db('banned_ips')
      .where({ source_type: 'ai-keys', is_active: true })
      .whereNull('banned_until')
      .where(function () {
        this.whereNull('sent_to_obliguard_at').orWhere('sent_to_obliguard_at', '<', new Date(Date.now() - OBLIGUARD_REPUSH_MS));
      })
      .limit(100);
    if (rows.length === 0) return 0;
    const { obliguardHubService } = await import('../obliguardHub.service');
    const { banService } = await import('../ban.service');
    for (const r of rows) {
      const ban = await banService.getById(r.id as number);
      if (!ban) continue;
      // Obliguard needs an end date: the next 7 days, pushed again before they run out.
      await obliguardHubService.sendBan({ ...ban, bannedUntil: new Date(Date.now() + OBLIGUARD_PUSH_SPAN_MS).toISOString() });
    }
    return rows.length;
  }
}

export const keyBans = new KeyBans();
