import {
  countAgentRuns,
  queueWaitMs,
  selectNextCandidate,
  simulateAdmissions,
  type QueuedCandidate,
  type RuntimeSchedulerConfig,
} from "../domain/policy.js";
import type {
  AdmissionLogEntry,
  DependencyReadinessReader,
  RuntimeSchedulerDispatcher,
  RuntimeSchedulerLock,
  RuntimeSchedulerLogger,
  RuntimeSchedulerReader,
} from "./ports.js";

const MAX_CANDIDATES_PER_SNAPSHOT = 200;
const MAX_ADMISSIONS_PER_PUMP = 50;
const MAX_PUMP_ITERATIONS = 200;

export type RuntimeSchedulerPumpInput = {
  reason?: string;
  now?: Date;
  /** Ignore queued rows created before this instant (worktree cutoff). */
  createdAfter?: Date | null;
};

export type RuntimeSchedulerPumpResult = {
  mode: RuntimeSchedulerConfig["mode"];
  /** True only when the enforce path ran while holding the instance lock. */
  executed: boolean;
  admitted: number;
  admittedRunIds: string[];
  wouldAdmit: string[];
  running: number;
  queuedTotal: number;
};

export type RuntimeSchedulerPump = (
  input?: RuntimeSchedulerPumpInput,
) => Promise<RuntimeSchedulerPumpResult>;

function emptyResult(
  config: RuntimeSchedulerConfig,
  overrides: Partial<RuntimeSchedulerPumpResult> = {},
): RuntimeSchedulerPumpResult {
  return {
    mode: config.mode,
    executed: false,
    admitted: 0,
    admittedRunIds: [],
    wouldAdmit: [],
    running: 0,
    queuedTotal: 0,
    ...overrides,
  };
}

