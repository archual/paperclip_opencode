import { describe, expect, it } from "vitest";
import {
  normalizeAgentMaxConcurrentRuns,
  resolveRuntimeSchedulerConfig,
  selectNextCandidate,
  simulateAdmissions,
  type QueuedCandidate,
  type RunningCounts,
  type RuntimeSchedulerConfig,
} from "./policy.js";

const baseConfig: RuntimeSchedulerConfig = {
  mode: "enforce",
  globalCap: 2,
  perCompanyCap: 2,
  agingSeconds: 300,
};

function running(
  overrides: Partial<RunningCounts> & {
    byAgentId?: Record<string, number>;
    byCompanyId?: Record<string, number>;
  } = {},
): RunningCounts {
  return {
    total: overrides.total ?? 0,
    byAgentId: overrides.byAgentId ?? {},
    byCompanyId: overrides.byCompanyId ?? {},
  };
}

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

describe("resolveRuntimeSchedulerConfig", () => {
  it("defaults to shadow with cap 2 and per-company cap equal to the global cap", () => {
    expect(resolveRuntimeSchedulerConfig({})).toEqual({
      mode: "shadow",
      globalCap: 2,
      perCompanyCap: 2,
      agingSeconds: 300,
    });
  });

  it("reads explicit mode, cap, fairness and aging", () => {
    expect(
      resolveRuntimeSchedulerConfig({
        PAPERCLIP_RUNTIME_SCHEDULER_MODE: "ENFORCE",
        PAPERCLIP_MAX_RUNNING_AGENT_RUNS: "3",
        PAPERCLIP_MAX_RUNNING_RUNS_PER_COMPANY: "1",
        PAPERCLIP_RUNTIME_QUEUE_AGING_SEC: "60",
      }),
    ).toEqual({
      mode: "enforce",
      globalCap: 3,
      perCompanyCap: 1,
      agingSeconds: 60,
    });
  });

  it("falls back to shadow for an unknown mode and clamps bad numbers to defaults", () => {
    expect(
      resolveRuntimeSchedulerConfig({
        PAPERCLIP_RUNTIME_SCHEDULER_MODE: "sometimes",
        PAPERCLIP_MAX_RUNNING_AGENT_RUNS: "not-a-number",
        PAPERCLIP_RUNTIME_QUEUE_AGING_SEC: "-5",
      }),
    ).toEqual({
      mode: "shadow",
      globalCap: 2,
      perCompanyCap: 2,
      agingSeconds: 0,
    });
  });

  it("treats cap 0 as unlimited and keeps per-company 0 unlimited", () => {
    expect(
      resolveRuntimeSchedulerConfig({
        PAPERCLIP_RUNTIME_SCHEDULER_MODE: "enforce",
        PAPERCLIP_MAX_RUNNING_AGENT_RUNS: "0",
        PAPERCLIP_MAX_RUNNING_RUNS_PER_COMPANY: "0",
      }),
    ).toMatchObject({ globalCap: 0, perCompanyCap: 0 });
  });
});

describe("normalizeAgentMaxConcurrentRuns", () => {
  it("clamps stored values into the heartbeat range", () => {
    expect(normalizeAgentMaxConcurrentRuns(0, 20)).toBe(1);
    expect(normalizeAgentMaxConcurrentRuns(99, 20)).toBe(50);
    expect(normalizeAgentMaxConcurrentRuns("2", 20)).toBe(2);
  });

  it("uses the fallback when the value is missing", () => {
    expect(normalizeAgentMaxConcurrentRuns(undefined, 7)).toBe(7);
  });
});

