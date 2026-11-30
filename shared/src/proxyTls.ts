/**
 * Per proxy host TLS profile, security headers, and the guard against "Advanced config" lines that
 * duplicate a directive Oblihub already generates (nginx refuses a duplicate `ssl_ciphers` in a
 * `server`, and a second `client_max_body_size` the same way).
 */

export type TlsProfile = 'modern' | 'legacy-windows' | 'custom';
export type TlsProtocol = 'TLSv1.2' | 'TLSv1.3';

export const TLS_PROTOCOLS: TlsProtocol[] = ['TLSv1.2', 'TLSv1.3'];

/** TLS 1.2 suites of the Modern profile (TLS 1.3 suites are not set by ssl_ciphers). */
export const TLS_MODERN_CIPHERS =
  'ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384';

/**
 * Appended by "Old Windows compatible": the CBC suites Schannel of Windows 7 / 2008 R2 / 2012 R2
 * can negotiate with an RSA certificate (no ECDHE-RSA + AES-GCM there). Listed after the GCM ones
 * with server preference on, so recent clients keep GCM.
 */
export const TLS_LEGACY_WINDOWS_EXTRA_CIPHERS =
  'ECDHE-RSA-AES256-SHA384:ECDHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA:ECDHE-RSA-AES128-SHA';

export interface TlsHostFields {
  tlsProfile?: TlsProfile | null;
  tlsProtocols?: TlsProtocol[] | null;
  tlsCiphers?: string | null;
  tlsPreferServerCiphers?: boolean | null;
}

export interface TlsSettings {
  protocols: TlsProtocol[];
  ciphers: string;
  preferServerCiphers: boolean;
}

export const TLS_PROFILE_LABELS: Record<TlsProfile, string> = {
  modern: 'Modern (TLS 1.2 + 1.3, ECDHE + AES-GCM)',
  'legacy-windows': 'Old Windows compatible (adds ECDHE-RSA CBC suites)',
  custom: 'Custom',
};

const CIPHERS_RE = /^[A-Za-z0-9!+@:._=-]+$/;

/** Throws an Error with an operator-facing message. Returns normalised custom fields. */
export function validateTlsFields(f: TlsHostFields): Required<TlsHostFields> {
  const profile = f.tlsProfile ?? 'modern';
  if (!['modern', 'legacy-windows', 'custom'].includes(profile)) throw new Error(`Unknown TLS profile "${String(profile)}"`);
  if (profile !== 'custom') return { tlsProfile: profile, tlsProtocols: null, tlsCiphers: null, tlsPreferServerCiphers: null };
  const protocols = [...new Set(f.tlsProtocols ?? [])];
  if (protocols.length === 0) throw new Error('Custom TLS: pick at least one protocol');
  if (protocols.some((p) => !TLS_PROTOCOLS.includes(p))) throw new Error('Custom TLS: protocols must be TLSv1.2 and/or TLSv1.3');
  const ciphers = (f.tlsCiphers ?? '').trim();
  if (protocols.includes('TLSv1.2')) {
    if (!ciphers) throw new Error('Custom TLS: a cipher list is required with TLS 1.2');
    if (ciphers.length > 2000 || !CIPHERS_RE.test(ciphers)) throw new Error('Custom TLS: the cipher list may only hold OpenSSL cipher names separated by ":"');
  } else if (ciphers && (ciphers.length > 2000 || !CIPHERS_RE.test(ciphers))) {
    throw new Error('Custom TLS: the cipher list may only hold OpenSSL cipher names separated by ":"');
  }
  return {
    tlsProfile: 'custom',
    tlsProtocols: TLS_PROTOCOLS.filter((p) => protocols.includes(p)),
    tlsCiphers: ciphers || null,
    tlsPreferServerCiphers: !!f.tlsPreferServerCiphers,
  };
}

/** What nginx gets for a host. Never throws: an invalid stored custom profile falls back to Modern. */
export function resolveTlsSettings(f: TlsHostFields): TlsSettings {
  const modern: TlsSettings = { protocols: ['TLSv1.2', 'TLSv1.3'], ciphers: TLS_MODERN_CIPHERS, preferServerCiphers: false };
  switch (f.tlsProfile ?? 'modern') {
    case 'legacy-windows':
      return { protocols: ['TLSv1.2', 'TLSv1.3'], ciphers: `${TLS_MODERN_CIPHERS}:${TLS_LEGACY_WINDOWS_EXTRA_CIPHERS}`, preferServerCiphers: true };
    case 'custom':
      try {
        const v = validateTlsFields(f);
        return { protocols: v.tlsProtocols!, ciphers: v.tlsCiphers ?? TLS_MODERN_CIPHERS, preferServerCiphers: !!v.tlsPreferServerCiphers };
      } catch {
        return modern;
      }
    default:
      return modern;
  }
}

// ── Security headers ──

export type FrameOptions = 'DENY' | 'SAMEORIGIN';
export const REFERRER_POLICIES = [
  'no-referrer', 'no-referrer-when-downgrade', 'origin', 'origin-when-cross-origin',
  'same-origin', 'strict-origin', 'strict-origin-when-cross-origin', 'unsafe-url',
] as const;
export type ReferrerPolicy = typeof REFERRER_POLICIES[number];

export interface SecurityHeaders {
  frameOptions?: FrameOptions | null;
  contentTypeNosniff?: boolean;
  referrerPolicy?: ReferrerPolicy | null;
}

