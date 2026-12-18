import type { Request, Response } from 'express';
import { AI_KEY_APPROVAL_MESSAGE, type AiKeyScope } from '@oblihub/shared';
import { db } from '../../db';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { internalCallHeaders, keyClientIp } from '../../middleware/aiKeyAuth';
import { stackPerimeter, type AiKeyContext } from './keyContext';
import { AI_KEY_GUIDE } from './guide';
import { listApprovals } from './keyApprovals';
import { keyShells } from './keyShells';
import { auditKey } from './keyAudit';

// ─── MCP server of the AI access keys ────────────────────────────────────────
//
// Stateless Streamable HTTP, written by hand like Obliance's / Oblimint's mcp.ts: POST /mcp takes
// JSON-RPC 2.0 (one message or a batch of at most 20) and answers JSON. Methods: initialize, ping,
// tools/list, tools/call; notifications get no reply. initialize's instructions tell the agent its
// perimeter.
//
// Tools call the REST routes of this same server over loopback with the agent's own credential
// (callApi): the key allowlist (keyRoutes.ts), its guards / approvals / masks, every route guard
// and the perimeter apply exactly as for a direct call. The agent's address is relayed under this
// process's secret (aiKeyAuth.internalCallHeaders), so bans and audit see it, not 127.0.0.1.
// Only the shell_* tools (sessions of this process, bound to the key) and the approval reads (rows
// of the key) are served in-process.

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BATCH = 20;
const MAX_TEXT = 200_000;

