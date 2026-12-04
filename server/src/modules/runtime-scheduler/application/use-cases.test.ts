import { describe, expect, it, vi } from "vitest";
import { createPump } from "./use-cases.js";
import type {
  AdmissionLogEntry,
  DependencyReadinessReader,
  RuntimeSchedulerDispatcher,
  RuntimeSchedulerLock,
  RuntimeSchedulerLogger,
  RuntimeSchedulerReader,
  RuntimeSchedulerSnapshot,
} from "./ports.js";
import type {
  QueuedCandidate,
  RunningCounts,
  RuntimeSchedulerConfig,
} from "../domain/policy.js";

const enforceConfig: RuntimeSchedulerConfig = {
  mode: "enforce",
  globalCap: 2,
  perCompanyCap: 2,
  agingSeconds: 300,
};

function candidate(
  index: number,
  overrides: Partial<QueuedCandidate> = {},
): QueuedCandidate {
  return {
    runId: `run-${index}`,
    agentId: `agent-${index}`,
    companyId: "company-a",
    createdAt: new Date(2026, 0, 1, 0, 0, index),
    agentMaxConcurrentRuns: 1,
    issueId: null,
    dependencyReady: true,
    ...overrides,
  };
}

function emptySnapshot(overrides: Partial<RuntimeSchedulerSnapshot> = {}): RuntimeSchedulerSnapshot {
  return {
    running: { total: 0, byAgentId: {}, byCompanyId: {} },
    queuedTotal: 0,
    candidates: [],
    ...overrides,
  };
}

function recordingLogger() {
  const admissions: AdmissionLogEntry[] = [];
  const warnings: AdmissionLogEntry[] = [];
  const logger: RuntimeSchedulerLogger = {
    admission: (entry) => admissions.push(entry),
    warning: (entry) => warnings.push(entry),
  };
  return { logger, admissions, warnings };
}

const alwaysLock: RuntimeSchedulerLock = {
  async runExclusive(fn) {
    return { acquired: true, value: await fn() };
  },
};

const neverCallDependencies: DependencyReadinessReader = {
  readDependencyReadiness: async () => {
    throw new Error("dependency reader should not be called");
  },
};

