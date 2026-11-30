import net from 'net';

// Address entries of access keys and ban lists: exact address or CIDR, v4 / v6.

/**
 * Express `trust proxy`: every private hop is a proxy of ours, however many there are (a proxy host in
 * front of the client's nginx makes two, a hop count would then read the proxy's address). req.ip is
 * the first address that is not private, read from the right, so an X-Forwarded-For forged from the
 * internet is ignored: the proxies append the real peer after it. A client on a private network CAN
 * forge it (its own hop is trusted). A public proxy in the chain would be seen as the client.
 */
export const TRUSTED_PROXIES = 'loopback, linklocal, uniquelocal';

/** `::ffff:1.2.3.4` → `1.2.3.4`, zone ids and brackets dropped, lowercase. */
export function normalizeIp(raw: string): string {
  let s = String(raw ?? '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const pct = s.indexOf('%');
  if (pct >= 0) s = s.slice(0, pct);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  return mapped ? mapped[1] : s;
}

/** Exact IPv4 / IPv6 address or CIDR (v4 /0-32, v6 /0-128). */
export function parseIpEntry(raw: string): { ip: string; bits: number; family: 'ipv4' | 'ipv6' } | null {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 64) return null;
  const [base, bitsStr, extra] = s.split('/');
  if (extra !== undefined) return null;
  const ip = normalizeIp(base);
  const v = net.isIP(ip);
  if (!v) return null;
  // Strict dotted quad: no leading zeros (010.0.0.1 is octal to some tools).
  if (v === 4 && !ip.split('.').every((p) => /^(0|[1-9]\d{0,2})$/.test(p))) return null;
  const max = v === 4 ? 32 : 128;
  if (bitsStr === undefined) return { ip, bits: max, family: v === 4 ? 'ipv4' : 'ipv6' };
  if (!/^\d{1,3}$/.test(bitsStr)) return null;
  const bits = Number(bitsStr);
  if (bits > max) return null;
  return { ip, bits, family: v === 4 ? 'ipv4' : 'ipv6' };
}

/** Canonical text of a valid entry (normalized address, /bits only when < full). */
export function canonicalIpEntry(raw: string): string | null {
  const e = parseIpEntry(raw);
  if (!e) return null;
  const full = e.family === 'ipv4' ? 32 : 128;
  return e.bits === full ? e.ip : `${e.ip}/${e.bits}`;
}

/** Matcher over a list of entries (invalid entries are ignored: fail closed). */
export function ipMatcher(entries: readonly string[]): (ip: string) => boolean {
  const list = new net.BlockList();
  let any = false;
  for (const raw of entries) {
    const e = parseIpEntry(raw);
    if (!e) continue;
    list.addSubnet(e.ip, e.bits, e.family);
    any = true;
  }
  return (rawIp: string) => {
    if (!any) return false;
    const ip = normalizeIp(rawIp);
    const v = net.isIP(ip);
    if (!v) return false;
    try { return list.check(ip, v === 4 ? 'ipv4' : 'ipv6'); } catch { return false; }
  };
}

/**
 * Addresses of the server's own infrastructure, never banned: loopback, private ranges (Docker
 * bridges, the gateway, the LAN in front of a reverse proxy), link-local, ULA, and anything that
 * is not a valid address (fail closed: never ban what cannot be read). Mirrors banService's
 * private-address rule, so a ban the key surfaces ask for is never silently dropped by it.
 */
const INFRA = ipMatcher([
  '127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10',
  '::1/128', 'fe80::/10', 'fc00::/7',
]);
export function isInfraIp(raw: string): boolean {
  const ip = normalizeIp(raw);
  if (!net.isIP(ip)) return true;
  return INFRA(ip);
}