interface JsonRpcMessage { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }
interface ToolResult { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

class ToolError extends Error {}
class ApprovalPending extends Error {
  constructor(readonly approvalId: number, readonly expiresAt: string | undefined) { super('approval pending'); }
}

interface ToolEnv { req: Request; key: AiKeyContext; bearer: string }

interface ToolDef {
  name: string;
  title: string;
  description: string;
  scope: AiKeyScope | null;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  destructive?: boolean;
  run(env: ToolEnv, args: Record<string, unknown>): Promise<unknown>;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const INT = (description: string) => ({ type: 'integer', description });
const STR = (description: string) => ({ type: 'string', description });
const STACK = INT('Stack id (list_stacks).');
const CONTAINER = INT("Container id (Oblihub's id, from get_stack — not the Docker id).");
const MANAGED = INT('Managed stack id (list_managed_stacks).');

function intArg(args: Record<string, unknown>, name: string, required = true): number | undefined {
  const v = args[name];
  if (v === undefined || v === null || v === '') {
    if (required) throw new ToolError(`${name} is required`);
    return undefined;
  }
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 2_147_483_647) throw new ToolError(`${name} must be a positive integer`);
  return n;
}

function strArg(args: Record<string, unknown>, name: string, max = 200, required = false): string | undefined {
  const v = args[name];
  if (v === undefined || v === null || v === '') {
    if (required) throw new ToolError(`${name} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw new ToolError(`${name} must be a string`);
  if (v.length > max) throw new ToolError(`${name}: at most ${max} characters`);
  return v;
}

function oneOf<T extends string>(args: Record<string, unknown>, name: string, values: readonly T[]): T {
  const v = args[name];
  if (typeof v !== 'string' || !(values as readonly string[]).includes(v)) throw new ToolError(`${name} must be one of: ${values.join(', ')}`);
  return v as T;
}

/** One REST call of this server, as the agent (same credential, same address). */
async function callApi(env: ToolEnv, method: string, path: string, query?: Record<string, unknown>, body?: unknown): Promise<unknown> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, String(v));
  }
  const q = qs.toString();
  const res = await fetch(`http://127.0.0.1:${config.port}/api${path}${q ? `?${q}` : ''}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.bearer}`,
      ...internalCallHeaders(keyClientIp(env.req)),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });
  const text = await res.text();
  let json: unknown = text;
  try { json = text ? JSON.parse(text) : null; } catch { /* plain text answer */ }
  if (res.status === 202) {
    const data = json && typeof json === 'object' ? (json as { data?: { approvalId?: number; status?: string; expiresAt?: string } }).data : undefined;
    if (data?.status === 'pending_approval') throw new ApprovalPending(Number(data.approvalId), data.expiresAt);
  }
  if (!res.ok) {
    const err = (json && typeof json === 'object' ? (json as { error?: unknown }).error : null) ?? text;
    throw new ToolError(`${res.status}: ${String(err).slice(0, 800)}`);
  }
  // A resources Save answers with the stack AND what was applied: keep both.
  if (json && typeof json === 'object' && 'data' in json && 'apply' in json) return { stack: json.data, apply: json.apply };
  return json && typeof json === 'object' && 'data' in (json as object) ? (json as { data: unknown }).data : json;
}

/** The REST fields set_stack_resources changes. Types are refused here: the route clamps or drops what it does not understand. */
export function resourceChange(a: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const put = (arg: string, field: string, ok: (v: unknown) => boolean, what: string) => {
    if (!(arg in a) || a[arg] === undefined) return;
    if (!ok(a[arg])) throw new ToolError(`${arg} must be ${what}`);
    out[field] = a[arg];
  };
  const within = (min: number, max: number, int: boolean) => (v: unknown) =>
    v === null || (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max && (!int || Number.isInteger(v)));
  const among = (values: readonly unknown[]) => (v: unknown) => values.includes(v);
  const PRIORITIES = ['critical', 'normal', 'opportunistic'];
  const SIGNALS = ['nginx-traffic', 'gpu-util', 'nginx-and-gpu', 'gpu-only', null];
  put('priority', 'priority', among(PRIORITIES), PRIORITIES.join(', '));
  put('yields_to_stack_ids', 'yieldsToStackIds', (v) => v === null || (Array.isArray(v) && v.length <= 200 && v.every((n) => Number.isSafeInteger(n) && n > 0)), 'a list of stack ids, or null');
  put('idle_timeout_sec', 'yieldIdleTimeoutSeconds', within(1, 86400, true), 'an integer from 1 to 86400, or null');
  put('yield_mode', 'yieldMode', among(['stop', 'pause', null]), 'stop, pause or null');
  put('activity_signal', 'yieldSignalSource', among(SIGNALS), SIGNALS.map(String).join(', '));
  put('per_gpu', 'yieldPerGpu', (v) => typeof v === 'boolean', 'true or false');
  put('traffic_window_sec', 'yieldArmSeconds', within(10, 86400, true), 'an integer from 10 to 86400, or null');
  put('visible_gpu_ids', 'visibleGpuIds', (v) => v === null || (Array.isArray(v) && v.length <= 64 && v.every((g) => typeof g === 'string')), 'a list of GPU indexes or uuids (strings), or null');
  put('cpu_percent', 'cpuPercent', within(0, 100, false), 'a number from 0 to 100, or null');
  put('ram_percent', 'ramPercent', within(0, 100, false), 'a number from 0 to 100, or null');
  if (!Object.keys(out).length) throw new ToolError('Give at least one setting to change');
  return out;
}

/** A container of the key, re-checked (the console tools keep a shell open across requests). */
async function containerStillInside(env: ToolEnv, containerId: number): Promise<void> {
  if (env.key.fullAdmin) return;
  const { teamService } = await import('../team.service');
  if (!(await teamService.userHasAccess(env.key.userId, 'container', containerId))) throw new ToolError('This container left the perimeter of the key');
}

async function describeKey(key: AiKeyContext) {
  const p = await stackPerimeter(key);
  let stacks: Array<{ id: number; name: string; engineId: number | null }> = [];
  const rows = await db('stacks').orderBy('name').select('id', 'name', 'engine_id') as Array<{ id: number; name: string; engine_id: number | null }>;
  if (key.fullAdmin) stacks = rows.map((r) => ({ id: r.id, name: r.name, engineId: r.engine_id }));
  else {
    const { filterStacksByTeam } = await import('../../middleware/permissions');
    const role = key.ownerIsAdmin ? 'ai-key-admin' : key.ownerRole;
    stacks = (await filterStacksByTeam(key.userId, role, rows) as typeof rows).map((r) => ({ id: r.id, name: r.name, engineId: r.engine_id }));
  }
  const engines = await db('docker_engines').orderBy('name').select('id', 'name') as Array<{ id: number; name: string }>;
  return {
    key: { id: key.keyId, name: key.keyName, kind: key.kind },
    actingAs: { userId: key.userId, username: key.username, role: key.ownerRole },
    rights: key.scopes,
    approvalsRequiredFor: [...key.approvals, 'delete (always)'],
    stacks: { scope: key.stackScope === 'all' ? 'every stack of the creator' : 'selected + the ones the key creates', visible: stacks, createdManagedStackIds: p.created.map((c) => c.id) },
    enginesForCreation: key.scopes.includes('stacks.create')
      ? (key.engineScope === 'all' ? engines : engines.filter((e) => key.engineIds.includes(e.id)))
      : 'no stack creation right',
    domains: key.scopes.includes('proxy.manage') ? (key.domainScope === 'all' ? 'every domain' : key.domains) : 'no proxy management right',
    consoleEnabled: config.allowConsole,
  };
}

// ── Tools ────────────────────────────────────────────────────────────────────

const TOOLS: ToolDef[] = [
  {
    name: 'whoami', title: 'Who am I', scope: null, readOnly: true,
    description: 'The account this key acts as, its rights, its stacks, engines and domains, and the actions that wait for an approval. Call it first.',
    inputSchema: obj({}), run: async (env) => describeKey(env.key),
  },
  {
    name: 'get_guide', title: 'Guide', scope: null, readOnly: true,
    description: 'How Oblihub works, the ids, how to diagnose / deploy / publish, the rules this key must respect. Read it before a first change.',
    inputSchema: obj({}), run: async () => AI_KEY_GUIDE,
  },
  {
    name: 'list_approvals', title: 'Approval requests', scope: null, readOnly: true,
    description: 'The approval requests filed for this key (latest first), with their status and result.',
    inputSchema: obj({ status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'expired', 'executed', 'failed'] } }),
    run: async (env, a) => (await listApprovals({ keyId: env.key.keyId, status: strArg(a, 'status', 16), limit: 30 })).map(({ body: _b, ...rest }) => rest),
  },
  {
    name: 'get_approval', title: 'Approval request', scope: null, readOnly: true,
    description: 'One approval request of this key: its status and, once executed, the result of the action.',
    inputSchema: obj({ approval_id: INT('Approval id') }, ['approval_id']),
    run: async (env, a) => {
      const [ap] = await listApprovals({ keyId: env.key.keyId, id: intArg(a, 'approval_id') });
      if (!ap) throw new ToolError('No such approval request for this key');
      const { body: _b, ...rest } = ap;
      return rest;
    },
  },

  // ── Read ──
  {
    name: 'list_stacks', title: 'List stacks', scope: 'stacks.read', readOnly: true,
    description: 'Stacks of the key with their containers, statuses and available updates.',
    inputSchema: obj({}), run: (env) => callApi(env, 'GET', '/stacks'),
  },
  {
    name: 'get_stack', title: 'Stack', scope: 'stacks.read', readOnly: true,
    description: 'One stack: its containers (ids, images, states, update status, errors, ports).',
    inputSchema: obj({ stack_id: STACK }, ['stack_id']), run: (env, a) => callApi(env, 'GET', `/stacks/${intArg(a, 'stack_id')}`),
  },
  {
    name: 'get_stack_history', title: 'Update history', scope: 'stacks.read', readOnly: true,
    description: 'Update history of a stack (pulls, recreations, failures).',
    inputSchema: obj({ stack_id: STACK }, ['stack_id']), run: (env, a) => callApi(env, 'GET', `/stacks/${intArg(a, 'stack_id')}/history`),
  },
  {
    name: 'inspect_container', title: 'Inspect container', scope: 'stacks.read', readOnly: true,
    description: 'Ports, mounts, networks, restart policy, labels and environment variable names (values masked unless the key may write compose files).',
    inputSchema: obj({ container_id: CONTAINER }, ['container_id']), run: (env, a) => callApi(env, 'GET', `/containers/${intArg(a, 'container_id')}/inspect`),
  },
  {
    name: 'list_managed_stacks', title: 'Managed stacks', scope: 'stacks.read', readOnly: true,
    description: 'Managed stacks of the key (compose stored by Oblihub): id, name, status, engine.',
    inputSchema: obj({}),
    run: async (env) => ((await callApi(env, 'GET', '/managed-stacks')) as Array<Record<string, unknown>> ?? [])
      .map((s) => ({ id: s.id, name: s.name, status: s.status, engineId: s.engineId, composeProject: s.composeProject, sourceType: s.sourceType, errorMessage: s.errorMessage })),
  },
  {
    name: 'get_managed_stack', title: 'Managed stack', scope: 'stacks.read', readOnly: true,
    description: 'A managed stack: compose file, .env (values masked unless the key may write compose files), status, source.',
    inputSchema: obj({ managed_stack_id: MANAGED }, ['managed_stack_id']), run: (env, a) => callApi(env, 'GET', `/managed-stacks/${intArg(a, 'managed_stack_id')}`),
  },
  {
    name: 'get_deploy_history', title: 'Deploy history', scope: 'stacks.read', readOnly: true,
    description: 'Deploys of a managed stack (with their output and the compose of each version).',
    inputSchema: obj({ managed_stack_id: MANAGED }, ['managed_stack_id']), run: (env, a) => callApi(env, 'GET', `/managed-stacks/${intArg(a, 'managed_stack_id')}/deploy-history`),
  },
  {
    name: 'list_engines', title: 'Engines', scope: 'stacks.create', readOnly: true,
    description: 'Docker engines where this key may create stacks.',
    inputSchema: obj({}),
    run: async (env) => {
      const rows = await db('docker_engines').orderBy('name').select('id', 'name', 'is_default') as Array<{ id: number; name: string; is_default?: boolean }>;
      return env.key.engineScope === 'all' ? rows : rows.filter((e) => env.key.engineIds.includes(e.id));
    },
  },

  // ── Logs ──
  {
    name: 'get_container_logs', title: 'Container logs', scope: 'logs.read', readOnly: true,
    description: 'The last lines of a container\'s logs (timestamps included; at most 2000 lines / 256 KB, the newest kept).',
    inputSchema: obj({ container_id: CONTAINER, tail: INT('Lines (default 200, max 2000)'), since: STR('Unix seconds or ISO date') }, ['container_id']),
    run: (env, a) => callApi(env, 'GET', `/containers/${intArg(a, 'container_id')}/logs`, { tail: intArg(a, 'tail', false), since: strArg(a, 'since', 40) }),
  },

  // ── Updates ──
  {
    name: 'check_stack', title: 'Check for updates', scope: 'updates.run', readOnly: false,
    description: 'Check the images of a stack against their registries now.',
    inputSchema: obj({ stack_id: STACK }, ['stack_id']), run: (env, a) => callApi(env, 'POST', `/stacks/${intArg(a, 'stack_id')}/check`),
  },
  {
    name: 'update_stack', title: 'Update a stack', scope: 'updates.run', readOnly: false,
    description: 'Pull the new images of a stack and recreate its containers (excluded containers are skipped).',
    inputSchema: obj({ stack_id: STACK }, ['stack_id']), run: (env, a) => callApi(env, 'POST', `/stacks/${intArg(a, 'stack_id')}/update`),
  },
  {
    name: 'check_container', title: 'Check a container', scope: 'updates.run', readOnly: false,
    description: 'Check the image of one container now.',
    inputSchema: obj({ container_id: CONTAINER }, ['container_id']), run: (env, a) => callApi(env, 'POST', `/containers/${intArg(a, 'container_id')}/check`),
  },
  {
    name: 'cancel_update', title: 'Cancel an update', scope: 'updates.run', readOnly: false,
    description: 'Cancel the running update (pull) of a container.',
    inputSchema: obj({ container_id: CONTAINER }, ['container_id']), run: (env, a) => callApi(env, 'POST', `/containers/${intArg(a, 'container_id')}/cancel-update`),
  },
  {
    name: 'pull_managed_stack', title: 'Pull images', scope: 'updates.run', readOnly: false,
    description: 'Pull the images of a managed stack (does not restart it).',
    inputSchema: obj({ managed_stack_id: MANAGED }, ['managed_stack_id']), run: (env, a) => callApi(env, 'POST', `/managed-stacks/${intArg(a, 'managed_stack_id')}/pull`),
  },

  // ── Power / deploy ──
  {
    name: 'restart_stack', title: 'Restart a stack', scope: 'stacks.power', readOnly: false,
    description: 'Restart every container of a stack.',
    inputSchema: obj({ stack_id: STACK }, ['stack_id']), run: (env, a) => callApi(env, 'POST', `/stacks/${intArg(a, 'stack_id')}/restart`),
  },
  {
    name: 'container_action', title: 'Container action', scope: 'stacks.power', readOnly: false,
    description: 'start / stop / restart / sleep / wake one container.',
    inputSchema: obj({ container_id: CONTAINER, action: { type: 'string', enum: ['start', 'stop', 'restart', 'sleep', 'wake'] } }, ['container_id', 'action']),
    run: (env, a) => callApi(env, 'POST', `/containers/${intArg(a, 'container_id')}/${oneOf(a, 'action', ['start', 'stop', 'restart', 'sleep', 'wake'] as const)}`),
  },
  {
    name: 'managed_stack_action', title: 'Deploy / stop', scope: 'stacks.deploy', readOnly: false,
    description: 'deploy (compose up), redeploy (pull + up), stop, or rollback (git_ref of a previous deploy) a managed stack. Follow it with get_managed_stack / get_deploy_history.',
    inputSchema: obj({ managed_stack_id: MANAGED, action: { type: 'string', enum: ['deploy', 'redeploy', 'stop', 'rollback'] }, git_ref: STR('rollback: the git ref of a previous deploy') }, ['managed_stack_id', 'action']),
    run: (env, a) => {
      const action = oneOf(a, 'action', ['deploy', 'redeploy', 'stop', 'rollback'] as const);
      return callApi(env, 'POST', `/managed-stacks/${intArg(a, 'managed_stack_id')}/${action}`, undefined, action === 'rollback' ? { gitRef: strArg(a, 'git_ref', 200) } : {});
    },
  },

  // ── Limits and priority ──
  {
    name: 'get_stack_resources', title: 'Limits and priority', scope: 'stacks.read', readOnly: true,
    description: 'Limits and priority settings of a stack, the GPUs of its engine, and the Critical stacks it may yield to.',
    inputSchema: obj({ stack_id: STACK }, ['stack_id']), run: (env, a) => callApi(env, 'GET', `/stacks/${intArg(a, 'stack_id')}/resources`),
  },
  {
    name: 'set_stack_resources', title: 'Set limits and priority', scope: 'compose.write', readOnly: false,
    description: 'Change the priority settings and limits of a stack; what you omit keeps its value, null clears it. yields_to_stack_ids replaces the whole list. '
      + 'Changing only yields_to_stack_ids, activity_signal, per_gpu, traffic_window_sec, idle_timeout_sec or yield_mode touches no container (effective within 30 s). '
      + 'Changing priority, visible_gpu_ids or a cap may RECREATE the containers of the stack: not while a job runs. See "Priorities" in get_guide.',
    inputSchema: obj({
      stack_id: STACK,
      priority: { type: 'string', enum: ['critical', 'normal', 'opportunistic'] },
      yields_to_stack_ids: { type: ['array', 'null'], items: { type: 'integer' }, description: 'Opportunistic stack: the Critical stacks it makes room for (whole list)' },
      idle_timeout_sec: { type: ['integer', 'null'], description: 'Opportunistic stack: resumes after the Critical stacks were quiet this long (1-86400, default 30)' },
      yield_mode: { type: ['string', 'null'], enum: ['stop', 'pause', null], description: 'Opportunistic stack: stop frees the VRAM, pause keeps it' },
      activity_signal: { type: ['string', 'null'], enum: ['nginx-traffic', 'gpu-util', 'nginx-and-gpu', 'gpu-only', null], description: 'Critical stack: what counts as activity (gpu-util = traffic OR GPU)' },
      per_gpu: { type: 'boolean', description: 'Critical stack, nginx-and-gpu / gpu-only: only the stacks of the GPU in use yield' },
      traffic_window_sec: { type: ['integer', 'null'], description: 'nginx-and-gpu: how long traffic keeps GPU work counting (10-86400, default 600)' },
      visible_gpu_ids: { type: ['array', 'null'], items: { type: 'string' }, description: 'GPU indexes or uuids; null = no restriction, [] = none' },
      cpu_percent: { type: ['number', 'null'], description: 'Cap, 0-100 % of the engine' },
      ram_percent: { type: ['number', 'null'], description: 'Cap, 0-100 % of the engine' },
    }, ['stack_id']),
    run: async (env, a) => {
      const id = intArg(a, 'stack_id');
      const change = resourceChange(a);
      const stack = await callApi(env, 'GET', `/stacks/${id}`) as { resourceLimits?: Record<string, unknown> | null };
      const before = stack.resourceLimits ?? { priority: 'normal' };
      const out = await callApi(env, 'PUT', `/stacks/${id}/resources`, undefined, { ...before, ...change }) as { stack: { resourceLimits: unknown }; apply: unknown };
      return { before, saved: out.stack.resourceLimits, apply: out.apply };
    },
  },

  // ── Compose ──
  {
    name: 'update_managed_stack', title: 'Edit compose / .env', scope: 'compose.write', readOnly: false,
    description: 'Replace the compose file and/or the .env of a managed stack (whole contents). Redeploy afterwards to apply. Host-level settings and host mounts are refused (see get_guide).',
    inputSchema: obj({ managed_stack_id: MANAGED, compose_content: STR('Whole compose file'), env_content: STR('Whole .env file') }, ['managed_stack_id']),
    run: (env, a) => {
      const body: Record<string, unknown> = {};
      const c = strArg(a, 'compose_content', 60_000);
      const e = a.env_content === '' ? '' : strArg(a, 'env_content', 20_000);
      if (c !== undefined) body.composeContent = c;
      if (e !== undefined) body.envContent = e;
      if (!Object.keys(body).length) throw new ToolError('Give compose_content and/or env_content');
      return callApi(env, 'PUT', `/managed-stacks/${intArg(a, 'managed_stack_id')}`, undefined, body);
    },
  },
  {
    name: 'git_pull_managed_stack', title: 'Git pull', scope: 'compose.write', readOnly: false,
    description: 'Pull the git source of a managed stack (git-sourced stacks only).',
    inputSchema: obj({ managed_stack_id: MANAGED }, ['managed_stack_id']), run: (env, a) => callApi(env, 'POST', `/managed-stacks/${intArg(a, 'managed_stack_id')}/source/git-pull`),
  },
  {
    name: 'create_managed_stack', title: 'Create a stack', scope: 'stacks.create', readOnly: false,
    description: 'Create a managed stack (not deployed yet) on an engine of the key: name, compose file, .env. It joins the key. Then managed_stack_action deploy.',
    inputSchema: obj({ name: STR('Stack name (becomes the compose project)'), compose_content: STR('Compose file'), env_content: STR('.env file'), engine_id: INT('Engine (list_engines); default engine when omitted') }, ['name', 'compose_content']),
    run: (env, a) => callApi(env, 'POST', '/managed-stacks', undefined, {
      name: strArg(a, 'name', 128, true), composeContent: strArg(a, 'compose_content', 60_000, true),
      envContent: strArg(a, 'env_content', 20_000) ?? null, engineId: intArg(a, 'engine_id', false) ?? null,
    }),
  },
  {
    name: 'delete_managed_stack', title: 'Down / delete a stack', scope: 'stacks.delete', readOnly: false, destructive: true,
    description: 'down (stop and remove its containers) or delete (the managed stack itself) — ALWAYS waits for the owner\'s approval.',
    inputSchema: obj({ managed_stack_id: MANAGED, mode: { type: 'string', enum: ['down', 'delete'] } }, ['managed_stack_id', 'mode']),
    run: (env, a) => {
      const id = intArg(a, 'managed_stack_id');
      return oneOf(a, 'mode', ['down', 'delete'] as const) === 'down'
        ? callApi(env, 'POST', `/managed-stacks/${id}/down`)
        : callApi(env, 'DELETE', `/managed-stacks/${id}`);
    },
  },

  // ── Console ──
  {
    name: 'exec_command', title: 'Run a command', scope: 'console', readOnly: false,
    description: 'Run `/bin/sh -c <command>` in a container: exit code, stdout, stderr (timeout up to 120 s, 128 KB per stream).',
    inputSchema: obj({ container_id: CONTAINER, command: STR('Shell command'), timeout_sec: INT('Default 30, max 120'), user: STR('User (optional)'), workdir: STR('Absolute working directory (optional)') }, ['container_id', 'command']),
    run: (env, a) => callApi(env, 'POST', `/containers/${intArg(a, 'container_id')}/exec`, undefined, {
      command: strArg(a, 'command', 8000, true), timeoutSec: intArg(a, 'timeout_sec', false), user: strArg(a, 'user', 130), workdir: strArg(a, 'workdir', 500),
    }),
  },
  {
    name: 'shell_open', title: 'Open a shell', scope: 'console', readOnly: false,
    description: 'Open an interactive shell (/bin/sh, TTY) in a container. Returns a shell_id and the first output.',
    inputSchema: obj({ container_id: CONTAINER }, ['container_id']), run: (env, a) => callApi(env, 'POST', `/containers/${intArg(a, 'container_id')}/shell`),
  },
  {
    name: 'shell_send', title: 'Type in a shell', scope: 'console', readOnly: false,
    description: 'Type a line in an open shell (Enter added unless enter=false) and return what follows.',
    inputSchema: obj({ shell_id: STR('Shell id'), input: STR('Text to type'), enter: { type: 'boolean' }, wait_ms: INT('Wait for output, default 3000, max 30000') }, ['shell_id', 'input']),
    run: async (env, a) => {
      const shellId = strArg(a, 'shell_id', 64, true)!;
      const sh = keyShells.list(env.key.keyId).find((s) => s.shellId === shellId);
      if (sh) await containerStillInside(env, sh.containerId);
      const wait = Math.min(30_000, intArg(a, 'wait_ms', false) ?? 3000);
      const input = typeof a.input === 'string' ? a.input.slice(0, 8000) : '';
      return keyShells.send(env.key.keyId, env.key.ip, shellId, input, { enter: a.enter !== false, waitMs: wait });
    },
  },
  {
    name: 'shell_read', title: 'Read a shell', scope: 'console', readOnly: true,
    description: 'Wait for and return the new output of an open shell.',
    inputSchema: obj({ shell_id: STR('Shell id'), wait_ms: INT('Default 3000, max 30000') }, ['shell_id']),
    run: (env, a) => keyShells.read(env.key.keyId, strArg(a, 'shell_id', 64, true)!, Math.min(30_000, intArg(a, 'wait_ms', false) ?? 3000)),
  },
  {
    name: 'shell_close', title: 'Close a shell', scope: 'console', readOnly: false,
    description: 'Close an open shell.',
    inputSchema: obj({ shell_id: STR('Shell id') }, ['shell_id']),
    run: async (env, a) => { keyShells.close(env.key.keyId, strArg(a, 'shell_id', 64, true)!); return { closed: true }; },
  },
  {
    name: 'shell_list', title: 'Open shells', scope: 'console', readOnly: true,
    description: 'The shells this key opened.',
    inputSchema: obj({}), run: async (env) => keyShells.list(env.key.keyId),
  },

  // ── Proxy ──
  {
    name: 'list_proxy_hosts', title: 'Proxy hosts', scope: 'proxy.read', readOnly: true,
    description: 'Proxy hosts serving a stack of the key (or every stack of the key when stack_id is omitted).',
    inputSchema: obj({ stack_id: STACK }),
    run: async (env, a) => {
      const one = intArg(a, 'stack_id', false);
      if (one) return callApi(env, 'GET', `/proxy/hosts/by-stack/${one}`);
      const stacks = (await callApi(env, 'GET', '/stacks')) as Array<{ id: number; name: string }> ?? [];
      const out: Array<{ stackId: number; stack: string; hosts: unknown }> = [];
      for (const s of stacks.slice(0, 100)) out.push({ stackId: s.id, stack: s.name, hosts: await callApi(env, 'GET', `/proxy/hosts/by-stack/${s.id}`) });
      return out;
    },
  },
  {
    name: 'publish_container', title: 'Publish a container', scope: 'proxy.manage', readOnly: false,
    description: 'Create a proxy host towards a container of the key, on domain(s) under the key\'s domains, with an optional Let\'s Encrypt certificate.',
    inputSchema: obj({
      stack_id: STACK, container_id: CONTAINER,
      domains: { type: 'array', items: { type: 'string' }, description: 'Domain names (under the key\'s domains)' },
      port: INT('Container port to forward to'), scheme: { type: 'string', enum: ['http', 'https'] },
      letsencrypt: { type: 'boolean', description: 'Request a Let\'s Encrypt certificate' }, acme_email: STR('Email for Let\'s Encrypt'),
    }, ['stack_id', 'container_id', 'domains', 'port']),
    run: (env, a) => callApi(env, 'POST', '/proxy/hosts/quick-setup', undefined, {
      stackId: intArg(a, 'stack_id'), containerId: intArg(a, 'container_id'),
      domainNames: Array.isArray(a.domains) ? a.domains.filter((d): d is string => typeof d === 'string').slice(0, 20) : [],
      forwardPort: intArg(a, 'port'), forwardScheme: a.scheme === 'https' ? 'https' : 'http',
      requestCertificate: a.letsencrypt === true, acmeEmail: strArg(a, 'acme_email', 200),
    }),
  },
  {
    name: 'toggle_proxy_host', title: 'Enable / disable a proxy host', scope: 'proxy.manage', readOnly: false,
    description: 'Enable or disable a proxy host this key created.',
    inputSchema: obj({ proxy_host_id: INT('Proxy host id') }, ['proxy_host_id']),
    run: (env, a) => callApi(env, 'POST', `/proxy/hosts/${intArg(a, 'proxy_host_id')}/toggle`),
  },
  {
    name: 'delete_proxy_host', title: 'Delete a proxy host', scope: 'proxy.manage', readOnly: false, destructive: true,
    description: 'Delete a proxy host this key created.',
    inputSchema: obj({ proxy_host_id: INT('Proxy host id') }, ['proxy_host_id']),
    run: (env, a) => callApi(env, 'DELETE', `/proxy/hosts/${intArg(a, 'proxy_host_id')}`),
  },
];

