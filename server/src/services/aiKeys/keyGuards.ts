import type { Request } from 'express';
import { aiKeyDomainCovers, normalizeAiKeyDomain } from '@oblihub/shared';
import { db } from '../../db';
import type { AiKeyContext } from './keyContext';
import type { KeyGuard, KeyMask } from './keyRoutes';
import { keyForbiddenReason, type GuardLevel } from './containerGuard';
import { composeProblems } from './composeGuard';

// ─── Perimeter / safety checks of key routes, BEFORE the route runs ──────────
//
// Run inside keyStore.run (the team / permission services already narrow to the key), so an
// approval is never filed for an action the key could not do anyway, and the route's own guards
// still run after. Each returns a refusal message, or null.

export class GuardRefusal extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const refuse = (status: number, message: string): never => { throw new GuardRefusal(status, message); };

async function teamAccess(userId: number, type: 'stack' | 'container', id: number): Promise<boolean> {
  const { teamService } = await import('../team.service');
  return teamService.userHasAccess(userId, type, id);
}

async function containerTarget(k: AiKeyContext, id: number, level: GuardLevel): Promise<void> {
  const row = await db('containers').where({ id }).first('id', 'docker_id', 'engine_id', 'stack_id') as
    { id: number; docker_id: string; engine_id: number | null; stack_id: number | null } | undefined;
  if (!row) refuse(404, 'Container not found');
  if (!k.fullAdmin && !(await teamAccess(k.userId, 'container', id))) refuse(404, 'Container not found');
  if (row!.engine_id == null) refuse(409, "This container's engine no longer exists");
  const { dockerService } = await import('../docker.service');
  const { engineFactsService } = await import('../engineFacts.service');
  let info;
  try { info = await dockerService.inspectContainer(row!.docker_id, row!.engine_id); } catch { refuse(409, 'The container cannot be inspected now'); }
  const why = await keyForbiddenReason(info!, await engineFactsService.daemonKey(row!.engine_id!), level);
  if (why) refuse(403, `An access key cannot act on ${why}`);
}

async function selfProject(project: string | null, engineId: number | null): Promise<boolean> {
  if (!project) return false;
  const { selfProjectService } = await import('../selfProject.service');
  const { engineFactsService } = await import('../engineFacts.service');
  const daemonKey = engineId == null ? 'local' : await engineFactsService.managedDaemonKey(engineId);
  return selfProjectService.isSelfProject(project, daemonKey);
}

async function stackTarget(k: AiKeyContext, id: number): Promise<void> {
  const row = await db('stacks').where({ id }).first('id', 'compose_project', 'engine_id') as
    { id: number; compose_project: string | null; engine_id: number | null } | undefined;
  if (!row) refuse(404, 'Stack not found');
  if (!k.fullAdmin && !(await teamAccess(k.userId, 'stack', id))) refuse(404, 'Stack not found');
  if (await selfProject(row!.compose_project, row!.engine_id)) refuse(403, "An access key cannot act on Oblihub's own stack");
}

async function managedTarget(k: AiKeyContext, id: number): Promise<{ composeContent: string; engineId: number | null; name: string }> {
  const { managedStackService, canAccessManagedStack } = await import('../managed-stack.service');
  const s = await managedStackService.getById(id);
  if (!s) refuse(404, 'Managed stack not found');
  if (!k.fullAdmin && !(await canAccessManagedStack(k.userId, { id, composeProject: s!.composeProject, engineId: s!.engineId ?? null }))) {
    refuse(404, 'Managed stack not found');
  }
  if (await selfProject(s!.composeProject, s!.engineId ?? null)) refuse(403, "An access key cannot act on Oblihub's own stack");
  return { composeContent: s!.composeContent, engineId: s!.engineId ?? null, name: s!.name };
}

function checkCompose(text: unknown, previous: string | null): void {
  if (text === undefined || text === null) return;
  if (typeof text !== 'string') refuse(400, 'composeContent must be a string');
  const problems = composeProblems(text as string, previous);
  if (problems.length) refuse(403, `This compose file cannot be written by an access key: ${problems.slice(0, 8).join('; ')}`);
}

async function engineAllowed(k: AiKeyContext, engineId: unknown): Promise<void> {
  if (engineId != null && !Number.isInteger(engineId)) refuse(400, 'engineId must be an integer or null');
  const { engineFactsService } = await import('../engineFacts.service');
  const target = (engineId as number | null) ?? await engineFactsService.resolveLocalEngineId();
  if (k.engineScope === 'all') return;
  if (target == null || !k.engineIds.includes(target)) refuse(403, `Engine ${target ?? '(local)'} is outside this access key's engines`);
}