describe("runtime scheduler pump", () => {
  it("off mode does not read or dispatch", async () => {
    const readSnapshot = vi.fn();
    const startNextForAgent = vi.fn();
    const { logger, admissions } = recordingLogger();
    const pump = createPump({
      config: { ...enforceConfig, mode: "off" },
      reader: { readSnapshot } as unknown as RuntimeSchedulerReader,
      lock: alwaysLock,
      dependencyReader: neverCallDependencies,
      dispatcher: { startNextForAgent } as unknown as RuntimeSchedulerDispatcher,
      logger,
    });

    const result = await pump({ reason: "test" });

    expect(readSnapshot).not.toHaveBeenCalled();
    expect(startNextForAgent).not.toHaveBeenCalled();
    expect(result.admitted).toBe(0);
    expect(admissions.at(-1)?.outcome).toBe("disabled");
  });

  it("shadow mode logs would-admit without dispatching", async () => {
    const startNextForAgent = vi.fn();
    const { logger, admissions } = recordingLogger();
    const pump = createPump({
      config: { ...enforceConfig, mode: "shadow" },
      reader: {
        readSnapshot: async () =>
          emptySnapshot({
            queuedTotal: 3,
            candidates: [candidate(1), candidate(2), candidate(3)],
          }),
      },
      lock: alwaysLock,
      dependencyReader: neverCallDependencies,
      dispatcher: { startNextForAgent } as unknown as RuntimeSchedulerDispatcher,
      logger,
    });

    const result = await pump({ reason: "test" });

    expect(startNextForAgent).not.toHaveBeenCalled();
    expect(result.wouldAdmit).toEqual(["run-1", "run-2"]);
    expect(result.admitted).toBe(0);
    expect(admissions.filter((entry) => entry.outcome === "would_admit")).toHaveLength(2);
  });

  it("enforce mode admits up to the global cap and stops", async () => {
    const state: { running: RunningCounts; candidates: QueuedCandidate[] } = {
      running: { total: 0, byAgentId: {}, byCompanyId: {} },
      candidates: [candidate(1), candidate(2), candidate(3)],
    };
    const startNextForAgent = vi.fn(async ({ agentId, maxClaims }: { agentId: string; maxClaims: number }) => {
      const claimed: string[] = [];
      for (let index = 0; index < maxClaims; index += 1) {
        const next = state.candidates.find((entry) => entry.agentId === agentId);
        if (!next) break;
        state.candidates = state.candidates.filter((entry) => entry.runId !== next.runId);
        state.running = {
          total: state.running.total + 1,
          byAgentId: {
            ...state.running.byAgentId,
            [agentId]: (state.running.byAgentId[agentId] ?? 0) + 1,
          },
          byCompanyId: {
            ...state.running.byCompanyId,
            [next.companyId]: (state.running.byCompanyId[next.companyId] ?? 0) + 1,
          },
        };
        claimed.push(next.runId);
      }
      return claimed;
    });
    const { logger } = recordingLogger();
    const pump = createPump({
      config: enforceConfig,
      reader: {
        readSnapshot: async () =>
          emptySnapshot({
            running: state.running,
            queuedTotal: state.candidates.length,
            candidates: state.candidates,
          }),
      },
      lock: alwaysLock,
      dependencyReader: neverCallDependencies,
      dispatcher: { startNextForAgent },
      logger,
    });

    const result = await pump({ reason: "test" });

    expect(result.executed).toBe(true);
    expect(result.admitted).toBe(2);
    expect(result.admittedRunIds).toEqual(["run-1", "run-2"]);
    expect(state.running.total).toBe(2);
    expect(startNextForAgent).toHaveBeenCalledTimes(2);
  });

  it("enforce mode never dispatches when the global cap is already full", async () => {
    const startNextForAgent = vi.fn();
    const { logger } = recordingLogger();
    const pump = createPump({
      config: enforceConfig,
      reader: {
        readSnapshot: async () =>
          emptySnapshot({
            running: { total: 2, byAgentId: {}, byCompanyId: {} },
            queuedTotal: 1,
            candidates: [candidate(1)],
          }),
      },
      lock: alwaysLock,
      dependencyReader: neverCallDependencies,
      dispatcher: { startNextForAgent },
      logger,
    });

    const result = await pump();

    expect(startNextForAgent).not.toHaveBeenCalled();
    expect(result.admitted).toBe(0);
  });

  it("skips an agent whose dispatch reported busy and admits the next agent", async () => {
    const state = {
      running: { total: 0, byAgentId: {}, byCompanyId: {} } as RunningCounts,
      candidates: [
        candidate(1, { agentId: "agent-busy" }),
        candidate(2, { agentId: "agent-free" }),
      ],
    };
    const startNextForAgent = vi.fn(async ({ agentId }: { agentId: string; maxClaims: number }) => {
      if (agentId === "agent-busy") return [];
      const next = state.candidates.find((entry) => entry.agentId === agentId);
      if (!next) return [];
      state.candidates = state.candidates.filter((entry) => entry.runId !== next.runId);
      state.running = { total: 1, byAgentId: { [agentId]: 1 }, byCompanyId: { [next.companyId]: 1 } };
      return [next.runId];
    });
    const { logger, admissions, warnings } = recordingLogger();
    const pump = createPump({
      config: enforceConfig,
      reader: {
        readSnapshot: async () =>
          emptySnapshot({
            running: state.running,
            queuedTotal: state.candidates.length,
            candidates: state.candidates,
          }),
      },
      lock: alwaysLock,
      dependencyReader: neverCallDependencies,
      dispatcher: { startNextForAgent },
      logger,
    });

    const result = await pump();

    expect(result.admittedRunIds).toEqual(["run-2"]);
    expect(
      [...admissions, ...warnings].some((entry) => entry.outcome === "busy"),
    ).toBe(true);
  });

  it("does not dispatch when another pump holds the instance lock", async () => {
    const startNextForAgent = vi.fn();
    const { logger } = recordingLogger();
    const pump = createPump({
      config: enforceConfig,
      reader: {
        readSnapshot: async () =>
          emptySnapshot({ queuedTotal: 1, candidates: [candidate(1)] }),
      },
      lock: { runExclusive: async () => ({ acquired: false }) },
      dependencyReader: neverCallDependencies,
      dispatcher: { startNextForAgent },
      logger,
    });

    const result = await pump();

    expect(startNextForAgent).not.toHaveBeenCalled();
    expect(result.executed).toBe(false);
  });

  it("uses dependency readiness to skip a blocked candidate", async () => {
    const state = {
      running: { total: 0, byAgentId: {}, byCompanyId: {} } as RunningCounts,
      candidates: [
        candidate(1, {
          agentId: "agent-blocked",
          issueId: "issue-blocked",
        }),
        candidate(2, {
          agentId: "agent-ready",
          issueId: "issue-ready",
          companyId: "company-b",
        }),
      ],
    };
    const startNextForAgent = vi.fn(async ({ agentId }: { agentId: string; maxClaims: number }) => {
      const next = state.candidates.find((entry) => entry.agentId === agentId);
      if (!next) return [];
      state.candidates = state.candidates.filter(
        (entry) => entry.runId !== next.runId,
      );
      state.running = {
        total: state.running.total + 1,
        byAgentId: { [agentId]: 1 },
        byCompanyId: { [next.companyId]: 1 },
      };
      return [next.runId];
    });
    const readDependencyReadiness = vi.fn(async ({ companyId }) => {
      if (companyId === "company-a") return new Map([["issue-blocked", false]]);
      return new Map([["issue-ready", true]]);
    });
    const { logger } = recordingLogger();
    const pump = createPump({
      config: enforceConfig,
      reader: {
        readSnapshot: async () =>
          emptySnapshot({
            running: state.running,
            queuedTotal: state.candidates.length,
            candidates: state.candidates,
          }),
      },
      lock: alwaysLock,
      dependencyReader: { readDependencyReadiness },
      dispatcher: { startNextForAgent },
      logger,
    });

    const result = await pump();

    expect(readDependencyReadiness.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(result.admittedRunIds).toEqual(["run-2"]);
  });
});