export const MCP_TOOL_NAMES = TOOLS.map((t) => t.name);

function toolsFor(key: AiKeyContext): ToolDef[] {
  return TOOLS.filter((t) => !t.scope || key.scopes.includes(t.scope))
    .filter((t) => t.scope !== 'console' || config.allowConsole);
}

async function instructions(key: AiKeyContext): Promise<string> {
  const d = await describeKey(key);
  const stacks = d.stacks.visible.slice(0, 40).map((s) => `${s.name} (#${s.id})`).join(', ');
  return [
    'Oblihub is a self-hosted Docker manager: stacks of containers on Docker engines, image updates, managed compose stacks, a reverse proxy.',
    `This access key acts as the Oblihub account "${d.actingAs.username}" with that account's current rights, limited by the key.`,
    `Rights of the key: ${d.rights.join(', ')}.`,
    `Stacks (${d.stacks.visible.length}): ${stacks || 'none yet'}${d.stacks.visible.length > 40 ? ', …' : ''}.`,
    'Everything outside this perimeter does not exist for you: it answers "not found". Oblihub\'s own containers are never reachable.',
    `Actions waiting for the owner's approval: ${d.approvalsRequiredFor.join(', ')}. Such an action is not refused: it becomes an approval request. Tell the human: "${AI_KEY_APPROVAL_MESSAGE}" and give the request id; follow it with get_approval.`,
    'Call whoami for the details and get_guide for the full guide before a first change.',
  ].join(' ');
}

