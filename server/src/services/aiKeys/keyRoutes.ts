import type { AiKeyApprovalCategory, AiKeyScope } from '@oblihub/shared';

// ─── Routes an access key may reach ──────────────────────────────────────────
//
// The net under the permission services: a key request to /api is refused (403) unless its
// method + path is listed here, with the right that opens it. Every listed route was reviewed for a
// NON-admin caller: requirePermission + requireStackAccess / requireContainerAccess / the managed
// stack param guard / filterStacksByTeam narrow to the key's perimeter (keyContext.ts). On top:
//   - guard: a perimeter / safety check run BEFORE the route (keyGuards.ts) — the target must be
//     inside the key, never Oblihub itself (nor a host-level container for the console), a compose
//     it writes must pass composeGuard, a proxy host must point at its containers under its domains;
//   - approval: the category the owner may protect per key ('delete' always waits for approval);
//   - mask: secrets removed from the answer (env values) unless the key may write them;
//   - created: the answer's id joins the key's perimeter (a stack / proxy host it created).
//
// NOT listed on purpose: /proxy/hosts (every host, not per team), /managed-stacks/:id/effective-config
// and /source/* (secrets / files), /engines and /docker/* (whole-engine objects), users, teams,
// roles, settings, SSO, bans, AI keys and approvals.
//
// Paths are relative to /api, without the query string.

export type KeyGuard =
  | 'container'          // container id in the path: inside the key, not Oblihub's own
  | 'container-console'  // + not a host-level container (privileged, host namespaces, host-root mounts…)
  | 'stack'              // stack id in the path: inside the key, not Oblihub's own stack
  | 'managed-stack'      // managed stack id in the path: inside the key, not Oblihub's own
  | 'managed-update'     // managed-stack + no rename / engine move, compose checked (composeGuard)
  | 'managed-create'     // engine inside the key, compose checked
  | 'stack-resources'    // stack + not Standalone, MPS settings left as stored
  | 'stack-param'        // stack id in the path (proxy by stack): inside the key
  | 'quick-setup'        // proxy host towards a container of the key, domains under its domains
  | 'proxy-created';     // a proxy host the key created

export type KeyMask = 'container-env' | 'managed-env';

export interface KeyRoute {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: RegExp;
  scope: AiKeyScope;
  guard?: KeyGuard;
  approval?: AiKeyApprovalCategory | 'delete';
  mask?: KeyMask;
  created?: 'managed-stack' | 'proxy-host';
}

const ID = '([1-9]\\d{0,9})';
const r = (method: KeyRoute['method'], path: string, scope: AiKeyScope, extra: Partial<KeyRoute> = {}): KeyRoute =>
  ({ method, path: new RegExp(`^${path}/?$`), scope, ...extra });