describe("selectNextCandidate", () => {
  it("admits the oldest candidate under an unlimited cap", () => {
    const older = candidate(1);
    const newer = candidate(2);
    const decision = selectNextCandidate({
      config: { ...baseConfig, globalCap: 0, perCompanyCap: 0 },
      running: running({ total: 100 }),
      candidates: [newer, older],
    });
    expect(decision).toEqual({ kind: "admit", candidate: older });
  });

  it("admits a candidate when the global cap is 1 and one slot is free", () => {
    const decision = selectNextCandidate({
      config: { ...baseConfig, globalCap: 1 },
      running: running({ total: 0 }),
      candidates: [candidate(1)],
    });
    expect(decision.kind).toBe("admit");
  });

  it("stops at the global cap", () => {
    expect(
      selectNextCandidate({
        config: { ...baseConfig, globalCap: 1 },
        running: running({ total: 1 }),
        candidates: [candidate(1)],
      }),
    ).toEqual({ kind: "stop", reason: "no_slot" });
  });

  it("stops at a cap of 2 when two runs are already running", () => {
    expect(
      selectNextCandidate({
        config: { ...baseConfig, globalCap: 2 },
        running: running({ total: 2 }),
        candidates: [candidate(1)],
      }),
    ).toEqual({ kind: "stop", reason: "no_slot" });
  });

  it("follows FIFO order across agents", () => {
    const first = candidate(1, {
      agentId: "agent-x",
      createdAt: new Date(2026, 0, 1, 0, 0, 1),
    });
    const second = candidate(2, {
      agentId: "agent-y",
      createdAt: new Date(2026, 0, 1, 0, 0, 5),
    });
    const decision = selectNextCandidate({
      config: baseConfig,
      running: running(),
      candidates: [second, first],
    });
    expect(decision.kind).toBe("admit");
    if (decision.kind === "admit") {
      expect(decision.candidate.runId).toBe(first.runId);
    }
  });

  it("skips an agent that is already at its nested maxConcurrentRuns", () => {
    const busyAgent = candidate(1, { agentId: "agent-a" });
    const freeAgent = candidate(2, { agentId: "agent-b" });
    const decision = selectNextCandidate({
      config: { ...baseConfig, globalCap: 5, perCompanyCap: 5 },
      running: running({
        total: 1,
        byAgentId: { "agent-a": 1 },
        byCompanyId: { "company-a": 1 },
      }),
      candidates: [busyAgent, freeAgent],
    });
    expect(decision.kind).toBe("admit");
    if (decision.kind === "admit") {
      expect(decision.candidate.agentId).toBe("agent-b");
    }
  });

  it("skips a dependency-blocked head instead of blocking the ready tail", () => {
    const blocked = candidate(1, {
      issueId: "issue-1",
      dependencyReady: false,
    });
    const ready = candidate(2, {
      issueId: "issue-2",
      dependencyReady: true,
      agentId: "agent-ready",
    });
    const decision = selectNextCandidate({
      config: baseConfig,
      running: running(),
      candidates: [blocked, ready],
    });
    expect(decision.kind).toBe("admit");
    if (decision.kind === "admit") {
      expect(decision.candidate.issueId).toBe("issue-2");
    }
  });

  it("skips a company that reached the per-company fairness cap", () => {
    const bigCompany = candidate(1, { companyId: "big" });
    const smallCompany = candidate(2, {
      companyId: "small",
      agentId: "agent-small",
    });
    const decision = selectNextCandidate({
      config: { ...baseConfig, perCompanyCap: 1 },
      running: running({
        total: 1,
        byAgentId: { "agent-0": 1 },
        byCompanyId: { big: 1 },
      }),
      candidates: [bigCompany, smallCompany],
    });
    expect(decision.kind).toBe("admit");
    if (decision.kind === "admit") {
      expect(decision.candidate.companyId).toBe("small");
    }
  });

  it("returns no_candidate when nothing is admissible", () => {
    expect(
      selectNextCandidate({
        config: baseConfig,
        running: running(),
        candidates: [],
      }),
    ).toEqual({ kind: "stop", reason: "no_candidate" });
  });
});

describe("simulateAdmissions", () => {
  it("admits one run per agent before starving the next agent", () => {
    const many = Array.from({ length: 10 }, (_, index) =>
      candidate(index, {
        agentId: "agent-big",
        companyId: "big",
        createdAt: new Date(2026, 0, 1, 0, 0, index),
      }),
    );
    const other = candidate(20, {
      agentId: "agent-other",
      companyId: "other",
      createdAt: new Date(2026, 0, 1, 0, 1, 0),
    });
    const admitted = simulateAdmissions({
      config: { ...baseConfig, globalCap: 2, perCompanyCap: 2 },
      running: running(),
      candidates: [...many, other],
      maxAdmissions: 2,
    });
    expect(admitted.map((entry) => entry.agentId)).toEqual([
      "agent-big",
      "agent-other",
    ]);
  });

  it("never exceeds the global cap while simulating", () => {
    const admitted = simulateAdmissions({
      config: { ...baseConfig, globalCap: 2, perCompanyCap: 2 },
      running: running(),
      candidates: [
        candidate(1, { agentId: "a", companyId: "c1" }),
        candidate(2, { agentId: "b", companyId: "c2" }),
        candidate(3, { agentId: "c", companyId: "c3" }),
      ],
      maxAdmissions: 10,
    });
    expect(admitted).toHaveLength(2);
  });
});