// ── JSON-RPC ─────────────────────────────────────────────────────────────────

const IN_PROCESS = new Set(['whoami', 'get_guide', 'list_approvals', 'get_approval', 'list_engines', 'shell_read', 'shell_close', 'shell_list']);

const rpcError = (id: JsonRpcMessage['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

function textResult(value: unknown, isError = false): ToolResult {
  let text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  if (text === undefined) text = 'null';
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n… (truncated: ask for a narrower result)`;
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

async function callTool(env: ToolEnv, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = toolsFor(env.key).find((t) => t.name === name);
  if (!tool) return textResult(`Unknown tool, or this key lacks the right it needs: ${name}`, true);
  try {
    const out = await tool.run(env, args ?? {});
    // Loopback calls are audited by the key API; the tools served in-process are audited here.
    if (IN_PROCESS.has(name)) auditKey({ keyId: env.key.keyId, userId: env.key.userId, ip: env.key.ip, surface: 'mcp', action: `tool ${name}`, outcome: 'ok' });
    return textResult(out);
  } catch (err) {
    if (err instanceof ToolError) return textResult(err.message, true);
    if (err instanceof ApprovalPending) {
      return textResult({
        approvalRequired: true,
        approvalId: err.approvalId,
        expiresAt: err.expiresAt,
        message: AI_KEY_APPROVAL_MESSAGE,
        next: 'Tell the human the message above with the approval id, then follow it with get_approval. The action runs once it is approved.',
      });
    }
    const status = (err as { status?: number }).status;
    if (status && status < 500) return textResult((err as Error).message, true);
    logger.error({ err, tool: name, keyId: env.key.keyId }, 'MCP tool failed');
    return textResult('The tool failed on the server (details in the Oblihub logs).', true);
  }
}

async function handleRpc(env: ToolEnv, msg: JsonRpcMessage): Promise<unknown | null> {
  const isNotification = msg.id === undefined;
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return isNotification ? null : rpcError(msg?.id, -32600, 'Invalid request');
  switch (msg.method) {
    case 'initialize': {
      const asked = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
      return {
        jsonrpc: '2.0', id: msg.id,
        result: {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'oblihub', title: 'Oblihub', version: '1' },
          instructions: await instructions(env.key),
        },
      };
    }
    case 'ping':
      return isNotification ? null : { jsonrpc: '2.0', id: msg.id, result: {} };
    case 'tools/list':
      return {
        jsonrpc: '2.0', id: msg.id,
        result: {
          tools: toolsFor(env.key).map((t) => ({
            name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema,
            annotations: { title: t.title, readOnlyHint: t.readOnly, destructiveHint: !!t.destructive, openWorldHint: false },
          })),
        },
      };
    case 'tools/call': {
      const name = msg.params?.name;
      if (typeof name !== 'string') return rpcError(msg.id, -32602, 'tools/call needs a tool name');
      const args = (msg.params?.arguments && typeof msg.params.arguments === 'object' && !Array.isArray(msg.params.arguments) ? msg.params.arguments : {}) as Record<string, unknown>;
      return { jsonrpc: '2.0', id: msg.id, result: await callTool(env, name, args) };
    }
    default:
      if (msg.method.startsWith('notifications/')) return null;
      return isNotification ? null : rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k]);
    }
  }));
  return out;
}

/** POST /mcp (after aiKeyAuth: the key context is installed). */
export async function mcpHandler(req: Request, res: Response): Promise<void> {
  const key = req.aiKey!;
  const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? '').trim())?.[1] ?? '';
  const env: ToolEnv = { req, key, bearer };
  const body = req.body as unknown;
  if (Array.isArray(body)) {
    if (body.length === 0 || body.length > MAX_BATCH) {
      res.status(400).json(rpcError(null, -32600, `A batch holds 1 to ${MAX_BATCH} messages`));
      return;
    }
    const replies = (await mapLimit(body as JsonRpcMessage[], 4, (m) => handleRpc(env, m))).filter((r) => r !== null);
    if (replies.length === 0) { res.status(202).end(); return; }
    res.json(replies);
    return;
  }
  if (!body || typeof body !== 'object') {
    res.status(400).json(rpcError(null, -32700, 'Parse error'));
    return;
  }
  const reply = await handleRpc(env, body as JsonRpcMessage);
  if (reply === null) { res.status(202).end(); return; }
  res.json(reply);
}

