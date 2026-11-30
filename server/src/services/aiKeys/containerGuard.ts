import type Docker from 'dockerode';
import { oblihubInfraReason } from '../../utils/oblihubContainers';

// ─── Containers an access key must never touch, whatever its rights ──────────
//
// The Docker socket is root on the host. An agent with a console or a compose it writes could
// escape every perimeter through a container that already holds the host:
//   - Oblihub's own containers (its compose project, its own container, its plumbing: host agent,
//     one-shots, Azure sidecars, socket proxy): refused for EVERY key action;
//   - host-level containers (privileged, host PID / network / IPC / user namespaces, dangerous
//     capabilities, raw devices other than GPUs, unconfined security profiles, host-root mounts):
//     refused for the console (exec / shells). Updates and power actions on them stay allowed:
//     restarting such a container hands nothing new to the agent.
// The same host-level rules are applied to the compose files a key writes (lot 3, composeGuard).

export type GuardLevel = 'any' | 'console';

const DANGEROUS_CAPS = new Set(['ALL', 'SYS_ADMIN', 'SYS_PTRACE', 'SYS_MODULE', 'SYS_RAWIO', 'NET_ADMIN', 'DAC_READ_SEARCH', 'SYS_BOOT', 'MAC_ADMIN', 'BPF', 'PERFMON']);
const GPU_DEVICE_RE = /^\/dev\/(nvidia[\w-]*|dri(\/.*)?|kfd)$/;

/** Host paths whose mount gives the host away (exact path, or anything under it). */
const HOST_ROOT_PATHS = ['/', '/etc', '/root', '/boot', '/proc', '/sys', '/dev', '/var/lib/docker', '/var/run', '/run', '/var/run/docker.sock', '/run/docker.sock', '/var/lib/kubelet', '/usr', '/bin', '/sbin', '/lib', '/lib64'];

export function dangerousHostPath(source: string): boolean {
  const p = source.replace(/\/+$/, '') || '/';
  if (p === '/') return true;
  if (/docker\.sock$|containerd\.sock$|podman\.sock$/.test(p)) return true;
  return HOST_ROOT_PATHS.some((h) => h !== '/' && (p === h || p.startsWith(`${h}/`)));
}

export function dangerousCapability(cap: string): boolean {
  return DANGEROUS_CAPS.has(cap.toUpperCase().replace(/^CAP_/, ''));
}

/** Host-level settings of an inspected container (empty = none). Pure (exported for the tests). */
export function hostLevelReasons(info: Pick<Docker.ContainerInspectInfo, 'HostConfig' | 'Mounts'>): string[] {
  const out: string[] = [];
  const h = (info.HostConfig ?? {}) as Docker.HostConfig & { CgroupnsMode?: string };
  if (h.Privileged) out.push('privileged');
  for (const [field, label] of [['PidMode', 'pid'], ['NetworkMode', 'network'], ['IpcMode', 'ipc'], ['UsernsMode', 'userns'], ['UTSMode', 'uts'], ['CgroupnsMode', 'cgroupns']] as const) {
    if ((h as Record<string, unknown>)[field] === 'host') out.push(`${label}: host`);
  }
  for (const cap of h.CapAdd ?? []) if (dangerousCapability(cap)) out.push(`cap_add ${cap}`);
  for (const d of (h.Devices ?? []) as Array<{ PathOnHost?: string }>) {
    if (d.PathOnHost && !GPU_DEVICE_RE.test(d.PathOnHost)) out.push(`device ${d.PathOnHost}`);
  }
  for (const s of h.SecurityOpt ?? []) if (/unconfined/i.test(s)) out.push(`security_opt ${s}`);
  for (const m of info.Mounts ?? []) {
    if (m.Type === 'bind' && m.Source && dangerousHostPath(m.Source)) out.push(`mount ${m.Source}`);
  }
  return [...new Set(out)];
}

/**
 * Why an access key may not act on this container (null = allowed). `daemonKey` is the engine's
 * daemon key (engineFactsService.daemonKey): Oblihub's own project only exists on its own daemon.
 */
export async function keyForbiddenReason(info: Docker.ContainerInspectInfo, daemonKey: string, level: GuardLevel): Promise<string | null> {
  const { selfProjectService } = await import('../selfProject.service');
  const selfId = selfProjectService.getSelfContainerId();
  if (selfId && (info.Id === selfId || info.Id.startsWith(selfId))) return "Oblihub's own container";
  const project = info.Config?.Labels?.['com.docker.compose.project'] ?? null;
  if (await selfProjectService.isSelfProject(project, daemonKey)) return "a container of Oblihub's own stack";
  const infra = oblihubInfraReason(info);
  if (infra) return `Oblihub plumbing (${infra})`;
  if (level === 'console') {
    const reasons = hostLevelReasons(info);
    if (reasons.length) return `a host-level container (${reasons.join(', ')})`;
  }
  return null;
}