export async function runGuard(guard: KeyGuard, req: Request, k: AiKeyContext, params: number[]): Promise<void> {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  switch (guard) {
    case 'container': return containerTarget(k, params[0], 'any');
    case 'container-console': return containerTarget(k, params[0], 'console');
    case 'stack': return stackTarget(k, params[0]);
    case 'stack-resources': {
      await stackTarget(k, params[0]);
      const row = await db('stacks').where({ id: params[0] }).first('compose_project', 'resource_limits') as
        { compose_project: string | null; resource_limits: unknown } | undefined;
      if (!row?.compose_project) refuse(403, 'An access key cannot set limits on the Standalone stack: they would apply to every container without a compose project');
      const raw = row!.resource_limits;
      const stored = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { mps?: unknown } | null;
      const { isDeepStrictEqual } = await import('node:util');
      if (!isDeepStrictEqual(body.mps ?? null, stored?.mps ?? null)) refuse(403, 'An access key cannot change the MPS settings');
      return;
    }
    case 'stack-param':
      if (!k.fullAdmin && !(await teamAccess(k.userId, 'stack', params[0]))) refuse(404, 'Stack not found');
      return;
    case 'managed-stack': { await managedTarget(k, params[0]); return; }
    case 'managed-update': {
      const cur = await managedTarget(k, params[0]);
      if (body.name !== undefined && body.name !== cur.name) refuse(403, 'An access key cannot rename a managed stack');
      if (body.engineId !== undefined && (body.engineId ?? null) !== cur.engineId) refuse(403, 'An access key cannot move a managed stack to another engine');
      checkCompose(body.composeContent, cur.composeContent);
      return;
    }
    case 'managed-create': {
      if (body.teamId !== undefined) refuse(400, 'An access key does not choose a team');
      await engineAllowed(k, body.engineId ?? null);
      checkCompose(body.composeContent, null);
      if (typeof body.composeContent !== 'string') refuse(400, 'composeContent is required');
      return;
    }
    case 'quick-setup': {
      const containerId = Number(body.containerId);
      const stackId = Number(body.stackId);
      if (!Number.isInteger(containerId) || !Number.isInteger(stackId)) refuse(400, 'stackId and containerId are required');
      if (body.forwardHost !== undefined && body.forwardHost !== null && body.forwardHost !== '') refuse(403, 'An access key cannot set forwardHost: the proxy host always targets the container');
      const row = await db('containers').where({ id: containerId }).first('stack_id') as { stack_id: number | null } | undefined;
      if (!row || row.stack_id !== stackId) refuse(400, 'The container is not part of this stack');
      await containerTarget(k, containerId, 'any');
      await stackTarget(k, stackId);
      const domains = Array.isArray(body.domainNames) ? body.domainNames : [];
      if (domains.length === 0 || domains.length > 20) refuse(400, 'domainNames: 1 to 20 names');
      for (const raw of domains) {
        const d = normalizeAiKeyDomain(raw);
        if (!d) refuse(400, `Invalid domain: ${String(raw).slice(0, 80)}`);
        if (k.domainScope !== 'all' && !aiKeyDomainCovers(k.domains, d!)) refuse(403, `${d} is not under the domains of this access key`);
        // jsonb containment (never the `?` operator: knex takes it for a binding).
        const taken = await db('proxy_hosts').whereRaw('domain_names::jsonb @> ?::jsonb', [JSON.stringify([d])]).first('id');
        if (taken) refuse(409, `${d} is already served by another proxy host`);
      }
      return;
    }
    case 'proxy-created':
      if (!k.createdProxyHostIds.includes(params[0])) refuse(403, 'An access key may only change the proxy hosts it created');
      return;
  }
}

// ── Answer masks ─────────────────────────────────────────────────────────────

const MASK = '********';

function maskEnvLines(text: string): string {
  return text.split('\n').map((line) => {
    const m = /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=)(.*)$/.exec(line);
    return m && m[2].trim() !== '' ? `${m[1]}${MASK}` : line;
  }).join('\n');
}

function maskManaged(s: unknown): unknown {
  if (!s || typeof s !== 'object') return s;
  const o = { ...(s as Record<string, unknown>) };
  if (typeof o.envContent === 'string') o.envContent = maskEnvLines(o.envContent);
  return o;
}

/** Remove secrets from an answer (the key cannot write them: it has no use for their values). */
export function applyMask(mask: KeyMask, k: AiKeyContext, data: unknown): unknown {
  if (k.scopes.includes('compose.write')) return data;
  if (mask === 'managed-env') return Array.isArray(data) ? data.map(maskManaged) : maskManaged(data);
  if (mask === 'container-env' && data && typeof data === 'object') {
    const o = { ...(data as Record<string, unknown>) };
    if (Array.isArray(o.env)) o.env = (o.env as unknown[]).map((e) => (typeof e === 'string' && e.includes('=') ? `${e.slice(0, e.indexOf('='))}=${MASK}` : e));
    return o;
  }
  return data;
}

export const MASK_TEXT = MASK;
export { maskEnvLines };
