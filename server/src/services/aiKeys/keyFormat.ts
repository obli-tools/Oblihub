import crypto from 'crypto';
import { AI_KEY_PREFIX } from '@oblihub/shared';

// `ohk_<id>_<43 base64url>` — only sha256(key) is stored. The prefix is Oblihub's own, never another
// Obli* app's (oak_ Obliance, obk_ Oblimint): a key of one app is never mistaken for another's.

const KEY_RE = /^ohk_([1-9]\d{0,9})_([A-Za-z0-9_-]{43})$/;
const DUMMY_HASH = crypto.createHash('sha256').update('ohk_dummy').digest();
export const NAME_RE = /^[\p{L}\p{N} ._\-()—]{1,100}$/u;

const sha256 = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest();

export function generateKey(id: number): { secret: string; hash: string; prefix: string } {
  const body = crypto.randomBytes(32).toString('base64url');
  const secret = `${AI_KEY_PREFIX}${id}_${body}`;
  return { secret, hash: sha256(secret).toString('hex'), prefix: `${AI_KEY_PREFIX}${id}_${body.slice(0, 6)}` };
}

export function parseKey(raw: string): { id: number } | null {
  const m = KEY_RE.exec(raw.trim());
  if (!m) return null;
  const id = Number(m[1]);
  return id <= 2_147_483_647 ? { id } : null;
}

/** Constant time, the same work whether the stored hash exists or not (a dummy hash then). */
export function keyMatches(raw: string, storedHex: string | null): boolean {
  const got = sha256(raw.trim());
  const expected = storedHex && /^[0-9a-f]{64}$/.test(storedHex) ? Buffer.from(storedHex, 'hex') : DUMMY_HASH;
  return crypto.timingSafeEqual(got, expected) && storedHex !== null;
}

// ── Connectors (OAuth) ───────────────────────────────────────────────────────
// Client id `oblihub-<16 base64url>` (public), client secret `ohs_<43>`; codes ohc_, access tokens
// oha_, refresh tokens ohr_ — sha256 only stored.

export const CLIENT_ID_RE = /^oblihub-[A-Za-z0-9_-]{16}$/;
export type OAuthTokenPrefix = 'ohc' | 'oha' | 'ohr';

export function hashSecret(raw: string): string {
  return sha256(raw.trim()).toString('hex');
}

export function generateConnectorClient(): { clientId: string; clientSecret: string; secretHash: string } {
  const clientId = `oblihub-${crypto.randomBytes(12).toString('base64url')}`;
  const clientSecret = `ohs_${crypto.randomBytes(32).toString('base64url')}`;
  return { clientId, clientSecret, secretHash: hashSecret(clientSecret) };
}

export function clientSecretMatches(raw: string, storedHex: string | null): boolean {
  return keyMatches(raw, storedHex);
}

export function newOAuthToken(prefix: OAuthTokenPrefix): string {
  return `${prefix}_${crypto.randomBytes(32).toString('base64url')}`;
}

export const ACCESS_TOKEN_RE = /^oha_[A-Za-z0-9_-]{43}$/;
