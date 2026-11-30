import { AsyncLocalStorage } from 'async_hooks';
import type { AiKeyApprovalCategory, AiKeyKind, AiKeyPerimeterMode, AiKeyScope, Team, TeamResource } from '@oblihub/shared';
import { db } from '../../db';

// ─── Context of the access key serving the current request ───────────────────
//
// aiKeyAuth runs the rest of a key request inside `keyStore.run(...)`, so every service reached by
// that request can ask "is a key acting, and within which perimeter?" without threading it.
//
// Only a key of an ADMIN whose every perimeter is 'all' runs as role 'admin' (fullAdmin). Any other
// key runs as its creator's role, or as KEY_ADMIN_ROLE for an admin creator: no `role === 'admin'`
// test of the code base passes for it (fail closed), and the two places that hold access answer
// from here:
//   - permissionService.hasPermission: KEY_ADMIN_ROLE holds every permission (the admin's rights,
//     the allowlist of keyRoutes and the key's rights still cut them down);
//   - teamService.getTeamsForUser: the creator's teams narrowed to the key's stacks (keyTeams), so
//     userHasAccess, filterStacksByTeam and canAccessManagedStack narrow without knowing about keys.

export const KEY_ADMIN_ROLE = 'ai-key-admin';

/** What a verified key may do during ONE request (rebuilt from the creator's CURRENT rights). */
export interface AiKeyContext {
  keyId: number;
  keyName: string;
  kind: AiKeyKind;
  userId: number;
  username: string;
  /** users.role of the creator, read now. */
  ownerRole: string;
  ownerIsAdmin: boolean;
  /** The key's rights the creator still holds now. */
  scopes: AiKeyScope[];
  approvals: AiKeyApprovalCategory[];
  stackScope: AiKeyPerimeterMode;
  stackIds: number[];
  /** Managed stacks the key created (always inside its perimeter). */
  createdManagedStackIds: number[];
  engineScope: AiKeyPerimeterMode;
  engineIds: number[];
  domainScope: AiKeyPerimeterMode;
  domains: string[];
  createdProxyHostIds: number[];
  /** Admin creator AND every perimeter 'all': the only key that runs as role admin. */
  fullAdmin: boolean;
  /** The agent's address (relayed for the MCP loopback calls). */
  ip: string;
}

interface Store {
  key: AiKeyContext;
  stacks?: Promise<StackPerimeter>;
}

export const keyStore = new AsyncLocalStorage<Store>();

/** The key acting on this request, if any. */
export function currentKey(): AiKeyContext | null {
  return keyStore.getStore()?.key ?? null;
}

/** The key on this request when it is bound by a perimeter (not full admin). */
export function restrictedKey(): AiKeyContext | null {
  const k = currentKey();
  return k && !k.fullAdmin ? k : null;
}

/** The session role a key runs with. */
export function keySessionRole(k: AiKeyContext): string {
  if (k.fullAdmin) return 'admin';
  return k.ownerIsAdmin ? KEY_ADMIN_ROLE : k.ownerRole;
}

// ── Stack perimeter ─────────────────────────────────────────────────────────

export interface StackPerimeter {
  /** 'all' = every stack the creator sees; else the stacks rows inside the key. */
  stacks: 'all' | Set<number>;
  /** Managed stacks the key created, by (project, engine). */
  created: Array<{ id: number; composeProject: string; engineId: number | null }>;
}

async function computeStacks(k: AiKeyContext): Promise<StackPerimeter> {
  const created = k.createdManagedStackIds.length
    ? (await db('managed_stacks').whereIn('id', k.createdManagedStackIds).select('id', 'compose_project', 'engine_id') as Array<{ id: number; compose_project: string; engine_id: number | null }>)
      .map((r) => ({ id: r.id, composeProject: r.compose_project, engineId: r.engine_id ?? null }))
    : [];
  if (k.stackScope === 'all') return { stacks: 'all', created };
  const ids = new Set<number>(k.stackIds);
  // The stacks rows of the managed stacks it created (same compose project on the same engine).
  for (const c of created) {
    const q = db('stacks').where({ compose_project: c.composeProject });
    if (c.engineId == null) q.whereNull('engine_id'); else q.where({ engine_id: c.engineId });
    for (const id of await q.pluck('id') as number[]) ids.add(id);
  }
  return { stacks: ids, created };
}

/** The stack perimeter of the current request's key (computed once per request). */
export function stackPerimeter(k: AiKeyContext): Promise<StackPerimeter> {
  const store = keyStore.getStore();
  if (!store || store.key !== k) return computeStacks(k);
  if (!store.stacks) store.stacks = computeStacks(k);
  return store.stacks;
}

/** Is the managed stack (project, engine) one the key created? */
export async function keyCreatedManagedStack(k: AiKeyContext, project: string, engineId: number | null): Promise<boolean> {
  const p = await stackPerimeter(k);
  return p.created.some((c) => c.composeProject === project && (c.engineId ?? null) === (engineId ?? null));
}

/**
 * The creator's teams as the key sees them (teamService.getTeamsForUser, key requests only):
 *  - stack perimeter 'all': the creator's own teams, unchanged — or, for an admin creator (who
 *    holds every stack by role, not by team), one team holding every resource;
 *  - 'selected': only resources inside the perimeter. An admin creator gets one team holding the
 *    perimeter's stacks; a non-admin creator keeps each team's grants that fall inside it (an
 *    "all resources" team becomes the perimeter's stacks, its exclusions kept).
 */
export async function keyTeams(k: AiKeyContext, ownTeams: () => Promise<Team[]>): Promise<Team[]> {
  const p = await stackPerimeter(k);
  const synthetic = (resources: TeamResource[], allResources: boolean): Team => ({
    id: -k.keyId, name: `AI key ${k.keyName}`, description: null, allResources,
    maxStacks: null, maxContainers: null, maxCertificates: null, maxProxyHosts: null,
    members: [], resources, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
  });
  const stackRes = (id: number): TeamResource => ({ id: 0, resourceType: 'stack', resourceId: id, resourceName: '', excluded: false });

  if (p.stacks === 'all') return k.ownerIsAdmin ? [synthetic([], true)] : ownTeams();
  const inside = p.stacks;
  if (k.ownerIsAdmin) return [synthetic([...inside].map(stackRes), false)];

  const teams = await ownTeams();
  const containerIds = [...new Set(teams.flatMap((t) => t.resources.filter((r) => r.resourceType === 'container').map((r) => r.resourceId)))];
  const containerStack = new Map<number, number | null>();
  if (containerIds.length) {
    for (const r of await db('containers').whereIn('id', containerIds).select('id', 'stack_id') as Array<{ id: number; stack_id: number | null }>) {
      containerStack.set(r.id, r.stack_id);
    }
  }
  const inPerimeter = (r: TeamResource): boolean => r.resourceType === 'stack'
    ? inside.has(r.resourceId)
    : inside.has(containerStack.get(r.resourceId) ?? -1);
  return teams.map((t) => {
    if (t.allResources) {
      const excludedStacks = new Set(t.resources.filter((r) => r.excluded && r.resourceType === 'stack').map((r) => r.resourceId));
      const kept = [...inside].filter((id) => !excludedStacks.has(id)).map(stackRes);
      const exclusions = t.resources.filter((r) => r.excluded && r.resourceType === 'container' && inPerimeter(r));
      return { ...t, allResources: false, resources: [...kept, ...exclusions] };
    }
    return { ...t, resources: t.resources.filter(inPerimeter) };
  });
}
