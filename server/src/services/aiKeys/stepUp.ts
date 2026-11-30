import { db } from '../../db';
import { AppError } from '../../middleware/errorHandler';
import { decryptSecret, encryptSecret } from '../../utils/crypto';
import { logger } from '../../utils/logger';
import { currentStep, matchTotp, newTotpSecret, otpauthUri } from './totp';

// ─── Fresh second factor (key creation / edit, approvals of key actions) ─────
//
// Oblihub's own sign-in has no second factor; these actions ask one every time:
//   - og_ accounts (SSO Obligate): the code of their Obligate TOTP, checked by Obligate itself
//     (verify-totp, consume: a code serves once, anywhere);
//   - local accounts: a local TOTP enrolled in the profile (secret encrypted at rest, the last
//     accepted step stored: a code is accepted once).
// Without a factor the action is refused. Invalid codes are throttled per user.

export type SecondFactor = 'local' | 'obligate' | 'none';

const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 5 * 60_000;
const failures = new Map<number, number[]>();

interface UserRow {
  id: number; username: string; is_active: boolean; foreign_source: string | null; foreign_id: number | null;
  totp_enabled: boolean; totp_secret: string | null; totp_pending_secret: string | null; totp_last_step: string | number | null;
}

async function loadUser(userId: number): Promise<UserRow | undefined> {
  return db('users').where({ id: userId })
    .first('id', 'username', 'is_active', 'foreign_source', 'foreign_id', 'totp_enabled', 'totp_secret', 'totp_pending_secret', 'totp_last_step') as Promise<UserRow | undefined>;
}

function factorOf(u: UserRow): SecondFactor {
  if (u.foreign_source === 'obligate' && u.foreign_id) return 'obligate';
  if (u.totp_enabled && u.totp_secret) return 'local';
  return 'none';
}

export async function secondFactorOf(userId: number): Promise<SecondFactor> {
  const u = await loadUser(userId);
  return u ? factorOf(u) : 'none';
}

function throttled(userId: number): boolean {
  const now = Date.now();
  const list = (failures.get(userId) ?? []).filter((t) => now - t < FAILURE_WINDOW_MS);
  failures.set(userId, list);
  return list.length >= MAX_FAILURES;
}

function fail(userId: number): void {
  const list = failures.get(userId) ?? [];
  list.push(Date.now());
  failures.set(userId, list);
  if (failures.size > 10_000) failures.clear();
}

/** Accept a local TOTP code once: the step must be newer than every step accepted before. */
async function consumeLocal(u: UserRow, code: string): Promise<boolean> {
  if (!u.totp_secret) return false;
  let secret: string;
  try { secret = decryptSecret(u.totp_secret); } catch { return false; }
  const step = matchTotp(secret, code);
  if (step === null) return false;
  // Atomic: two requests carrying the same code cannot both pass.
  const n = await db('users').where({ id: u.id })
    .where(function () { this.whereNull('totp_last_step').orWhere('totp_last_step', '<', step); })
    .update({ totp_last_step: step });
  return n === 1;
}

/**
 * Check a FRESH second factor of `userId`. Throws AppError (400 no factor / 401 wrong code /
 * 429 throttled / 503 Obligate unavailable). Returns the Obligate MFA epoch of an og_ account.
 */
export async function requireFreshSecondFactor(userId: number, code: unknown): Promise<{ factor: SecondFactor; mfaEpoch: number | null }> {
  const u = await loadUser(userId);
  if (!u || !u.is_active) throw new AppError(401, 'Unauthenticated');
  const factor = factorOf(u);
  if (factor === 'none') {
    throw new AppError(400, 'Enable two-factor authentication (TOTP) on your profile first');
  }
  if (throttled(userId)) throw new AppError(429, 'Too many wrong codes, wait a few minutes');
  const c = typeof code === 'string' ? code.trim() : '';
  if (!/^\d{6}$/.test(c)) {
    throw new AppError(400, factor === 'obligate' ? 'Enter the 6-digit code of your Obligate authenticator' : 'Enter the 6-digit code of your authenticator');
  }
  if (factor === 'obligate') {
    const { obligateService } = await import('../obligate.service');
    const r = await obligateService.checkTotp(u.foreign_id as number, c);
    if (r.result === 'unavailable') throw new AppError(503, 'Obligate could not check the code now, try again');
    if (r.result !== 'valid') {
      fail(userId);
      throw new AppError(403, 'Wrong or already used code');
    }
    return { factor, mfaEpoch: r.mfaEpoch };
  }
  if (!(await consumeLocal(u, c))) {
    fail(userId);
    logger.warn({ userId }, 'Local TOTP: wrong or replayed code');
    throw new AppError(403, 'Wrong or already used code');
  }
  return { factor, mfaEpoch: null };
}

// ── Local TOTP enrolment (profile) ──────────────────────────────────────────

export const localTotp = {
  async status(userId: number): Promise<{ factor: SecondFactor; localEnabled: boolean; pending: boolean }> {
    const u = await loadUser(userId);
    if (!u) throw new AppError(404, 'User not found');
    return { factor: factorOf(u), localEnabled: !!(u.totp_enabled && u.totp_secret), pending: !!u.totp_pending_secret };
  },

  /** Start (or restart) an enrolment: a new pending secret, shown once as an otpauth URI. */
  async setup(userId: number): Promise<{ secret: string; otpauthUri: string }> {
    const u = await loadUser(userId);
    if (!u) throw new AppError(404, 'User not found');
    if (u.foreign_source === 'obligate' && u.foreign_id) throw new AppError(400, 'SSO accounts use their Obligate two-factor authentication');
    if (u.totp_enabled) throw new AppError(409, 'Two-factor authentication is already enabled');
    const secret = newTotpSecret();
    await db('users').where({ id: userId }).update({ totp_pending_secret: encryptSecret(secret) });
    return { secret, otpauthUri: otpauthUri(secret, u.username) };
  },

  /** Confirm the enrolment with a code of the pending secret. */
  async enable(userId: number, code: unknown): Promise<void> {
    const u = await loadUser(userId);
    if (!u?.totp_pending_secret) throw new AppError(400, 'Start the setup first');
    if (throttled(userId)) throw new AppError(429, 'Too many wrong codes, wait a few minutes');
    const c = typeof code === 'string' ? code.trim() : '';
    let secret: string;
    try { secret = decryptSecret(u.totp_pending_secret); } catch { throw new AppError(400, 'Start the setup again'); }
    const step = matchTotp(secret, c);
    if (step === null) {
      fail(userId);
      throw new AppError(403, 'Wrong code');
    }
    await db('users').where({ id: userId }).update({
      totp_secret: u.totp_pending_secret, totp_pending_secret: null, totp_enabled: true, totp_last_step: step,
    });
  },

  /** Turn it off with a current code. Every AI key of the account is revoked (it was created under it). */
  async disable(userId: number, code: unknown): Promise<number> {
    await requireFreshSecondFactor(userId, code);
    const u = await loadUser(userId);
    if (!u || factorOf(u) !== 'local') throw new AppError(400, 'Local two-factor authentication is not enabled');
    await db('users').where({ id: userId }).update({ totp_secret: null, totp_pending_secret: null, totp_enabled: false, totp_last_step: currentStep() });
    const { aiKeysService } = await import('./aiKeys.service');
    return aiKeysService.revokeAllForUser(userId, 'Two-factor authentication disabled');
  },
};
