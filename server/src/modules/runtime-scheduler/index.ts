import type { Db } from "@paperclipai/db";
import { createPostgresRuntimeSchedulerAdapter } from "./adapters/postgres.js";
import { createPump } from "./application/use-cases.js";
import type {
  DependencyReadinessReader,
  RuntimeSchedulerDispatcher,
  RuntimeSchedulerLock,
  RuntimeSchedulerLogger,
  RuntimeSchedulerReader,
} from "./application/ports.js";
import type {
  RuntimeSchedulerConfig,
  RuntimeSchedulerMode,
} from "./domain/policy.js";

export {
  DEFAULT_MAX_RUNNING_AGENT_RUNS,
  DEFAULT_QUEUE_AGING_SECONDS,
  DEFAULT_RUNTIME_SCHEDULER_MODE,
  normalizeAgentMaxConcurrentRuns,
  resolveRuntimeSchedulerConfig,
  selectNextCandidate,
  simulateAdmissions,
  type AdmissionDecision,
  type AdmissionStopReason,
  type QueuedCandidate,
  type RunningCounts,
  type RuntimeSchedulerConfig,
  type RuntimeSchedulerMode,
} from "./domain/policy.js";
export type {
  AdmissionLogEntry,
  AdmissionOutcome,
  DependencyReadinessReader,
  RuntimeSchedulerDispatcher,
  RuntimeSchedulerLock,
  RuntimeSchedulerLockResult,
  RuntimeSchedulerLogger,
  RuntimeSchedulerReader,
  RuntimeSchedulerSnapshot,
} from "./application/ports.js";
export type {
  RuntimeSchedulerPump,
  RuntimeSchedulerPumpInput,
  RuntimeSchedulerPumpResult,
} from "./application/use-cases.js";
export { RUNTIME_SCHEDULER_ADVISORY_LOCK_KEY } from "./adapters/postgres.js";

export type RuntimeSchedulerHealth = {
  mode: RuntimeSchedulerMode;
  running: number;
  cap: number;
  queued: number;
};

export type RuntimeSchedulerDeps = {
  config: RuntimeSchedulerConfig;
  reader?: RuntimeSchedulerReader;
  lock?: RuntimeSchedulerLock;
  dependencyReader: DependencyReadinessReader;
  dispatcher: RuntimeSchedulerDispatcher;
  logger: RuntimeSchedulerLogger;
};

/**
 * Composes the runtime scheduler: the Postgres adapter (advisory lock + queue
 * reads) and the pump use case. `heartbeat.ts` is the only caller; it supplies
 * the dependency-readiness port (issues service) and the per-agent dispatcher
 * (the existing queued-run claim path).
 */
export function createRuntimeScheduler(db: Db, deps: RuntimeSchedulerDeps) {
  const adapter = createPostgresRuntimeSchedulerAdapter(db);
  const reader = deps.reader ?? adapter;
  const lock = deps.lock ?? adapter;
  const pump = createPump({
    config: deps.config,
    reader,
    lock,
    dependencyReader: deps.dependencyReader,
    dispatcher: deps.dispatcher,
    logger: deps.logger,
  });

  return {
    config: deps.config,
    pump,
    async getHealth(): Promise<RuntimeSchedulerHealth> {
      if (deps.config.mode === "off") {
        return {
          mode: deps.config.mode,
          running: 0,
          cap: deps.config.globalCap,
          queued: 0,
        };
      }
      const snapshot = await reader.readSnapshot({ limit: 0 });
      return {
        mode: deps.config.mode,
        running: snapshot.running.total,
        cap: deps.config.globalCap,
        queued: snapshot.queuedTotal,
      };
    },
  };
}

export type RuntimeScheduler = ReturnType<typeof createRuntimeScheduler>;
