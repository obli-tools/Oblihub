import crypto from 'crypto';
import {
  AI_KEY_SCOPES, AI_KEY_SCOPE_NEEDS, AI_KEY_MAX_IPS, AI_KEY_MAX_PER_USER, AI_KEY_MAX_DOMAINS, AI_KEYS_CREATE_PERMISSION,
  AI_CONNECTOR_REDIRECT_URIS, AI_CONNECTOR_MAX_REDIRECT_URIS,
  isAiKeyScope, isAiKeyApprovalCategory, normalizeAiKeyDomain, normalizeAiConnectorRedirectUri,
  type AiAccessKey, type AiAccessKeyCreated, type AiKeyApprovalCategory, type AiKeyGrantable, type AiKeyKind,
  type AiKeyPerimeterMode, type AiKeyScope, type AiKeySettings,
} from '@oblihub/shared';
import { db } from '../../db';
import { AppError } from '../../middleware/errorHandler';
import { appConfigService } from '../appConfig.service';
import { generateKey, parseKey, keyMatches, NAME_RE, generateConnectorClient, hashSecret, ACCESS_TOKEN_RE } from './keyFormat';
import { canonicalIpEntry, ipMatcher } from './ipEntries';
import { keyBans, SETTINGS_KEYS, DEFAULT_MAX_FAILURES } from './keyBans';
import type { AiKeyContext } from './keyContext';
import { secondFactorOf } from './stepUp';

// ─── Access keys for AI agents ───────────────────────────────────────────────
//
// `ohk_<id>_<43 base64url>`: only sha256(key) is stored, compared in constant time (a dummy hash
// when the id is unknown, so a miss costs the same).
//
// A key never holds a right of its own. contextFor() rebuilds, on EVERY request, what it may do:
// the creator must still be active and hold ai_keys:create, the key's rights are cut down to the
// RBAC permissions the creator holds NOW, and every downstream check runs as the creator, narrowed
// to the key's perimeter (keyContext.ts).

export interface KeyRow {
  id: number;
  user_id: number;
  name: string;
  kind: AiKeyKind;
  oauth_client_id: string | null;
  oauth_secret_hash: string | null;
  oauth_redirect_uris?: unknown;
  token_hash: string;
  prefix: string;
  scopes: unknown;
  approvals: unknown;
  stack_scope: AiKeyPerimeterMode;
  engine_scope: AiKeyPerimeterMode;
  domain_scope: AiKeyPerimeterMode;
  domains: unknown;
  allowed_ips: unknown;
  obligate_mfa_epoch: string | number | null;
  expires_at: Date | null;
  revoked_at: Date | null;
  revoked_reason: string | null;
  last_used_at: Date | null;
  last_used_ip: string | null;
  created_at: Date;
}

export type VerifyFailure = 'malformed' | 'unknown' | 'revoked' | 'expired' | 'owner_inactive' | 'no_permission' | 'ip_not_allowed' | 'ip_required' | 'no_rights';
export type VerifyResult = { ok: true; ctx: AiKeyContext } | { ok: false; reason: VerifyFailure; keyId?: number };

const asStrings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

// ── Settings ─────────────────────────────────────────────────────────────────

export async function readSettings(): Promise<AiKeySettings> {
  const [force, never, max] = await Promise.all([
    appConfigService.get(SETTINGS_KEYS.forceIp),
    appConfigService.get(SETTINGS_KEYS.neverBan),
    appConfigService.get(SETTINGS_KEYS.maxFailures),
  ]);
  let neverBan: string[] = [];
  try { neverBan = asStrings(never ? JSON.parse(never) : []); } catch { neverBan = []; }
  const n = Number(max);
  return {
    forceIpRestriction: force === 'true',
    neverBan,
    maxFailures: Number.isInteger(n) && n >= 1 && n <= 100 ? n : DEFAULT_MAX_FAILURES,
  };
}

export async function writeSettings(input: Partial<Record<keyof AiKeySettings, unknown>>): Promise<AiKeySettings> {
  if (input.forceIpRestriction !== undefined) {
    if (typeof input.forceIpRestriction !== 'boolean') throw new AppError(400, 'forceIpRestriction must be a boolean');
    await appConfigService.set(SETTINGS_KEYS.forceIp, input.forceIpRestriction ? 'true' : 'false');
  }
  if (input.neverBan !== undefined) {
    await appConfigService.set(SETTINGS_KEYS.neverBan, JSON.stringify(normalizeIps(input.neverBan, 'neverBan', 200)));
  }
  if (input.maxFailures !== undefined) {
    const n = Number(input.maxFailures);
    if (!Number.isInteger(n) || n < 1 || n > 100) throw new AppError(400, 'maxFailures must be an integer between 1 and 100');
    await appConfigService.set(SETTINGS_KEYS.maxFailures, String(n));
  }
  keyBans.invalidate();
  return readSettings();
}