export const KEY_ROUTES: KeyRoute[] = [
  // ── Stacks (read) ──
  r('GET', '/stacks', 'stacks.read'),
  r('GET', '/stacks/activity', 'stacks.read'),
  r('GET', `/stacks/${ID}`, 'stacks.read'),
  r('GET', `/stacks/${ID}/history`, 'stacks.read'),
  r('GET', `/stacks/${ID}/resources`, 'stacks.read'),
  r('GET', `/stacks/${ID}/maintenance`, 'stacks.read'),
  r('GET', `/containers/${ID}/wake-status`, 'stacks.read'),
  r('GET', `/containers/${ID}/inspect`, 'stacks.read', { guard: 'container', mask: 'container-env' }),
  r('GET', '/managed-stacks', 'stacks.read', { mask: 'managed-env' }),
  r('GET', `/managed-stacks/${ID}`, 'stacks.read', { guard: 'managed-stack', mask: 'managed-env' }),
  r('GET', `/managed-stacks/${ID}/deploy-history`, 'stacks.read', { guard: 'managed-stack' }),

  // ── Logs ──
  r('GET', `/containers/${ID}/logs`, 'logs.read', { guard: 'container' }),

  // ── Updates (direct: what Oblihub does on its own schedule) ──
  r('POST', `/stacks/${ID}/check`, 'updates.run', { guard: 'stack' }),
  r('POST', `/stacks/${ID}/update`, 'updates.run', { guard: 'stack' }),
  r('POST', `/containers/${ID}/check`, 'updates.run', { guard: 'container' }),
  r('POST', `/containers/${ID}/cancel-update`, 'updates.run', { guard: 'container' }),
  r('POST', `/managed-stacks/${ID}/pull`, 'updates.run', { guard: 'managed-stack' }),

  // ── Power ──
  r('POST', `/stacks/${ID}/restart`, 'stacks.power', { guard: 'stack', approval: 'deploy' }),
  r('POST', `/containers/${ID}/restart`, 'stacks.power', { guard: 'container', approval: 'deploy' }),
  r('POST', `/containers/${ID}/start`, 'stacks.power', { guard: 'container', approval: 'deploy' }),
  r('POST', `/containers/${ID}/stop`, 'stacks.power', { guard: 'container', approval: 'deploy' }),
  r('POST', `/containers/${ID}/sleep`, 'stacks.power', { guard: 'container', approval: 'deploy' }),
  r('POST', `/containers/${ID}/wake`, 'stacks.power', { guard: 'container', approval: 'deploy' }),

  // ── Deploy (managed stacks) ──
  r('POST', `/managed-stacks/${ID}/deploy`, 'stacks.deploy', { guard: 'managed-stack', approval: 'deploy' }),
  r('POST', `/managed-stacks/${ID}/redeploy`, 'stacks.deploy', { guard: 'managed-stack', approval: 'deploy' }),
  r('POST', `/managed-stacks/${ID}/stop`, 'stacks.deploy', { guard: 'managed-stack', approval: 'deploy' }),
  r('POST', `/managed-stacks/${ID}/rollback`, 'stacks.deploy', { guard: 'managed-stack', approval: 'deploy' }),

  // ── Limits and priority (same permission as the compose: stacks.manage) ──
  r('PUT', `/stacks/${ID}/resources`, 'compose.write', { guard: 'stack-resources', approval: 'compose' }),

  // ── Compose / .env ──
  r('PUT', `/managed-stacks/${ID}`, 'compose.write', { guard: 'managed-update', approval: 'compose' }),
  r('POST', `/managed-stacks/${ID}/source/git-pull`, 'compose.write', { guard: 'managed-stack', approval: 'compose' }),
  r('POST', '/managed-stacks', 'stacks.create', { guard: 'managed-create', approval: 'compose', created: 'managed-stack' }),

  // ── Deletion: always a human approval ──
  r('POST', `/managed-stacks/${ID}/down`, 'stacks.delete', { guard: 'managed-stack', approval: 'delete' }),
  r('DELETE', `/managed-stacks/${ID}`, 'stacks.delete', { guard: 'managed-stack', approval: 'delete' }),
  r('DELETE', `/stacks/${ID}`, 'stacks.delete', { guard: 'stack', approval: 'delete' }),

  // ── Console ──
  r('POST', `/containers/${ID}/exec`, 'console', { guard: 'container-console', approval: 'console' }),
  r('POST', `/containers/${ID}/shell`, 'console', { guard: 'container-console', approval: 'console' }),

  // ── Proxy ──
  r('GET', `/proxy/hosts/by-stack/${ID}`, 'proxy.read', { guard: 'stack-param' }),
  r('POST', '/proxy/hosts/quick-setup', 'proxy.manage', { guard: 'quick-setup', approval: 'proxy', created: 'proxy-host' }),
  r('POST', `/proxy/hosts/${ID}/toggle`, 'proxy.manage', { guard: 'proxy-created', approval: 'proxy' }),
  r('DELETE', `/proxy/hosts/${ID}`, 'proxy.manage', { guard: 'proxy-created', approval: 'proxy' }),
];

/** The listed route matching this request (+ the ids of its path), if any. */
export function matchKeyRoute(method: string, path: string): (KeyRoute & { params: number[] }) | null {
  const m = method.toUpperCase();
  const p = path.split('?')[0];
  // No normalisation: a path with `//`, `..`, `%2e` or a trailing segment never matches.
  for (const k of KEY_ROUTES) {
    if (k.method !== m) continue;
    const hit = k.path.exec(p);
    if (hit) return { ...k, params: hit.slice(1).map(Number) };
  }
  return null;
}

/** Does this action of the key wait for a human approval? */
export function needsApproval(route: Pick<KeyRoute, 'approval'>, protectedCategories: readonly string[]): boolean {
  if (!route.approval) return false;
  return route.approval === 'delete' || protectedCategories.includes(route.approval);
}
