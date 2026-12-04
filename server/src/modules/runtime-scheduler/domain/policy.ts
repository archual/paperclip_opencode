// Pure decision rules for the instance-wide runtime admission scheduler.
//
// The caller reads Postgres (running counts + the queued pool) and passes a
// plain snapshot in. These functions never touch a database, the clock, or the
// environment; they only branch on the facts they are given. Configuration is
// resolved from an explicit env map by `resolveRuntimeSchedulerConfig`.

export type RuntimeSchedulerMode = "off" | "shadow" | "enforce";

export type RuntimeSchedulerConfig = {
  mode: RuntimeSchedulerMode;
  /** Global number of concurrently running runs allowed. 0 = unlimited. */
  globalCap: number;
  /** Per-company running cap for fairness. 0 = unlimited (defaults to globalCap). */
  perCompanyCap: number;
  /** Queue wait above which an admission is logged as a starvation warning. */
  agingSeconds: number;
};

export const DEFAULT_RUNTIME_SCHEDULER_MODE: RuntimeSchedulerMode = "shadow";
export const DEFAULT_MAX_RUNNING_AGENT_RUNS = 2;
export const DEFAULT_QUEUE_AGING_SECONDS = 300;
/** Mirrors heartbeat's private clamp so a stored agent limit maps to the same value. */
export const MIN_AGENT_MAX_CONCURRENT_RUNS = 1;
export const MAX_AGENT_MAX_CONCURRENT_RUNS = 50;

function parseNonNegativeInteger(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed === "") return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.floor(parsed));
}

export function resolveRuntimeSchedulerConfig(
  env: Record<string, string | undefined>,
): RuntimeSchedulerConfig {
  const rawMode = (env.PAPERCLIP_RUNTIME_SCHEDULER_MODE ?? "")
    .trim()
    .toLowerCase();
  const mode: RuntimeSchedulerMode =
    rawMode === "off" || rawMode === "enforce" || rawMode === "shadow"
      ? rawMode
      : DEFAULT_RUNTIME_SCHEDULER_MODE;

  const globalCap = parseNonNegativeInteger(
    env.PAPERCLIP_MAX_RUNNING_AGENT_RUNS,
    DEFAULT_MAX_RUNNING_AGENT_RUNS,
  );
  const perCompanyCap =
    env.PAPERCLIP_MAX_RUNNING_RUNS_PER_COMPANY === undefined
      ? globalCap
      : parseNonNegativeInteger(
          env.PAPERCLIP_MAX_RUNNING_RUNS_PER_COMPANY,
          globalCap,
        );
  const agingSeconds = parseNonNegativeInteger(
    env.PAPERCLIP_RUNTIME_QUEUE_AGING_SEC,
    DEFAULT_QUEUE_AGING_SECONDS,
  );

  return { mode, globalCap, perCompanyCap, agingSeconds };
}

/**
 * Normalizes an agent's stored `heartbeat.maxConcurrentRuns` the same way the
 * heartbeat service does. The scheduler must never admit against a different
 * per-agent limit than the claim path enforces.
 */
export function normalizeAgentMaxConcurrentRuns(
  value: unknown,
  fallback: number,
): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    return Math.max(
      MIN_AGENT_MAX_CONCURRENT_RUNS,
      Math.min(MAX_AGENT_MAX_CONCURRENT_RUNS, Math.floor(fallback)),
    );
  }
  return Math.max(
    MIN_AGENT_MAX_CONCURRENT_RUNS,
    Math.min(MAX_AGENT_MAX_CONCURRENT_RUNS, Math.floor(parsed)),
  );
}

export type RunningCounts = {
  total: number;
  byAgentId: Readonly<Record<string, number>>;
  byCompanyId: Readonly<Record<string, number>>;
};

export type QueuedCandidate = {
  runId: string;
  agentId: string;
  companyId: string;
  createdAt: Date;
  /** 0 = unlimited (defensive; the claim path clamps to >= 1). */
  agentMaxConcurrentRuns: number;
  issueId: string | null;
  /** Filled by the caller from the dependency-readiness port. */
  dependencyReady: boolean;
};

export type AdmissionStopReason = "no_slot" | "no_candidate";

export type AdmissionDecision =
  | { kind: "admit"; candidate: QueuedCandidate }
  | { kind: "stop"; reason: AdmissionStopReason };