// ── Creator rights ───────────────────────────────────────────────────────────

export interface CreatorState {
  userId: number;
  username: string;
  role: string;
  isAdmin: boolean;
  active: boolean;
  /** Holds ai_keys:create now (admins by role). */
  canCreate: boolean;
  /** Key rights grantable now (AI_KEY_SCOPE_NEEDS against the role's permissions). */
  grantable: AiKeyScope[];
}

/** The creator as of NOW (never cached across requests). Read outside any key context. */
export async function creatorState(userId: number): Promise<CreatorState | null> {
  const user = await db('users').where({ id: userId }).first('id', 'role', 'is_active', 'username') as
    { id: number; role: string; is_active: boolean; username: string } | undefined;
  if (!user) return null;
  const isAdmin = user.role === 'admin';
  let perms = new Set<string>();
  if (!isAdmin) {
    const role = await db('roles').where({ name: user.role }).first('id') as { id: number } | undefined;
    if (role) perms = new Set(await db('role_permissions').where({ role_id: role.id, granted: true }).pluck('permission_key') as string[]);
  }
  const grantable = AI_KEY_SCOPES.filter((s) => isAdmin || AI_KEY_SCOPE_NEEDS[s].every((p) => perms.has(p)));
  return {
    userId: user.id, username: user.username, role: user.role, isAdmin, active: !!user.is_active,
    canCreate: isAdmin || perms.has(AI_KEYS_CREATE_PERMISSION), grantable,
  };
}

/** Stacks the user sees by their own rights (admin: every stack). */
async function visibleStacks(c: CreatorState): Promise<Array<{ id: number; name: string; engineId: number | null }>> {
  const rows = await db('stacks').orderBy('name').select('id', 'name', 'engine_id') as Array<{ id: number; name: string; engine_id: number | null }>;
  const all = rows.map((r) => ({ id: r.id, name: r.name, engineId: r.engine_id ?? null }));
  if (c.isAdmin) return all;
  if (!(await db('roles').join('role_permissions', 'role_permissions.role_id', 'roles.id')
    .where({ 'roles.name': c.role, 'role_permissions.permission_key': 'stacks.view', 'role_permissions.granted': true }).first('roles.id'))) return [];
  // The same rule as GET /stacks (never called inside a key request: the creator's own teams).
  const { filterStacksByTeam } = await import('../../middleware/permissions');
  return await filterStacksByTeam(c.userId, c.role, all) as typeof all;
}

export async function grantableFor(userId: number): Promise<AiKeyGrantable> {
  const c = await creatorState(userId);
  if (!c || !c.active) throw new AppError(403, 'Account not active');
  if (!c.canCreate) throw new AppError(403, `You need the ${AI_KEYS_CREATE_PERMISSION} permission to manage AI access keys`);
  const [settings, factor, stacks, engines] = await Promise.all([
    readSettings(),
    secondFactorOf(userId),
    visibleStacks(c),
    db('docker_engines').orderBy('name').select('id', 'name') as Promise<Array<{ id: number; name: string }>>,
  ]);
  return { scopes: c.grantable, isAdmin: c.isAdmin, requireIp: settings.forceIpRestriction, secondFactor: factor, stacks, engines };
}

// ── Row mapping ──────────────────────────────────────────────────────────────

interface Links { stacks: number[]; managed: number[]; engines: number[]; proxyHosts: number[] }

