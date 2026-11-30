import type { Container } from '@oblihub/shared';

/**
 * A container's dot: its Docker state (running, paused, stopped…), not its update status.
 * WHY: the dot used `status`, the image-check result, so a running container never checked showed
 * grey ("unknown") while its console answered. An update in progress still wins (it recreates it).
 * Containers discovered before runtimeState existed fall back to the update status until the next
 * discovery pass fills it.
 */
export function containerDotClass(c: Pick<Container, 'status' | 'runtimeState'>): string {
  if (c.status === 'updating') return 'bg-accent animate-pulse';
  switch (c.runtimeState) {
    case 'running': return c.status === 'error' ? 'bg-status-down' : 'bg-status-up';
    case 'paused': return 'bg-status-pending';
    case 'restarting':
    case 'created':
    case 'removing': return 'bg-accent animate-pulse';
    case 'exited':
    case 'dead': return 'bg-status-down/50';
    default: break;
  }
  return c.status === 'up_to_date' ? 'bg-status-up'
    : c.status === 'update_available' ? 'bg-status-pending'
    : c.status === 'stopped' ? 'bg-status-down/50'
    : c.status === 'error' ? 'bg-status-down'
    : 'bg-text-muted';
}

const RUNTIME_LABEL: Record<string, string> = {
  running: 'running', paused: 'paused', restarting: 'restarting', created: 'created',
  exited: 'stopped', removing: 'removing', dead: 'dead',
};

const UPDATE_LABEL: Record<string, string> = {
  up_to_date: 'up to date', update_available: 'update available', updating: 'updating', error: 'check failed',
  unknown: 'not checked yet', checking: 'checking', excluded: 'excluded from updates', stopped: 'not checked (stopped)',
};

/** Tooltip: "<name>: running · update available". */
export function containerDotTitle(c: Pick<Container, 'containerName' | 'status' | 'runtimeState'>): string {
  const state = c.runtimeState ? RUNTIME_LABEL[c.runtimeState] ?? c.runtimeState : null;
  const update = UPDATE_LABEL[c.status] ?? c.status;
  return state ? `${c.containerName}: ${state} · ${update}` : `${c.containerName}: ${update}`;
}
