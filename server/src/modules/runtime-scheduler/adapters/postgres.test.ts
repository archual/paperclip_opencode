import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../../__tests__/helpers/embedded-postgres.js";
import { createPostgresRuntimeSchedulerAdapter } from "./postgres.js";
import { createPump } from "../application/use-cases.js";
import type {
  AdmissionLogEntry,
  RuntimeSchedulerLogger,
} from "../application/ports.js";
import type { RuntimeSchedulerConfig } from "../domain/policy.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres runtime-scheduler adapter tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const enforceConfig: RuntimeSchedulerConfig = {
  mode: "enforce",
  globalCap: 2,
  perCompanyCap: 2,
  agingSeconds: 300,
};

const silentLogger: RuntimeSchedulerLogger = {
  admission: () => {},
  warning: () => {},
};

describeEmbeddedPostgres("runtime-scheduler postgres adapter", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null =
    null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase(
      "paperclip-runtime-scheduler-adapter-",
    );
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompanyAndAgent(input: {
    companyId?: string;
    agentId?: string;
    maxConcurrentRuns?: number;
  } = {}): Promise<{ companyId: string; agentId: string }> {
    const companyId = input.companyId ?? randomUUID();
    const agentId = input.agentId ?? randomUUID();
    const existingCompany = await db
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.id, companyId));
    if (existingCompany.length === 0) {
      await db.insert(companies).values({
        id: companyId,
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
        defaultResponsibleUserId: "responsible-user",
      });
    }
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Agent-${agentId.slice(0, 6)}`,
      role: "engineer",
      status: "active",
      adapterType: "opencode_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: input.maxConcurrentRuns ?? 1,
        },
      },
      permissions: {},
    });
    return { companyId, agentId };
  }

  async function seedRun(input: {
    companyId: string;
    agentId: string;
    status: "queued" | "running";
    createdAt: Date;
    issueId?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({
      id,
      companyId: input.companyId,
      agentId: input.agentId,
      status: input.status,
      invocationSource: "on_demand",
      triggerDetail: "timer",
      contextSnapshot: input.issueId ? { issueId: input.issueId } : {},
      createdAt: input.createdAt,
    });
    return id;
  }

  function makeDispatcher() {
    return {
      async startNextForAgent(input: {
        agentId: string;
        maxClaims: number;
      }): Promise<string[]> {
        const queued = await db
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.agentId, input.agentId),
              eq(heartbeatRuns.status, "queued"),
            ),
          )
          .orderBy(asc(heartbeatRuns.createdAt))
          .limit(input.maxClaims);
        const claimed: string[] = [];
        for (const row of queued) {
          const updated = await db
            .update(heartbeatRuns)
            .set({ status: "running", startedAt: new Date() })
            .where(
              and(
                eq(heartbeatRuns.id, row.id),
                eq(heartbeatRuns.status, "queued"),
              ),
            )
            .returning({ id: heartbeatRuns.id });
          if (updated.length > 0) claimed.push(row.id);
        }
        return claimed;
      },
    };
  }

  function makePump(config: RuntimeSchedulerConfig = enforceConfig) {
    const adapter = createPostgresRuntimeSchedulerAdapter(db);
    return createPump({
      config,
      reader: adapter,
      lock: adapter,
      dependencyReader: {
        readDependencyReadiness: async () => new Map(),
      },
      dispatcher: makeDispatcher(),
      logger: silentLogger,
    });
  }

  async function countRunning(): Promise<number> {
    const rows = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.status, "running"));
    return rows.length;
  }

  it("reads running counts, queued total, FIFO candidates and per-agent limits", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      maxConcurrentRuns: 3,
    });
    const runningId = await seedRun({
      companyId,
      agentId,
      status: "running",
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    await seedRun({
      companyId,
      agentId,
      status: "queued",
      createdAt: new Date("2026-01-01T00:00:05Z"),
      issueId: "issue-new",
    });
    await seedRun({
      companyId,
      agentId,
      status: "queued",
      createdAt: new Date("2026-01-01T00:00:01Z"),
      issueId: "issue-old",
    });

    const adapter = createPostgresRuntimeSchedulerAdapter(db);
    const snapshot = await adapter.readSnapshot({ limit: 10 });

    expect(runningId).toBeTruthy();
    expect(snapshot.running.total).toBe(1);
    expect(snapshot.running.byAgentId[agentId]).toBe(1);
    expect(snapshot.running.byCompanyId[companyId]).toBe(1);
    expect(snapshot.queuedTotal).toBe(2);
    expect(snapshot.candidates.map((entry) => entry.issueId)).toEqual([
      "issue-old",
      "issue-new",
    ]);
    expect(snapshot.candidates[0]?.agentMaxConcurrentRuns).toBe(3);
  });

  it("serializes concurrent pumps through the DB advisory lock", async () => {
    const adapter = createPostgresRuntimeSchedulerAdapter(db);
    let releaseFirst!: () => void;
    const firstHolds = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });

    const first = adapter.runExclusive(async () => {
      firstEntered();
      await firstHolds;
      return "first";
    });
    await firstEnteredPromise;

    const second = await adapter.runExclusive(async () => "second");
    expect(second.acquired).toBe(false);

    releaseFirst();
    await expect(first).resolves.toEqual({ acquired: true, value: "first" });

    const third = await adapter.runExclusive(async () => "third");
    expect(third).toEqual({ acquired: true, value: "third" });
  });

  it("never exceeds the global cap under four parallel pumps and claims each run once", async () => {
    const companyId = randomUUID();
    const agentIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const { agentId } = await seedCompanyAndAgent({ companyId });
      agentIds.push(agentId);
    }
    for (let index = 0; index < 5; index += 1) {
      await seedRun({
        companyId,
        agentId: agentIds[index % agentIds.length]!,
        status: "queued",
        createdAt: new Date(2026, 0, 1, 0, 0, index),
      });
    }

    const pump = makePump();
    await Promise.all([pump(), pump(), pump(), pump()]);

    const runningRows = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.status, "running"));

    expect(runningRows.length).toBeLessThanOrEqual(2);
    expect(new Set(runningRows.map((row) => row.id)).size).toBe(
      runningRows.length,
    );
    expect(await countRunning()).toBe(2);
  });

  it("does not over-admit after a restart with two running runs already present", async () => {
    const companyId = randomUUID();
    const first = await seedCompanyAndAgent({ companyId });
    const second = await seedCompanyAndAgent({ companyId });
    await seedRun({
      companyId,
      agentId: first.agentId,
      status: "running",
      createdAt: new Date(2026, 0, 1, 0, 0, 0),
    });
    await seedRun({
      companyId,
      agentId: second.agentId,
      status: "running",
      createdAt: new Date(2026, 0, 1, 0, 0, 1),
    });
    await seedRun({
      companyId,
      agentId: first.agentId,
      status: "queued",
      createdAt: new Date(2026, 0, 1, 0, 0, 2),
    });

    const result = await makePump()();

    expect(result.admitted).toBe(0);
    expect(await countRunning()).toBe(2);
  });

  it("does not starve another agent behind a ten-run backlog", async () => {
    const companyId = randomUUID();
    const big = await seedCompanyAndAgent({ companyId });
    const other = await seedCompanyAndAgent({ companyId });
    for (let index = 0; index < 10; index += 1) {
      await seedRun({
        companyId,
        agentId: big.agentId,
        status: "queued",
        createdAt: new Date(2026, 0, 1, 0, 0, index),
      });
    }
    await seedRun({
      companyId,
      agentId: other.agentId,
      status: "queued",
      createdAt: new Date(2026, 0, 1, 0, 1, 0),
    });

    const result = await makePump()();

    expect(result.admitted).toBe(2);
    const running = await db
      .select({ agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.status, "running"));
    expect(new Set(running.map((row) => row.agentId))).toEqual(
      new Set([big.agentId, other.agentId]),
    );
  });

  it("shadow mode never changes running state", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({});
    await seedRun({
      companyId,
      agentId,
      status: "queued",
      createdAt: new Date(2026, 0, 1, 0, 0, 0),
    });

    const logged: AdmissionLogEntry[] = [];
    const adapter = createPostgresRuntimeSchedulerAdapter(db);
    const pump = createPump({
      config: { ...enforceConfig, mode: "shadow" },
      reader: adapter,
      lock: adapter,
      dependencyReader: { readDependencyReadiness: async () => new Map() },
      dispatcher: makeDispatcher(),
      logger: {
        admission: (entry) => logged.push(entry),
        warning: (entry) => logged.push(entry),
      },
    });

    const result = await pump();

    expect(result.wouldAdmit).toHaveLength(1);
    expect(await countRunning()).toBe(0);
    expect(logged.some((entry) => entry.outcome === "would_admit")).toBe(true);
  });
});