export function countAgentRuns(
  running: RunningCounts,
  agentId: string,
): number {
  return running.byAgentId[agentId] ?? 0;
}

export function countCompanyRuns(
  running: RunningCounts,
  companyId: string,
): number {
  return running.byCompanyId[companyId] ?? 0;
}

function byFifo(left: QueuedCandidate, right: QueuedCandidate): number {
  const delta = left.createdAt.getTime() - right.createdAt.getTime();
  if (delta !== 0) return delta;
  return left.runId.localeCompare(right.runId);
}

/**
 * Chooses the oldest queued candidate that can be admitted right now.
 *
 * Order of checks is deliberate:
 *   1. global cap (DB is the source of truth; a full instance stops here);
 *   2. FIFO across every company (oldest first);
 *   3. per-agent nested limit (an agent at its own cap is skipped, not blocked);
 *   4. dependency readiness (a blocked head does not hide a ready tail);
 *   5. per-company fairness (one company cannot take every global slot).
 */
export function selectNextCandidate(input: {
  config: RuntimeSchedulerConfig;
  running: RunningCounts;
  candidates: readonly QueuedCandidate[];
  /** Agents whose dispatch already reported busy in this pump pass. */
  skipAgentIds?: ReadonlySet<string>;
}): AdmissionDecision {
  const { config, running, candidates } = input;
  const skipAgentIds = input.skipAgentIds ?? new Set<string>();

  if (config.globalCap > 0 && running.total >= config.globalCap) {
    return { kind: "stop", reason: "no_slot" };
  }

  const ordered = [...candidates].sort(byFifo);
  for (const candidate of ordered) {
    if (skipAgentIds.has(candidate.agentId)) continue;
    if (
      candidate.agentMaxConcurrentRuns > 0 &&
      countAgentRuns(running, candidate.agentId) >=
        candidate.agentMaxConcurrentRuns
    ) {
      continue;
    }
    if (!candidate.dependencyReady) continue;
    if (
      config.perCompanyCap > 0 &&
      countCompanyRuns(running, candidate.companyId) >= config.perCompanyCap
    ) {
      continue;
    }
    return { kind: "admit", candidate };
  }
  return { kind: "stop", reason: "no_candidate" };
}

function cloneRunning(running: RunningCounts): {
  total: number;
  byAgentId: Record<string, number>;
  byCompanyId: Record<string, number>;
} {
  return {
    total: running.total,
    byAgentId: { ...running.byAgentId },
    byCompanyId: { ...running.byCompanyId },
  };
}

export function recordAdmittedRun(
  running: {
    total: number;
    byAgentId: Record<string, number>;
    byCompanyId: Record<string, number>;
  },
  candidate: Pick<QueuedCandidate, "agentId" | "companyId">,
): void {
  running.total += 1;
  running.byAgentId[candidate.agentId] =
    (running.byAgentId[candidate.agentId] ?? 0) + 1;
  running.byCompanyId[candidate.companyId] =
    (running.byCompanyId[candidate.companyId] ?? 0) + 1;
}

/**
 * Read-only projection of what an `enforce` pump would admit. Used by the
 * `shadow` mode so operators can compare would-admit against the real queue
 * without changing behavior.
 */
export function simulateAdmissions(input: {
  config: RuntimeSchedulerConfig;
  running: RunningCounts;
  candidates: readonly QueuedCandidate[];
  maxAdmissions: number;
}): QueuedCandidate[] {
  const { config, candidates, maxAdmissions } = input;
  const running = cloneRunning(input.running);
  const admitted: QueuedCandidate[] = [];
  const remaining = [...candidates];
  const skipAgentIds = new Set<string>();

  while (admitted.length < maxAdmissions) {
    const decision = selectNextCandidate({
      config,
      running,
      candidates: remaining,
      skipAgentIds,
    });
    if (decision.kind === "stop") break;
    admitted.push(decision.candidate);
    recordAdmittedRun(running, decision.candidate);
    const index = remaining.indexOf(decision.candidate);
    if (index >= 0) remaining.splice(index, 1);
  }

  return admitted;
}

export function queueWaitMs(candidate: QueuedCandidate, now: Date): number {
  return Math.max(0, now.getTime() - candidate.createdAt.getTime());
}