async function links(keyIds: number[]): Promise<Map<number, Links>> {
  const out = new Map<number, Links>();
  for (const id of keyIds) out.set(id, { stacks: [], managed: [], engines: [], proxyHosts: [] });
  if (keyIds.length === 0) return out;
  const [s, m, e, p] = await Promise.all([
    db('ai_access_key_stacks').whereIn('key_id', keyIds).select('key_id', 'stack_id'),
    db('ai_access_key_managed_stacks').whereIn('key_id', keyIds).select('key_id', 'managed_stack_id'),
    db('ai_access_key_engines').whereIn('key_id', keyIds).select('key_id', 'engine_id'),
    db('ai_access_key_proxy_hosts').whereIn('key_id', keyIds).select('key_id', 'proxy_host_id'),
  ]);
  for (const r of s) out.get(r.key_id)!.stacks.push(r.stack_id);
  for (const r of m) out.get(r.key_id)!.managed.push(r.managed_stack_id);
  for (const r of e) out.get(r.key_id)!.engines.push(r.engine_id);
  for (const r of p) out.get(r.key_id)!.proxyHosts.push(r.proxy_host_id);
  return out;
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

function toKey(row: KeyRow & { username?: string }, l: Links, grantable: AiKeyScope[] | null, forceIp: boolean): AiAccessKey {
  const scopes = asStrings(row.scopes).filter(isAiKeyScope);
  const allowedIps = asStrings(row.allowed_ips);
  return {
    id: row.id,
    userId: row.user_id,
    username: row.username,
    name: row.name,
    kind: row.kind === 'connector' ? 'connector' : 'key',
    oauthClientId: row.oauth_client_id ?? null,
    redirectUris: row.kind === 'connector' && Array.isArray(row.oauth_redirect_uris) ? asStrings(row.oauth_redirect_uris) : null,
    prefix: row.prefix,
    scopes,
    inactiveScopes: grantable ? scopes.filter((s) => !grantable.includes(s)) : [],
    approvals: asStrings(row.approvals).filter(isAiKeyApprovalCategory),
    stackScope: row.stack_scope,
    stackIds: l.stacks,
    createdManagedStackIds: l.managed,
    engineScope: row.engine_scope,
    engineIds: l.engines,
    domainScope: row.domain_scope,
    domains: asStrings(row.domains),
    createdProxyHostIds: l.proxyHosts,
    allowedIps,
    ipMissing: forceIp && allowedIps.length === 0,
    expiresAt: iso(row.expires_at),
    revokedAt: iso(row.revoked_at),
    revokedReason: row.revoked_reason,
    lastUsedAt: iso(row.last_used_at),
    lastUsedIp: row.last_used_ip,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

// ── Input validation ─────────────────────────────────────────────────────────

export interface KeyInput {
  kind?: unknown;
  name?: unknown;
  scopes?: unknown;
  approvals?: unknown;
  stackScope?: unknown;
  stackIds?: unknown;
  engineScope?: unknown;
  engineIds?: unknown;
  domainScope?: unknown;
  domains?: unknown;
  allowedIps?: unknown;
  redirectUris?: unknown;
  expiresAt?: unknown;
}

export function normalizeIps(v: unknown, field: string, max = AI_KEY_MAX_IPS): string[] {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new AppError(400, `${field} must be a list of addresses`);
  const out: string[] = [];
  for (const raw of v) {
    const c = typeof raw === 'string' ? canonicalIpEntry(raw) : null;
    if (!c) throw new AppError(400, `Invalid address or CIDR in ${field}: ${String(raw).slice(0, 64)}`);
    if (!out.includes(c)) out.push(c);
  }
  if (out.length > max) throw new AppError(400, `At most ${max} addresses in ${field}`);
  return out;
}

/**
 * Redirect URIs of a connector. null or the default list → null (follows the default). WHY a
 * per connector list and not a free field at authorization time: the redirect URI is where the
 * authorization code goes, so only its owner, with a fresh second factor (create / edit), sets it.
 */
export function normalizeRedirectUris(v: unknown): string[] | null {
  if (v == null) return null;
  if (!Array.isArray(v)) throw new AppError(400, 'redirectUris must be a list of URLs');
  const out: string[] = [];
  for (const raw of v) {
    const uri = normalizeAiConnectorRedirectUri(raw);
    if (!uri) throw new AppError(400, `Invalid redirect URI (https, no user info, no #fragment; http only on localhost): ${String(raw).slice(0, 120)}`);
    if (!out.includes(uri)) out.push(uri);
  }
  if (out.length === 0) throw new AppError(400, 'Give at least one redirect URI (or reset to the default)');
  if (out.length > AI_CONNECTOR_MAX_REDIRECT_URIS) throw new AppError(400, `At most ${AI_CONNECTOR_MAX_REDIRECT_URIS} redirect URIs`);
  const isDefault = out.length === AI_CONNECTOR_REDIRECT_URIS.length && out.every((u) => AI_CONNECTOR_REDIRECT_URIS.includes(u));
  return isDefault ? null : out;
}

const mode = (v: unknown, field: string): AiKeyPerimeterMode => {
  if (v === 'all' || v === 'selected') return v;
  throw new AppError(400, `${field} must be 'all' or 'selected'`);
};

const idList = (v: unknown, field: string): number[] => {
  if (v == null) return [];
  if (!Array.isArray(v) || v.length > 1000) throw new AppError(400, `${field} must be a list of ids`);
  const out = [...new Set(v.map(Number))];
  if (out.some((n) => !Number.isSafeInteger(n) || n <= 0 || n > 2_147_483_647)) throw new AppError(400, `${field} must contain positive integers`);
  return out;
};

interface Normalized {
  name: string;
  scopes: AiKeyScope[];
  approvals: AiKeyApprovalCategory[];
  stackScope: AiKeyPerimeterMode; stackIds: number[];
  engineScope: AiKeyPerimeterMode; engineIds: number[];
  domainScope: AiKeyPerimeterMode; domains: string[];
  allowedIps: string[];
  /** Connector only (null = the default list, Claude's callbacks). */
  redirectUris: string[] | null;
  expiresAt: Date | null;
}

/**
 * Validates a key against what its creator may give NOW: rights they hold, stacks they see.
 * Refuses (403) anything wider — never silently narrows.
 */
async function normalize(c: CreatorState, input: KeyInput, base?: Normalized): Promise<Normalized> {
  const name = input.name !== undefined ? String(input.name ?? '').trim() : base?.name ?? '';
  if (!NAME_RE.test(name)) throw new AppError(400, 'Name: 1 to 100 letters, digits, spaces, . _ - ( )');

  let scopes = base?.scopes ?? [];
  if (input.scopes !== undefined) {
    if (!Array.isArray(input.scopes) || input.scopes.some((s) => !isAiKeyScope(s))) {
      throw new AppError(400, `scopes must be among: ${AI_KEY_SCOPES.join(', ')}`);
    }
    scopes = AI_KEY_SCOPES.filter((s) => (input.scopes as string[]).includes(s));
  }
  if (scopes.length === 0) throw new AppError(400, 'Choose at least one right');
  const missing = scopes.filter((s) => !c.grantable.includes(s));
  if (missing.length) throw new AppError(403, `You do not hold the permissions of: ${missing.join(', ')}`);

  let approvals = base?.approvals ?? [];
  if (input.approvals !== undefined) {
    if (!Array.isArray(input.approvals) || input.approvals.some((a) => !isAiKeyApprovalCategory(a))) {
      throw new AppError(400, 'approvals must be among: console, compose, deploy, proxy');
    }
    approvals = [...new Set(input.approvals as AiKeyApprovalCategory[])];
  }

  const stackScope = input.stackScope !== undefined ? mode(input.stackScope, 'stackScope') : base?.stackScope ?? 'selected';
  const stackIds = input.stackIds !== undefined ? idList(input.stackIds, 'stackIds') : base?.stackIds ?? [];
  if (stackScope === 'all') {
    if (stackIds.length) throw new AppError(400, 'stackIds must be empty when stackScope is all');
  } else {
    if (stackIds.length === 0 && !scopes.includes('stacks.create')) throw new AppError(400, 'Choose at least one stack (or give the right to create stacks)');
    const visible = new Set((await visibleStacks(c)).map((s) => s.id));
    const outside = stackIds.filter((id) => !visible.has(id));
    if (outside.length) throw new AppError(403, `Stack(s) not visible to you: ${outside.join(', ')}`);
  }

  const engineScope = input.engineScope !== undefined ? mode(input.engineScope, 'engineScope') : base?.engineScope ?? (scopes.includes('stacks.create') ? 'all' : 'selected');
  const engineIds = input.engineIds !== undefined ? idList(input.engineIds, 'engineIds') : base?.engineIds ?? [];
  if (engineScope === 'all' && engineIds.length) throw new AppError(400, 'engineIds must be empty when engineScope is all');
  if (engineIds.length) {
    const found = await db('docker_engines').whereIn('id', engineIds).pluck('id') as number[];
    const unknown = engineIds.filter((id) => !found.includes(id));
    if (unknown.length) throw new AppError(400, `Unknown engine(s): ${unknown.join(', ')}`);
  }
  if (scopes.includes('stacks.create') && engineScope === 'selected' && engineIds.length === 0) {
    throw new AppError(400, 'Choose the engines where the key may create stacks');
  }

  const domainScope = input.domainScope !== undefined ? mode(input.domainScope, 'domainScope') : base?.domainScope ?? 'selected';
  let domains = base?.domains ?? [];
  if (input.domains !== undefined) {
    if (!Array.isArray(input.domains)) throw new AppError(400, 'domains must be a list');
    const out: string[] = [];
    for (const raw of input.domains) {
      const d = normalizeAiKeyDomain(raw);
      if (!d) throw new AppError(400, `Invalid domain: ${String(raw).slice(0, 80)}`);
      if (!out.includes(d)) out.push(d);
    }
    if (out.length > AI_KEY_MAX_DOMAINS) throw new AppError(400, `At most ${AI_KEY_MAX_DOMAINS} domains`);
    domains = out;
  }
  if (domainScope === 'all' && domains.length) throw new AppError(400, 'domains must be empty when domainScope is all');
  if (domainScope === 'all' && !c.isAdmin) throw new AppError(403, 'Only an administrator may give every domain to a key');
  if ((domainScope === 'all' || domains.length) && !scopes.includes('proxy.manage')) {
    throw new AppError(400, 'Domains are only given with the right to manage the proxy');
  }

  const allowedIps = input.allowedIps !== undefined ? normalizeIps(input.allowedIps, 'allowedIps') : base?.allowedIps ?? [];
  if (allowedIps.length === 0 && (await readSettings()).forceIpRestriction) {
    throw new AppError(400, 'An allowed address (IP or CIDR) is required for AI access keys');
  }

  let redirectUris = base?.redirectUris ?? null;
  if (input.redirectUris !== undefined) redirectUris = normalizeRedirectUris(input.redirectUris);

  let expiresAt = base?.expiresAt ?? null;
  if (input.expiresAt !== undefined) {
    if (input.expiresAt === null) expiresAt = null;
    else {
      const d = new Date(String(input.expiresAt));
      if (Number.isNaN(d.getTime()) || d.getTime() <= Date.now()) throw new AppError(400, 'expiresAt must be a future date');
      expiresAt = d;
    }
  }

  return { name, scopes, approvals, stackScope, stackIds, engineScope, engineIds, domainScope, domains, allowedIps, redirectUris, expiresAt };
}

async function writeLinks(trx: typeof db, keyId: number, n: Normalized): Promise<void> {
  await trx('ai_access_key_stacks').where({ key_id: keyId }).delete();
  await trx('ai_access_key_engines').where({ key_id: keyId }).delete();
  if (n.stackScope === 'selected' && n.stackIds.length) await trx('ai_access_key_stacks').insert(n.stackIds.map((s) => ({ key_id: keyId, stack_id: s })));
  if (n.engineScope === 'selected' && n.engineIds.length) await trx('ai_access_key_engines').insert(n.engineIds.map((e) => ({ key_id: keyId, engine_id: e })));
}

async function requireCreator(userId: number): Promise<CreatorState> {
  const c = await creatorState(userId);
  if (!c || !c.active) throw new AppError(403, 'Account not active');
  if (!c.canCreate) throw new AppError(403, `You need the ${AI_KEYS_CREATE_PERMISSION} permission to manage AI access keys`);
  return c;
}

// ── Service ──────────────────────────────────────────────────────────────────

export const aiKeysService = {
  /** Keys of `userId`, or every key (admin view) when null. */
  async list(userId: number | null): Promise<AiAccessKey[]> {
    const q = db('ai_access_keys as k').join('users as u', 'u.id', 'k.user_id').select('k.*', 'u.username').orderBy('k.created_at', 'desc');
    if (userId !== null) q.where('k.user_id', userId);
    const rows = await q as Array<KeyRow & { username: string }>;
    const l = await links(rows.map((r) => r.id));
    const { forceIpRestriction } = await readSettings();
    const grantable = new Map<number, AiKeyScope[] | null>();
    for (const uid of new Set(rows.map((r) => r.user_id))) grantable.set(uid, (await creatorState(uid))?.grantable ?? null);
    return rows.map((r) => toKey(r, l.get(r.id)!, grantable.get(r.user_id) ?? null, forceIpRestriction));
  },

  async get(id: number): Promise<AiAccessKey | null> {
    const row = await db('ai_access_keys as k').join('users as u', 'u.id', 'k.user_id').where('k.id', id).first('k.*', 'u.username') as (KeyRow & { username: string }) | undefined;
    if (!row) return null;
    const { forceIpRestriction } = await readSettings();
    return toKey(row, (await links([id])).get(id)!, (await creatorState(row.user_id))?.grantable ?? null, forceIpRestriction);
  },

  /** `mfaEpoch`: the Obligate credential version of an og_ creator, from the fresh check. */
  async create(userId: number, input: KeyInput, mfaEpoch: number | null): Promise<AiAccessKeyCreated> {
    const c = await requireCreator(userId);
    const n = await normalize(c, input);
    const count = await db('ai_access_keys').where({ user_id: userId }).whereNull('revoked_at').count<{ c: string }[]>('id as c');
    if (Number(count[0]?.c ?? 0) >= AI_KEY_MAX_PER_USER) throw new AppError(409, `At most ${AI_KEY_MAX_PER_USER} active AI access keys per account`);
    if (await db('ai_access_keys').where({ user_id: userId, name: n.name }).whereNull('revoked_at').first('id')) throw new AppError(409, 'A key with this name already exists');

    if (input.kind !== undefined && input.kind !== 'key' && input.kind !== 'connector') throw new AppError(400, "kind must be 'key' or 'connector'");
    const connector = input.kind === 'connector' ? generateConnectorClient() : null;
    if (!connector && n.redirectUris) throw new AppError(400, 'Redirect URIs are only for a connector');

    const created = await db.transaction(async (trx) => {
      // Placeholder hash first: the id is part of the key. A connector keeps it: it has no bearer
      // secret (its tokens are issued by the OAuth flow).
      const [row] = await trx('ai_access_keys').insert({
        user_id: userId, name: n.name, token_hash: crypto.randomBytes(32).toString('hex'), prefix: connector ? connector.clientId : 'ohk_pending',
        kind: connector ? 'connector' : 'key', oauth_client_id: connector?.clientId ?? null, oauth_secret_hash: connector?.secretHash ?? null,
        oauth_redirect_uris: connector && n.redirectUris ? JSON.stringify(n.redirectUris) : null,
        scopes: JSON.stringify(n.scopes), approvals: JSON.stringify(n.approvals),
        stack_scope: n.stackScope, engine_scope: n.engineScope, domain_scope: n.domainScope, domains: JSON.stringify(n.domains),
        allowed_ips: JSON.stringify(n.allowedIps), obligate_mfa_epoch: mfaEpoch, expires_at: n.expiresAt,
      }).returning('id');
      const id = typeof row === 'object' ? row.id : row;
      await writeLinks(trx as unknown as typeof db, id, n);
      if (connector) return { id, secret: '' };
      const k = generateKey(id);
      await trx('ai_access_keys').where({ id }).update({ token_hash: k.hash, prefix: k.prefix });
      return { id, secret: k.secret };
    });
    keyBans.invalidate();
    return {
      key: (await this.get(created.id))!,
      secret: created.secret,
      ...(connector ? { oauth: { clientId: connector.clientId, clientSecret: connector.clientSecret } } : {}),
    };
  },

  /** Edit a key of `userId` (only its creator edits it; a fresh second factor was checked). */
  async update(userId: number, id: number, input: KeyInput, mfaEpoch: number | null): Promise<AiAccessKey> {
    const c = await requireCreator(userId);
    const current = await this.get(id);
    if (!current || current.userId !== userId) throw new AppError(404, 'Access key not found');
    if (current.revokedAt) throw new AppError(409, 'This key is revoked');
    if (input.kind !== undefined && input.kind !== current.kind) throw new AppError(400, 'The kind of a key cannot change');
    const base: Normalized = {
      name: current.name, scopes: current.scopes, approvals: current.approvals,
      stackScope: current.stackScope, stackIds: current.stackIds,
      engineScope: current.engineScope, engineIds: current.engineIds,
      domainScope: current.domainScope, domains: current.domains,
      allowedIps: current.allowedIps, redirectUris: current.redirectUris, expiresAt: current.expiresAt ? new Date(current.expiresAt) : null,
    };
    const n = await normalize(c, input, base);
    if (current.kind !== 'connector' && n.redirectUris) throw new AppError(400, 'Redirect URIs are only for a connector');
    if (n.name !== current.name && (await db('ai_access_keys').where({ user_id: userId, name: n.name }).whereNull('revoked_at').whereNot({ id }).first('id'))) {
      throw new AppError(409, 'A key with this name already exists');
    }
    await db.transaction(async (trx) => {
      await trx('ai_access_keys').where({ id }).update({
        name: n.name, scopes: JSON.stringify(n.scopes), approvals: JSON.stringify(n.approvals),
        stack_scope: n.stackScope, engine_scope: n.engineScope, domain_scope: n.domainScope, domains: JSON.stringify(n.domains),
        allowed_ips: JSON.stringify(n.allowedIps), expires_at: n.expiresAt, updated_at: new Date(),
        ...(current.kind === 'connector' ? { oauth_redirect_uris: n.redirectUris ? JSON.stringify(n.redirectUris) : null } : {}),
        ...(mfaEpoch !== null ? { obligate_mfa_epoch: mfaEpoch } : {}),
      });
      await writeLinks(trx as unknown as typeof db, id, n);
    });
    keyBans.invalidate();
    return (await this.get(id))!;
  },

  /** Revoke one key. `userId` null = admin action (any key). */
  async revoke(id: number, userId: number | null, reason: string): Promise<boolean> {
    const q = db('ai_access_keys').where({ id }).whereNull('revoked_at');
    if (userId !== null) q.where({ user_id: userId });
    const n = await q.update({ revoked_at: new Date(), revoked_reason: reason.slice(0, 200), updated_at: new Date() });
    if (n) {
      keyBans.invalidate();
      await this.dropOAuthTokens([id]);
    }
    return n > 0;
  },

  /** Every active key of an account (deactivation, deletion, Obligate credentials changed). */
  async revokeAllForUser(userId: number, reason: string): Promise<number> {
    const ids = await db('ai_access_keys').where({ user_id: userId }).whereNull('revoked_at').pluck('id') as number[];
    if (ids.length === 0) return 0;
    const n = await db('ai_access_keys').whereIn('id', ids).whereNull('revoked_at')
      .update({ revoked_at: new Date(), revoked_reason: reason.slice(0, 200), updated_at: new Date() });
    keyBans.invalidate();
    await this.dropOAuthTokens(ids);
    return n;
  },

  /** Connector tokens (lot 5 table; absent before its migration) and open shells of revoked keys. */
  async dropOAuthTokens(keyIds: number[]): Promise<void> {
    try {
      const { keyShells } = await import('./keyShells');
      for (const id of keyIds) keyShells.closeAllForKey(id, 'the access key was revoked');
    } catch { /* best effort */ }
    try {
      if (await db.schema.hasTable('ai_key_oauth_tokens')) await db('ai_key_oauth_tokens').whereIn('key_id', keyIds).delete();
    } catch { /* best effort: a revoked key is refused anyway */ }
  },

  /** A managed stack / proxy host the key created joins its perimeter. */
  async addCreatedManagedStack(keyId: number, managedStackId: number): Promise<void> {
    await db('ai_access_key_managed_stacks').insert({ key_id: keyId, managed_stack_id: managedStackId }).onConflict(['key_id', 'managed_stack_id']).ignore();
  },
  async addCreatedProxyHost(keyId: number, proxyHostId: number): Promise<void> {
    await db('ai_access_key_proxy_hosts').insert({ key_id: keyId, proxy_host_id: proxyHostId }).onConflict(['key_id', 'proxy_host_id']).ignore();
  },

  /**
   * Authenticate a presented key from `ip`. On success, the key's context for this request,
   * rebuilt from the creator's CURRENT rights.
   */
  async verify(raw: string, ip: string): Promise<VerifyResult> {
    if (raw.startsWith('oha_')) return this.verifyAccessToken(raw, ip);
    const parsed = parseKey(raw);
    if (!parsed) {
      keyMatches(raw, null);
      return { ok: false, reason: 'malformed' };
    }
    const row = await db('ai_access_keys').where({ id: parsed.id }).first() as KeyRow | undefined;
    if (!keyMatches(raw, row?.token_hash ?? null) || !row) return { ok: false, reason: 'unknown' };
    // A connector has no bearer secret (its placeholder hash is never shown).
    if (row.kind === 'connector') return { ok: false, reason: 'unknown' };
    return this.contextFor(row, ip);
  },

  /** An OAuth access token of a connector (oha_…): the connector's context, every check unchanged. */
  async verifyAccessToken(raw: string, ip: string): Promise<VerifyResult> {
    if (!ACCESS_TOKEN_RE.test(raw.trim())) return { ok: false, reason: 'malformed' };
    if (!(await db.schema.hasTable('ai_key_oauth_tokens'))) return { ok: false, reason: 'unknown' };
    const tok = await db('ai_key_oauth_tokens').where({ token_hash: hashSecret(raw), kind: 'access' }).first('key_id', 'expires_at') as
      { key_id: number; expires_at: Date } | undefined;
    if (!tok) return { ok: false, reason: 'unknown' };
    const row = await db('ai_access_keys').where({ id: tok.key_id, kind: 'connector' }).first() as KeyRow | undefined;
    if (!row) return { ok: false, reason: 'unknown' };
    if (new Date(tok.expires_at).getTime() <= Date.now()) return { ok: false, reason: 'expired', keyId: row.id };
    return this.contextFor(row, ip);
  },

  /**
   * The context of a key known by its id, WITHOUT its secret: only for the server's own replay of
   * an action its owner approved. Every other check of verify() applies unchanged.
   */
  async verifyById(id: number, ip: string): Promise<VerifyResult> {
    const row = await db('ai_access_keys').where({ id }).first() as KeyRow | undefined;
    if (!row) return { ok: false, reason: 'unknown' };
    return this.contextFor(row, ip);
  },

  async contextFor(row: KeyRow, ip: string): Promise<VerifyResult> {
    if (row.revoked_at) return { ok: false, reason: 'revoked', keyId: row.id };
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return { ok: false, reason: 'expired', keyId: row.id };

    const allowed = asStrings(row.allowed_ips);
    if (allowed.length && !ipMatcher(allowed)(ip)) return { ok: false, reason: 'ip_not_allowed', keyId: row.id };

    const c = await creatorState(row.user_id);
    if (!c || !c.active) return { ok: false, reason: 'owner_inactive', keyId: row.id };
    if (!c.canCreate) return { ok: false, reason: 'no_permission', keyId: row.id };
    if (allowed.length === 0 && (await readSettings()).forceIpRestriction) return { ok: false, reason: 'ip_required', keyId: row.id };

    const scopes = asStrings(row.scopes).filter(isAiKeyScope).filter((s) => c.grantable.includes(s));
    if (scopes.length === 0) return { ok: false, reason: 'no_rights', keyId: row.id };

    // Last use: at most once a minute, or when the address changes.
    if (!row.last_used_at || Date.now() - new Date(row.last_used_at).getTime() > 60_000 || row.last_used_ip !== ip) {
      void db('ai_access_keys').where({ id: row.id }).update({ last_used_at: new Date(), last_used_ip: ip.slice(0, 64) }).catch(() => undefined);
    }

    const l = (await links([row.id])).get(row.id)!;
    return {
      ok: true,
      ctx: {
        keyId: row.id,
        keyName: row.name,
        kind: row.kind === 'connector' ? 'connector' : 'key',
        userId: row.user_id,
        username: c.username,
        ownerRole: c.role,
        ownerIsAdmin: c.isAdmin,
        scopes,
        approvals: asStrings(row.approvals).filter(isAiKeyApprovalCategory),
        stackScope: row.stack_scope,
        stackIds: l.stacks,
        createdManagedStackIds: l.managed,
        engineScope: row.engine_scope,
        engineIds: l.engines,
        domainScope: row.domain_scope,
        domains: asStrings(row.domains),
        createdProxyHostIds: l.proxyHosts,
        fullAdmin: c.isAdmin && row.stack_scope === 'all' && row.engine_scope === 'all' && row.domain_scope === 'all',
        ip,
      },
    };
  },

  /**
   * Obligate credentials-changed for the og_ account `localUserId`: re-read the MFA epoch from
   * Obligate (never trust the push) and revoke every key created under another epoch — or all of
   * them when the account is no longer active for this app. Returns 'retry' when Obligate cannot
   * be read (the push is retried by Obligate's queue).
   */
  async applyCredentialsChanged(obligateUserId: number, localUserId: number): Promise<{ revoked: number } | 'retry'> {
    const keys = await db('ai_access_keys').where({ user_id: localUserId }).whereNull('revoked_at').select('id', 'obligate_mfa_epoch') as
      Array<{ id: number; obligate_mfa_epoch: string | number | null }>;
    if (keys.length === 0) return { revoked: 0 };
    const { obligateService } = await import('../obligate.service');
    const e = await obligateService.readMfaEpoch(obligateUserId);
    if (e.kind === 'unavailable') return 'retry';
    const stale = e.kind === 'gone' || !e.active
      ? keys.map((k) => k.id)
      : keys.filter((k) => k.obligate_mfa_epoch === null || Number(k.obligate_mfa_epoch) !== e.mfaEpoch).map((k) => k.id);
    if (stale.length === 0) return { revoked: 0 };
    const n = await db('ai_access_keys').whereIn('id', stale).whereNull('revoked_at')
      .update({ revoked_at: new Date(), revoked_reason: 'Credentials changed at Obligate', updated_at: new Date() });
    keyBans.invalidate();
    await this.dropOAuthTokens(stale);
    return { revoked: n };
  },
};

export { generateKey, parseKey };
