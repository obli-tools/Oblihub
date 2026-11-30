import crypto from 'crypto';

// RFC 6238 TOTP (SHA-1, 6 digits, 30 s) + RFC 4648 base32 — what every authenticator app reads
// from an otpauth:// URI. No dependency.

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const TOTP_PERIOD_SEC = 30;

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer | null {
  const clean = s.replace(/[\s=]/g, '').toUpperCase();
  if (!/^[A-Z2-7]+$/.test(clean)) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new random secret (160 bits, base32). */
export function newTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

/** The code of `step` (HOTP of the time counter). */
export function totpCode(secretB32: string, step: number): string {
  const key = base32Decode(secretB32);
  if (!key) throw new Error('Invalid TOTP secret');
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', key).update(counter).digest();
  const off = h[h.length - 1] & 15;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 1_000_000).padStart(6, '0');
}

export function currentStep(nowMs = Date.now()): number {
  return Math.floor(nowMs / 1000 / TOTP_PERIOD_SEC);
}

/**
 * The step a 6-digit code matches within ±`window` steps of now, or null. Constant work over the
 * window (every candidate is computed and compared in constant time).
 */
export function matchTotp(secretB32: string, code: string, nowMs = Date.now(), window = 1): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = currentStep(nowMs);
  let found: number | null = null;
  for (let d = -window; d <= window; d++) {
    const step = now + d;
    const ok = crypto.timingSafeEqual(Buffer.from(totpCode(secretB32, step)), Buffer.from(code));
    if (ok && found === null) found = step;
  }
  return found;
}

/** otpauth:// URI for the QR code of the profile. */
export function otpauthUri(secretB32: string, account: string, issuer = 'Oblihub'): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${TOTP_PERIOD_SEC}`;
}
