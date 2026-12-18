// ─── Access keys for AI agents (MCP) ─────────────────────────────────────────
//
// A key acts as the LOCAL account that created it (classic or og_), with that
// account's CURRENT rights re-read on every request, narrowed by the key's
// rights and perimeter. It never holds a right of its own.
//
// Perimeter, each one 'all' or 'selected' (+ what the key creates itself):
//  - stacks: every stack the creator sees (current and future) | the selected
//    ones + the managed stacks the key created;
//  - engines: where the key may create a stack (stacks.create only);
//  - domains: parent domains under which the key may publish proxy hosts
//    (proxy.manage only).

export const AI_KEY_SCOPES = [
  'stacks.read',    // stacks, containers, available updates, history, compose (secrets masked)
  'logs.read',      // container logs, deploy logs (bounded)
  'updates.run',    // check, pull, update
  'stacks.power',   // start / stop / restart / sleep / wake
  'stacks.deploy',  // deploy / redeploy / pull / rollback a managed stack
  'compose.write',  // edit the compose file and .env of a managed stack, git-pull; limits and priority of a stack
  'stacks.create',  // create managed stacks (they join the key)
  'stacks.delete',  // down / delete a stack — ALWAYS a human approval
  'console',        // one-shot exec + interactive shell in a container
  'proxy.read',     // proxy hosts of its stacks
  'proxy.manage',   // proxy hosts towards its containers, under its domains
] as const;
export type AiKeyScope = typeof AI_KEY_SCOPES[number];

export function isAiKeyScope(v: unknown): v is AiKeyScope {
  return typeof v === 'string' && (AI_KEY_SCOPES as readonly string[]).includes(v);
}

/** RBAC permissions the creator must hold for a right to be grantable / active. */
export const AI_KEY_SCOPE_NEEDS: Readonly<Record<AiKeyScope, readonly string[]>> = {
  'stacks.read': ['stacks.view'],
  'logs.read': ['stacks.view', 'containers.logs'],
  'updates.run': ['stacks.view', 'stacks.check', 'stacks.update'],
  'stacks.power': ['stacks.view', 'stacks.restart', 'stacks.stop'],
  'stacks.deploy': ['stacks.view', 'stacks.deploy'],
  'compose.write': ['stacks.view', 'stacks.manage'],
  'stacks.create': ['stacks.view', 'stacks.manage', 'stacks.deploy'],
  'stacks.delete': ['stacks.view', 'stacks.manage'],
  'console': ['stacks.view', 'containers.console'],
  'proxy.read': ['proxy.view'],
  'proxy.manage': ['proxy.view', 'proxy.manage'],
};

/** Actions an owner may ask a human approval for, per key. Deletion always needs one. */
export const AI_KEY_APPROVAL_CATEGORIES = ['console', 'compose', 'deploy', 'proxy'] as const;
export type AiKeyApprovalCategory = typeof AI_KEY_APPROVAL_CATEGORIES[number];

export function isAiKeyApprovalCategory(v: unknown): v is AiKeyApprovalCategory {
  return typeof v === 'string' && (AI_KEY_APPROVAL_CATEGORIES as readonly string[]).includes(v);
}

/** RBAC permission that lets a user create keys (admins hold it by role). */
export const AI_KEYS_CREATE_PERMISSION = 'ai_keys:create';

export type AiKeyPerimeterMode = 'all' | 'selected';

export const AI_KEY_PREFIX = 'ohk_';
export const AI_KEY_MAX_IPS = 32;
export const AI_KEY_MAX_PER_USER = 20;
export const AI_KEY_MAX_DOMAINS = 50;
/** Expiry choices of the form, in days (0 = never). */
export const AI_KEY_EXPIRY_DAYS = [7, 30, 90, 365, 0] as const;
export const AI_KEY_DEFAULT_EXPIRY_DAYS = 90;

/** Message an agent relays to the human when an action waits for an approval. */
export const AI_KEY_APPROVAL_MESSAGE = "Autoriser l'action avec un 2FA téléphone ou code via l'interface";

/**
 * 'key': a bearer secret ohk_… (Claude Code, any MCP client).
 * 'connector': an OAuth 2.1 client (claude.ai custom connector, Claude Desktop, or another
 * AI client through its redirect URIs): client id + secret, no bearer secret; its tokens work on /mcp only.
 */
export type AiKeyKind = 'key' | 'connector';

/** Domain entry of a key: a lowercase DNS name (no wildcard, no port). */
export function normalizeAiKeyDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const d = raw.trim().toLowerCase().replace(/\.$/, '');
  if (d.length < 3 || d.length > 253) return null;
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(d)) return null;
  return d;
}

/** Is `host` one of `domains` or under one of them (app.example.com under example.com)? */
export function aiKeyDomainCovers(domains: readonly string[], host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  return domains.some((d) => h === d || h.endsWith(`.${d}`));
}

