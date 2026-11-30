/**
 * criticalActivity.state — in-memory map of Critical-stack "busy" timestamps, per source.
 *
 * Written from three input sources:
 *   1. Nginx traffic tailer (PriorityWatchdogWorker) — resolves proxy_host_id → stack_id,
 *      stamps 'traffic' when a hit lands on a Critical stack.
 *   2. GPU utilisation poller (GpuUtilPoller) — stamps 'gpu' when a GPU the Critical stack uses is
 *      busy (attributed to the stack's own processes when the host agent reports them).
 *   3. Webhook (POST /api/stacks/:id/notify-busy) — 'webhook', explicit and always trusted.
 *
 * How they combine is the Critical stack's gate (set from its resource limits by GpuUtilPoller):
 *   - default: any source counts (latest of the three);
 *   - nginx-and-gpu: GPU activity counts only within `armMs` of proxied traffic; traffic alone
 *     never counts (a client connecting and loading its tools is not work), the webhook always does.
 *
 * Read by PriorityWatchdogWorker's evaluator: for every Opportunistic stack, if any of its
 * `yieldsToStackIds` is busy within the idle window → yield it. Otherwise resume.
 *
 * Single-process only — a horizontally-scaled server would need this in Redis, but Oblihub is a
 * self-hosted singleton so in-memory is fine.
 */

export type ActivitySource = 'traffic' | 'gpu' | 'webhook';

interface Stamps { traffic: number | null; gpu: number | null; webhook: number | null }
interface Gate { requireTrafficAndGpu: boolean; armMs: number }

const stamps = new Map<number, Stamps>(); // criticalStackId → last activity per source (epoch ms)
const gates = new Map<number, Gate>();

export const DEFAULT_ARM_SECONDS = 600;

export function markCriticalBusy(stackId: number, at: number = Date.now(), source: ActivitySource = 'webhook'): void {
  let s = stamps.get(stackId);
  if (!s) { s = { traffic: null, gpu: null, webhook: null }; stamps.set(stackId, s); }
  const prev = s[source];
  if (prev == null || at > prev) s[source] = at;
}

export function clearCriticalBusy(stackId: number): void {
  stamps.delete(stackId);
}

/** Replaces every gate (one call per GpuUtilPoller refresh): stacks absent from `next` use the default. */
export function setCriticalGates(next: Map<number, Gate>): void {
  gates.clear();
  for (const [id, g] of next) gates.set(id, g);
}

function effective(stackId: number): number | null {
  const s = stamps.get(stackId);
  if (!s) return null;
  const gate = gates.get(stackId);
  if (!gate?.requireTrafficAndGpu) {
    return [s.traffic, s.gpu, s.webhook].reduce<number | null>((a, b) => (b != null && (a == null || b > a) ? b : a), null);
  }
  const gpu = s.gpu != null && s.traffic != null && Math.abs(s.gpu - s.traffic) <= gate.armMs ? s.gpu : null;
  if (gpu == null) return s.webhook;
  return s.webhook != null && s.webhook > gpu ? s.webhook : gpu;
}

export function getBusyAt(stackId: number): number | null {
  return effective(stackId);
}

/** Latest activity across a set of stack IDs — used by the watchdog to score Opportunistic yields. */
export function getLatestBusyAtAcross(stackIds: Iterable<number>): number | null {
  let latest: number | null = null;
  for (const id of stackIds) {
    const t = effective(id);
    if (t != null && (latest == null || t > latest)) latest = t;
  }
  return latest;
}

/** Snapshot for the dashboard / GET /activity endpoint (effective timestamps). */
export function snapshotActivity(): Record<number, number> {
  const out: Record<number, number> = {};
  for (const id of stamps.keys()) {
    const t = effective(id);
    if (t != null) out[id] = t;
  }
  return out;
}

/** Test-only clear — not exported through the barrel. */
export function __resetForTests(): void {
  stamps.clear();
  gates.clear();
}