export function createPump(deps: {
  config: RuntimeSchedulerConfig;
  reader: RuntimeSchedulerReader;
  lock: RuntimeSchedulerLock;
  dependencyReader: DependencyReadinessReader;
  dispatcher: RuntimeSchedulerDispatcher;
  logger: RuntimeSchedulerLogger;
}): RuntimeSchedulerPump {
  const { config, logger } = deps;

  async function annotateDependencies(
    candidates: readonly QueuedCandidate[],
  ): Promise<QueuedCandidate[]> {
    const issueIdsByCompany = new Map<string, string[]>();
    for (const candidate of candidates) {
      if (!candidate.issueId) continue;
      const bucket = issueIdsByCompany.get(candidate.companyId);
      if (bucket) bucket.push(candidate.issueId);
      else issueIdsByCompany.set(candidate.companyId, [candidate.issueId]);
    }
    if (issueIdsByCompany.size === 0) return [...candidates];

    const readiness = new Map<string, boolean>();
    for (const [companyId, issueIds] of issueIdsByCompany) {
      const unique = [...new Set(issueIds)];
      const companyReadiness =
        await deps.dependencyReader.readDependencyReadiness({
          companyId,
          issueIds: unique,
        });
      for (const issueId of unique) {
        readiness.set(
          `${companyId}\u0000${issueId}`,
          companyReadiness.get(issueId) ?? true,
        );
      }
    }

    return candidates.map((candidate) =>
      candidate.issueId
        ? {
            ...candidate,
            dependencyReady:
              readiness.get(
                `${candidate.companyId}\u0000${candidate.issueId}`,
              ) ?? true,
          }
        : candidate,
    );
  }

  function log(entry: AdmissionLogEntry, aging: boolean): void {
    if (
      aging &&
      entry.queueWaitMs !== null &&
      config.agingSeconds > 0 &&
      entry.queueWaitMs > config.agingSeconds * 1000
    ) {
      logger.warning({
        ...entry,
        reason: `${entry.reason} (queue wait exceeds ${config.agingSeconds}s)`,
      });
      return;
    }
    logger.admission(entry);
  }

  return async function pump(
    input: RuntimeSchedulerPumpInput = {},
  ): Promise<RuntimeSchedulerPumpResult> {
    if (config.mode === "off") {
      logger.admission({
        outcome: "disabled",
        reason: "runtime scheduler is off",
        mode: config.mode,
        running: 0,
        cap: config.globalCap,
        queuedTotal: 0,
        agentId: null,
        companyId: null,
        runId: null,
        queueWaitMs: null,
        claimed: 0,
        trigger: input.reason ?? null,
      });
      return emptyResult(config);
    }

    const now = input.now ?? new Date();
    const trigger = input.reason ?? null;

    if (config.mode === "shadow") {
      const snapshot = await deps.reader.readSnapshot({
        limit: MAX_CANDIDATES_PER_SNAPSHOT,
        createdAfter: input.createdAfter ?? null,
      });
      const candidates = await annotateDependencies(snapshot.candidates);
      const wouldAdmit = simulateAdmissions({
        config,
        running: snapshot.running,
        candidates,
        maxAdmissions: MAX_ADMISSIONS_PER_PUMP,
      });
      for (const candidate of wouldAdmit) {
        log(
          {
            outcome: "would_admit",
            reason: "shadow mode: admission not applied",
            mode: config.mode,
            running: snapshot.running.total,
            cap: config.globalCap,
            queuedTotal: snapshot.queuedTotal,
            agentId: candidate.agentId,
            companyId: candidate.companyId,
            runId: candidate.runId,
            queueWaitMs: queueWaitMs(candidate, now),
            claimed: 0,
            trigger,
          },
          false,
        );
      }
      if (
        wouldAdmit.length === 0 &&
        (snapshot.queuedTotal > 0 || snapshot.running.total > config.globalCap)
      ) {
        const reason =
          config.globalCap > 0 &&
          snapshot.running.total >= config.globalCap
            ? "no global slot available"
            : "no admissible queued candidate";
        log(
          {
            outcome: "no_slot",
            reason: `shadow mode: ${reason}`,
            mode: config.mode,
            running: snapshot.running.total,
            cap: config.globalCap,
            queuedTotal: snapshot.queuedTotal,
            agentId: null,
            companyId: null,
            runId: null,
            queueWaitMs: null,
            claimed: 0,
            trigger,
          },
          false,
        );
      }
      return emptyResult(config, {
        wouldAdmit: wouldAdmit.map((candidate) => candidate.runId),
        running: snapshot.running.total,
        queuedTotal: snapshot.queuedTotal,
      });
    }

    // enforce
    const lockResult = await deps.lock.runExclusive(async () => {
      const admittedRunIds: string[] = [];
      const admittedRunIdSet = new Set<string>();
      const attemptedAgents = new Set<string>();
      let running = 0;
      let queuedTotal = 0;

      for (let iteration = 0; iteration < MAX_PUMP_ITERATIONS; iteration += 1) {
        const snapshot = await deps.reader.readSnapshot({
          limit: MAX_CANDIDATES_PER_SNAPSHOT,
          createdAfter: input.createdAfter ?? null,
        });
        running = snapshot.running.total;
        queuedTotal = snapshot.queuedTotal;
        const candidates = await annotateDependencies(
          snapshot.candidates.filter(
            (candidate) => !admittedRunIdSet.has(candidate.runId),
          ),
        );
        const decision = selectNextCandidate({
          config,
          running: snapshot.running,
          candidates,
          skipAgentIds: attemptedAgents,
        });

        if (decision.kind === "stop") {
          if (
            snapshot.queuedTotal > 0 ||
            snapshot.running.total > config.globalCap
          ) {
            log(
              {
                outcome:
                  decision.reason === "no_slot" ? "no_slot" : "no_candidate",
                reason:
                  decision.reason === "no_slot"
                    ? "global running cap reached"
                    : "no queued candidate can be admitted",
                mode: config.mode,
                running: snapshot.running.total,
                cap: config.globalCap,
                queuedTotal: snapshot.queuedTotal,
                agentId: null,
                companyId: null,
                runId: null,
                queueWaitMs: null,
                claimed: 0,
                trigger,
              },
              false,
            );
          }
          break;
        }

        const candidate = decision.candidate;
        const globalRemaining =
          config.globalCap > 0
            ? config.globalCap - snapshot.running.total
            : MAX_ADMISSIONS_PER_PUMP;
        const agentRemaining =
          candidate.agentMaxConcurrentRuns > 0
            ? candidate.agentMaxConcurrentRuns -
              countAgentRuns(snapshot.running, candidate.agentId)
            : MAX_ADMISSIONS_PER_PUMP;
        const maxClaims = Math.max(
          0,
          Math.min(
            globalRemaining,
            agentRemaining,
            MAX_ADMISSIONS_PER_PUMP,
          ),
        );
        if (maxClaims <= 0) break;

        const claimedRunIds = await deps.dispatcher.startNextForAgent({
          agentId: candidate.agentId,
          maxClaims,
        });

        if (claimedRunIds.length === 0) {
          attemptedAgents.add(candidate.agentId);
          log(
            {
              outcome: "busy",
              reason: "dispatch reported no claim for the selected agent",
              mode: config.mode,
              running: snapshot.running.total,
              cap: config.globalCap,
              queuedTotal: snapshot.queuedTotal,
              agentId: candidate.agentId,
              companyId: candidate.companyId,
              runId: candidate.runId,
              queueWaitMs: queueWaitMs(candidate, now),
              claimed: 0,
              trigger,
            },
            true,
          );
          continue;
        }

        admittedRunIds.push(...claimedRunIds);
        for (const runId of claimedRunIds) admittedRunIdSet.add(runId);
        for (const runId of claimedRunIds) {
          log(
            {
              outcome: "admitted",
              reason: "admitted to the running pool",
              mode: config.mode,
              running: snapshot.running.total,
              cap: config.globalCap,
              queuedTotal: snapshot.queuedTotal,
              agentId: candidate.agentId,
              companyId: candidate.companyId,
              runId,
              queueWaitMs: queueWaitMs(candidate, now),
              claimed: claimedRunIds.length,
              trigger,
            },
            true,
          );
        }

        if (
          config.globalCap > 0 &&
          snapshot.running.total + claimedRunIds.length >= config.globalCap
        ) {
          break;
        }
      }

      return { admittedRunIds, running, queuedTotal };
    });

    if (!lockResult.acquired) {
      log(
        {
          outcome: "no_slot",
          reason: "another pump holds the global admission lock",
          mode: config.mode,
          running: 0,
          cap: config.globalCap,
          queuedTotal: 0,
          agentId: null,
          companyId: null,
          runId: null,
          queueWaitMs: null,
          claimed: 0,
          trigger,
        },
        false,
      );
      return emptyResult(config);
    }

    return emptyResult(config, {
      executed: true,
      admitted: lockResult.value.admittedRunIds.length,
      admittedRunIds: lockResult.value.admittedRunIds,
      running: lockResult.value.running,
      queuedTotal: lockResult.value.queuedTotal,
    });
  };
}
