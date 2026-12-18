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
 *     never counts (a client connecting and loading its tools is not work), the webhook always does;
 *   - gpu-only: GPU activity and the webhook, never traffic.
 *
 * With `perGpu`, GPU activity reaches an Opportunistic stack only when the working GPU is one its
 * containers were granted (setOpportunisticGpus): a Critical stack that can use two GPUs but works on
 * one no longer stops the stacks of the other. A stack without a GPU, with unknown GPUs or on another
 * engine keeps yielding to any activity. The webhook names no GPU: it reaches every stack.
 *
 * Read by PriorityWatchdogWorker's evaluator: for every Opportunistic stack, if any of its
 * `yieldsToStackIds` is busy within the idle window → yield it. Otherwise resume.
 *
 * Single-process only — a horizontally-scaled server would need this in Redis, but Oblihub is a
 * self-hosted singleton so in-memory is fine.
 */

export type ActivitySource = 'traffic' | 'gpu' | 'webhook';

export interface GpuRef { index: string; uuid: string | null }
/** `gpu` is the latest GPU activity; `byGpu` (key: uuid, else index) the latest per card. */
interface Stamps {
  traffic: number | null;
  gpu: number | null;
  webhook: number | null;
  byGpu: Map<string, { gpu: GpuRef; at: number }>;
}
export interface Gate { mode: 'traffic-and-gpu' | 'gpu-only'; armMs: number; perGpu: boolean }
/** GPUs granted to an Opportunistic stack on its engine: null = every GPU or unknown, empty = none. */
export interface OpportunisticGpus { engineId: number; gpus: Set<string> | null }

const stamps = new Map<number, Stamps>(); // criticalStackId → last activity per source (epoch ms)
const gates = new Map<number, Gate & { engineId: number }>();
const opportunisticGpus = new Map<number, OpportunisticGpus>();

export const DEFAULT_ARM_SECONDS = 600;

/** Whether a set of granted / visible GPUs (indexes and uuids, uuids also lower-cased; null = all) holds this GPU. */
export function seesGpu(visible: Set<string> | null, gpu: GpuRef): boolean {
  if (visible == null) return true;
  if (visible.has(gpu.index)) return true;
  return gpu.uuid != null && (visible.has(gpu.uuid) || visible.has(gpu.uuid.toLowerCase()));
}

/** `gpus`: for source 'gpu', the cards the stack is working on. */
export function markCriticalBusy(stackId: number, at: number = Date.now(), source: ActivitySource = 'webhook', gpus: GpuRef[] = []): void {
  let s = stamps.get(stackId);
  if (!s) { s = { traffic: null, gpu: null, webhook: null, byGpu: new Map() }; stamps.set(stackId, s); }
  const prev = s[source];
  if (prev == null || at > prev) s[source] = at;
  for (const g of gpus) {
    const key = g.uuid?.toLowerCase() ?? g.index;
    const last = s.byGpu.get(key);
    if (!last || at > last.at) s.byGpu.set(key, { gpu: { index: g.index, uuid: g.uuid }, at });
  }
}

export function clearCriticalBusy(stackId: number): void {
  stamps.delete(stackId);
}

/** Replaces every gate (one call per GpuUtilPoller refresh): stacks absent from `next` use the default. */
export function setCriticalGates(next: Map<number, Gate & { engineId: number }>): void {
  gates.clear();
  for (const [id, g] of next) gates.set(id, g);
}

/** Replaces the granted GPUs of every Opportunistic stack (same refresh as the gates). */
export function setOpportunisticGpus(next: Map<number, OpportunisticGpus>): void {
  opportunisticGpus.clear();
  for (const [id, g] of next) opportunisticGpus.set(id, g);
}

function latestOf(values: Array<number | null>): number | null {
  return values.reduce<number | null>((a, b) => (b != null && (a == null || b > a) ? b : a), null);
}

/** Latest activity of a Critical stack; with `forStackId`, as that Opportunistic stack must see it. */
function effective(stackId: number, forStackId?: number): number | null {
  const s = stamps.get(stackId);
  if (!s) return null;
  const gate = gates.get(stackId);
  if (!gate) return latestOf([s.traffic, s.gpu, s.webhook]);

  let gpuAt = s.gpu;
  const opp = gate.perGpu && forStackId != null ? opportunisticGpus.get(forStackId) : undefined;
  if (opp?.gpus != null && opp.gpus.size > 0 && opp.engineId === gate.engineId) {
    const granted = opp.gpus;
    gpuAt = latestOf([...s.byGpu.values()].filter((g) => seesGpu(granted, g.gpu)).map((g) => g.at));
  }
  if (gate.mode === 'traffic-and-gpu' && gpuAt != null
    && (s.traffic == null || Math.abs(gpuAt - s.traffic) > gate.armMs)) gpuAt = null;
  return latestOf([gpuAt, s.webhook]);
}

export function getBusyAt(stackId: number): number | null {
  return effective(stackId);
}

/** Latest activity across a set of Critical stacks, as the Opportunistic stack `forStackId` must see it. */
export function getLatestBusyAtAcross(stackIds: Iterable<number>, forStackId?: number): number | null {
  let latest: number | null = null;
  for (const id of stackIds) {
    const t = effective(id, forStackId);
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
  opportunisticGpus.clear();
}
