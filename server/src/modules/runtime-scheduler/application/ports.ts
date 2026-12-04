import type {
  QueuedCandidate,
  RunningCounts,
  RuntimeSchedulerMode,
} from "../domain/policy.js";

export type RuntimeSchedulerSnapshot = {
  running: RunningCounts;
  /** Total queued rows, independent of the candidate page size. */
  queuedTotal: number;
  /** Oldest-first page of queued candidate rows. */
  candidates: QueuedCandidate[];
};

/** Read side of the scheduler. Backed by Postgres in production. */
export interface RuntimeSchedulerReader {
  readSnapshot(input: {
    limit: number;
    /** Ignore queued rows created before this instant (worktree cutoff). */
    createdAfter?: Date | null;
  }): Promise<RuntimeSchedulerSnapshot>;
}

export type RuntimeSchedulerLockResult<T> =
  | { acquired: true; value: T }
  | { acquired: false };

/**
 * Instance-wide mutual exclusion. Concurrent pumps must serialize the
 * count-then-admit window or two instances can both admit against the same
 * free slot. Must be DB-backed, never an in-memory counter.
 */
export interface RuntimeSchedulerLock {
  runExclusive<T>(
    fn: () => Promise<T>,
  ): Promise<RuntimeSchedulerLockResult<T>>;
}

/**
 * Resolves dependency readiness for queued issue runs. Kept as a port because
 * the readiness rules live in the issues service, not in this module.
 */
export interface DependencyReadinessReader {
  readDependencyReadiness(input: {
    companyId: string;
    issueIds: string[];
  }): Promise<Map<string, boolean>>;
}

/**
 * Starts queued runs for one agent. The heartbeat service supplies the real
 * implementation (`startNextQueuedRunForAgent` inner path); tests supply a
 * fake. `maxClaims` is the hard upper bound for this call and includes both the
 * remaining global slots and the agent's remaining nested slots.
 */
export interface RuntimeSchedulerDispatcher {
  startNextForAgent(input: {
    agentId: string;
    maxClaims: number;
  }): Promise<string[]>;
}

export type AdmissionOutcome =
  | "admitted"
  | "would_admit"
  | "no_slot"
  | "no_candidate"
  | "busy"
  | "disabled";

export type AdmissionLogEntry = {
  outcome: AdmissionOutcome;
  reason: string;
  mode: RuntimeSchedulerMode;
  running: number;
  cap: number;
  queuedTotal: number;
  agentId: string | null;
  companyId: string | null;
  runId: string | null;
  queueWaitMs: number | null;
  claimed: number;
  trigger: string | null;
};

export interface RuntimeSchedulerLogger {
  admission(entry: AdmissionLogEntry): void;
  warning(entry: AdmissionLogEntry): void;
}