/**
 * Default redirect URIs of a connector (Claude's callbacks). A connector may carry its own list
 * instead (another AI client); loopback is always allowed on top of it.
 */
export const AI_CONNECTOR_REDIRECT_URIS: readonly string[] = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
  'https://claude.ai/api/organizations/custom-connectors/oauth/callback',
  'https://claude.com/api/organizations/custom-connectors/oauth/callback',
];

// shared compiles against lib ES2022 only (no DOM, no @types/node): the WHATWG
// URL exists at runtime in Node and browsers, so type the slice used here.
interface ParsedUrl { protocol: string; hostname: string; username: string; password: string; hash: string }
const WhatwgUrl = (globalThis as unknown as { URL: new (input: string) => ParsedUrl }).URL;

export const AI_CONNECTOR_MAX_REDIRECT_URIS = 10;

function isLoopbackHttp(u: ParsedUrl): boolean {
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]');
}

/**
 * A redirect URI an owner may add to a connector: https (http only on loopback), no user info, no
 * fragment (RFC 6749 §3.1.2), at most 2048 chars. Returns it trimmed (compared exactly at
 * authorization time), or null.
 */
export function normalizeAiConnectorRedirectUri(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const uri = raw.trim();
  if (!uri || uri.length > 2048 || /\s/.test(uri) || uri.includes('#')) return null;
  let u: ParsedUrl;
  try { u = new WhatwgUrl(uri); } catch { return null; }
  if (u.username || u.password || u.hash || !u.hostname) return null;
  if (u.protocol !== 'https:' && !isLoopbackHttp(u)) return null;
  return uri;
}

/**
 * Where a connector may send its authorization: its own list (null = the default, Claude's
 * callbacks), exact match, and http loopback (Claude Code, desktop clients).
 */
export function aiConnectorRedirectAllowed(uri: string, allowed?: readonly string[] | null): boolean {
  if ((allowed ?? AI_CONNECTOR_REDIRECT_URIS).includes(uri)) return true;
  let u: ParsedUrl;
  try { u = new WhatwgUrl(uri); } catch { return false; }
  return isLoopbackHttp(u) && !u.username && !u.password && !u.hash;
}

export interface AiAccessKey {
  id: number;
  userId: number;
  username?: string;
  name: string;
  kind: AiKeyKind;
  /** Connector: its public OAuth client id. */
  oauthClientId: string | null;
  /** Connector: its own redirect URIs; null = the default (Claude's callbacks). Always null for a key. */
  redirectUris: string[] | null;
  /** Display prefix `ohk_<id>_<6 chars>` — never the secret. */
  prefix: string;
  scopes: AiKeyScope[];
  /** Rights the creator no longer holds (inactive until restored). */
  inactiveScopes: AiKeyScope[];
  /** Actions of this key that wait for a human approval (deletion always does). */
  approvals: AiKeyApprovalCategory[];
  stackScope: AiKeyPerimeterMode;
  /** Stacks selected by hand (discovered stacks). */
  stackIds: number[];
  /** Managed stacks created through the key (always in its perimeter). */
  createdManagedStackIds: number[];
  engineScope: AiKeyPerimeterMode;
  engineIds: number[];
  domainScope: AiKeyPerimeterMode;
  domains: string[];
  /** Proxy hosts created through the key. */
  createdProxyHostIds: number[];
  /** CIDR / addresses; empty = every address (unless the global setting forces one). */
  allowedIps: string[];
  /** No address and the global setting forces one: refused until restricted. */
  ipMissing: boolean;
  expiresAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  createdAt: string;
}

/** Returned once, at creation. */
export interface AiAccessKeyCreated {
  key: AiAccessKey;
  /** Bearer key ohk_… (kind 'key'); empty for a connector. */
  secret: string;
  /** Connector only: client id + secret to paste in the AI client (Claude by default). */
  oauth?: { clientId: string; clientSecret: string };
}

/** GET /api/ai-keys/oauth/authorize: what the connector consent page shows. */
export interface AiOAuthAuthorizeInfo {
  connector: {
    id: number; name: string; scopes: AiKeyScope[]; stackScope: AiKeyPerimeterMode; stackNames: string[];
    domains: string[]; domainScope: AiKeyPerimeterMode; approvals: AiKeyApprovalCategory[]; allowedIps: string[];
  };
  /** Host of the client that will receive the authorization (claude.ai, localhost…). */
  redirectHost: string;
}

/** Body of a creation / edit (the server re-checks everything). */
export interface AiAccessKeyInput {
  kind?: AiKeyKind;
  name?: string;
  scopes?: AiKeyScope[];
  approvals?: AiKeyApprovalCategory[];
  stackScope?: AiKeyPerimeterMode;
  stackIds?: number[];
  engineScope?: AiKeyPerimeterMode;
  engineIds?: number[];
  domainScope?: AiKeyPerimeterMode;
  domains?: string[];
  allowedIps?: string[];
  /** Connector only: its redirect URIs; null = back to the default (Claude's callbacks). */
  redirectUris?: string[] | null;
  /** ISO date; null = never. */
  expiresAt?: string | null;
  /** Fresh second factor (local TOTP or the Obligate code of an og_ account). */
  totpCode?: string;
}