export function validateSecurityHeaders(raw: unknown): SecurityHeaders | null {
  if (raw == null) return null;
  const s = raw as SecurityHeaders;
  if (typeof s !== 'object') throw new Error('Invalid security headers');
  if (s.frameOptions != null && s.frameOptions !== 'DENY' && s.frameOptions !== 'SAMEORIGIN') throw new Error('X-Frame-Options must be DENY or SAMEORIGIN');
  if (s.referrerPolicy != null && !REFERRER_POLICIES.includes(s.referrerPolicy)) throw new Error('Unknown Referrer-Policy value');
  const out: SecurityHeaders = {
    frameOptions: s.frameOptions ?? null,
    contentTypeNosniff: !!s.contentTypeNosniff,
    referrerPolicy: s.referrerPolicy ?? null,
  };
  return out.frameOptions || out.contentTypeNosniff || out.referrerPolicy ? out : null;
}

/** Header name → value, in emission order. */
export function securityHeaderLines(h: SecurityHeaders | null | undefined): Array<[string, string]> {
  if (!h) return [];
  const out: Array<[string, string]> = [];
  if (h.frameOptions) out.push(['X-Frame-Options', h.frameOptions]);
  if (h.contentTypeNosniff) out.push(['X-Content-Type-Options', 'nosniff']);
  if (h.referrerPolicy) out.push(['Referrer-Policy', h.referrerPolicy]);
  return out;
}

// ── Advanced config guard ──

export interface AdvancedConfigConflict {
  directive: string;
  /** error = nginx would refuse the config (or headers sent twice): the save is refused. */
  severity: 'error' | 'warning';
  message: string;
}

export interface AdvancedGuardHost {
  advancedConfig?: string | null;
  hasCertificate: boolean;
  clientMaxBodySize?: string | null;
  rateLimitRps?: number | null;
  gzipEnabled?: boolean;
  hstsEnabled?: boolean;
  securityHeaders?: SecurityHeaders | null;
  customResponseHeaders?: { name: string; action: 'add' | 'remove' }[] | null;
}

/** Server-scope statements of an nginx snippet: [directive, first argument]. Nested blocks skipped. */
export function topLevelDirectives(snippet: string): Array<{ name: string; arg: string }> {
  const text = snippet.replace(/#[^\n]*/g, '');
  const out: Array<{ name: string; arg: string }> = [];
  let depth = 0;
  let current = '';
  let quote: string | null = null;
  for (const ch of text) {
    if (quote) { current += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === '{') {
      if (depth === 0) { const t = current.trim().split(/\s+/); if (t[0]) out.push({ name: t[0], arg: t[1] ?? '' }); }
      depth++; current = ''; continue;
    }
    if (ch === '}') { depth = Math.max(0, depth - 1); current = ''; continue; }
    if (ch === ';') {
      if (depth === 0) { const t = current.trim().split(/\s+/); if (t[0]) out.push({ name: t[0], arg: (t[1] ?? '').replace(/^["']|["']$/g, '') }); }
      current = ''; continue;
    }
    current += ch;
  }
  return out;
}

export function advancedConfigConflicts(h: AdvancedGuardHost): AdvancedConfigConflict[] {
  if (!h.advancedConfig?.trim()) return [];
  const conflicts: AdvancedConfigConflict[] = [];
  const err = (directive: string, message: string) => conflicts.push({ directive, severity: 'error', message });
  const warn = (directive: string, message: string) => conflicts.push({ directive, severity: 'warning', message });
  const managedHeaders = new Map<string, string>();
  if (h.hstsEnabled && h.hasCertificate) managedHeaders.set('strict-transport-security', 'the HSTS toggle');
  for (const [name] of securityHeaderLines(h.securityHeaders)) managedHeaders.set(name.toLowerCase(), 'Security headers');
  for (const c of h.customResponseHeaders ?? []) if (c.action === 'add') managedHeaders.set(c.name.toLowerCase(), 'Custom response headers');

  const seen = new Set<string>();
  for (const { name, arg } of topLevelDirectives(h.advancedConfig)) {
    const key = `${name}:${name === 'add_header' ? arg.toLowerCase() : ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    switch (name) {
      case 'ssl_protocols': case 'ssl_ciphers': case 'ssl_prefer_server_ciphers':
        if (h.hasCertificate) err(name, `${name} is generated from the TLS profile: use SSL › TLS profile (Custom) instead`);
        break;
      case 'ssl_certificate': case 'ssl_certificate_key': case 'listen': case 'server_name': case 'http2':
        err(name, `${name} is generated by Oblihub (domains / SSL settings)`);
        break;
      case 'client_max_body_size':
        if (h.clientMaxBodySize) err(name, 'client_max_body_size is already set by "Max upload size"');
        break;
      case 'limit_req':
        if (h.rateLimitRps) err(name, 'limit_req is already set by the rate limit fields');
        break;
      case 'gzip':
        if (h.gzipEnabled) err(name, 'gzip is already set by the Gzip toggle');
        break;
      case 'proxy_read_timeout': case 'proxy_send_timeout': case 'proxy_connect_timeout':
      case 'proxy_buffering': case 'proxy_request_buffering':
        warn(name, `${name} here has no effect: Oblihub sets it inside "location /", which wins. Use the Timeouts / Buffering fields`);
        break;
      case 'add_header': {
        const by = managedHeaders.get(arg.toLowerCase());
        if (by) err(`add_header ${arg}`, `${arg} is already sent by ${by}: it would be sent twice`);
        break;
      }
      default:
        break;
    }
  }
  return conflicts;
}