/** GET /api/ai-keys/grantable: what the caller may put in a key. */
export interface AiKeyGrantable {
  scopes: AiKeyScope[];
  /** Admin creator: "never" expiry and every perimeter. */
  isAdmin: boolean;
  /** An allowed address is mandatory (global setting). */
  requireIp: boolean;
  /** Second factor of the caller: local TOTP, Obligate (og_), or none (creation refused). */
  secondFactor: 'local' | 'obligate' | 'none';
  stacks: Array<{ id: number; name: string; engineId: number | null }>;
  engines: Array<{ id: number; name: string }>;
}

export interface AiKeySettings {
  /** Every key must carry at least one allowed address. */
  forceIpRestriction: boolean;
  /** Addresses never banned (CIDR), whatever happens. */
  neverBan: string[];
  /** Failed attempts of an address (wrong / invalid key) before its ban. */
  maxFailures: number;
}

// ── Presets of the key form ─────────────────────────────────────────────────
// One click fills rights and perimeter. They only prefill the form: the
// rights are cut down to the grantable ones and the server stays the only
// authority. No preset gives more than its name says.

export type AiKeyPresetId = 'readonly' | 'updates' | 'stack' | 'multistack' | 'autonomous' | 'all';

export interface AiKeyPreset {
  id: AiKeyPresetId;
  scopes: readonly AiKeyScope[] | 'all';
  /** Stack scopes it allows; the first one is set when the current one is not allowed. */
  stackScopes: readonly AiKeyPerimeterMode[];
  /** With 'selected': stacks chosen by hand, at least / at most. */
  minStacks: number;
  maxStacks: number | null;
  /** Domains: 'none' (no domain given), 'pick' (chosen by the user), 'all'. */
  domains: 'none' | 'pick' | 'all';
  /** Actions left to a human approval (deletion always). */
  approvals: readonly AiKeyApprovalCategory[];
}

const STACK_MANAGEMENT: readonly AiKeyScope[] = [
  'stacks.read', 'logs.read', 'updates.run', 'stacks.power', 'stacks.deploy', 'compose.write', 'console', 'proxy.read',
];

export const AI_KEY_PRESETS: readonly AiKeyPreset[] = [
  // Supervision: reads stacks and logs; changes nothing.
  { id: 'readonly', scopes: ['stacks.read', 'logs.read', 'proxy.read'], stackScopes: ['selected', 'all'], minStacks: 1, maxStacks: null, domains: 'none', approvals: [...AI_KEY_APPROVAL_CATEGORIES] },
  // Keeps images up to date (check / pull / update) and reads the logs.
  { id: 'updates', scopes: ['stacks.read', 'logs.read', 'updates.run'], stackScopes: ['selected', 'all'], minStacks: 1, maxStacks: null, domains: 'none', approvals: [...AI_KEY_APPROVAL_CATEGORIES] },
  // One stack end to end (diagnose and fix): no creation, no proxy writes.
  { id: 'stack', scopes: STACK_MANAGEMENT, stackScopes: ['selected'], minStacks: 1, maxStacks: 1, domains: 'none', approvals: [...AI_KEY_APPROVAL_CATEGORIES] },
  { id: 'multistack', scopes: [...STACK_MANAGEMENT, 'proxy.manage'], stackScopes: ['selected', 'all'], minStacks: 2, maxStacks: null, domains: 'pick', approvals: [...AI_KEY_APPROVAL_CATEGORIES] },
  // Creates its own stacks and works on them only (no existing stack), publishes them under the domains given,
  // without waiting for a human (deletion still does).
  {
    id: 'autonomous', scopes: ['stacks.create', ...STACK_MANAGEMENT, 'proxy.manage'],
    stackScopes: ['selected'], minStacks: 0, maxStacks: 0, domains: 'pick', approvals: [],
  },
  { id: 'all', scopes: 'all', stackScopes: ['all'], minStacks: 0, maxStacks: null, domains: 'all', approvals: [...AI_KEY_APPROVAL_CATEGORIES] },
];

export function aiKeyPreset(id: AiKeyPresetId): AiKeyPreset {
  return AI_KEY_PRESETS.find((p) => p.id === id) ?? AI_KEY_PRESETS[0];
}

/** Rights a preset checks for someone who may grant `grantable`, in AI_KEY_SCOPES order. */
export function aiKeyPresetScopes(preset: AiKeyPreset, grantable: readonly AiKeyScope[]): AiKeyScope[] {
  return AI_KEY_SCOPES.filter((s) => grantable.includes(s) && (preset.scopes === 'all' || preset.scopes.includes(s)));
}
