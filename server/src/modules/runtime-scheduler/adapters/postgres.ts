import { and, asc, eq, gte, sql } from "drizzle-orm";
import {
  agents,
  heartbeatRuns,
  withDedicatedDbConnection,
  type Db,
} from "@paperclipai/db";
import { AGENT_DEFAULT_MAX_CONCURRENT_RUNS } from "@paperclipai/shared";
import {
  normalizeAgentMaxConcurrentRuns,
  type QueuedCandidate,
  type RunningCounts,
} from "../domain/policy.js";
import type {
  RuntimeSchedulerLock,
  RuntimeSchedulerLockResult,
  RuntimeSchedulerReader,
  RuntimeSchedulerSnapshot,
} from "../application/ports.js";

/**
 * Stable instance-wide advisory lock key. Any Paperclip process that runs the
 * scheduler uses the same key, so concurrent pumps on different instances
 * serialize their count-then-admit window.
 */
export const RUNTIME_SCHEDULER_ADVISORY_LOCK_KEY = 772_291_803;

type AgentRuntimeConfig = {
  heartbeat?: { maxConcurrentRuns?: unknown } | null;
} | null;

function readIssueId(contextSnapshot: unknown): string | null {
  if (!contextSnapshot || typeof contextSnapshot !== "object") return null;
  const value = (contextSnapshot as Record<string, unknown>).issueId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readMaxConcurrentRuns(runtimeConfig: unknown): number {
  const config = runtimeConfig as AgentRuntimeConfig;
  return normalizeAgentMaxConcurrentRuns(
    config?.heartbeat?.maxConcurrentRuns,
    AGENT_DEFAULT_MAX_CONCURRENT_RUNS,
  );
}

export type PostgresRuntimeSchedulerAdapter = RuntimeSchedulerReader &
  RuntimeSchedulerLock;

export function createPostgresRuntimeSchedulerAdapter(
  db: Db,
): PostgresRuntimeSchedulerAdapter {
  return {
    async readSnapshot(input: {
      limit: number;
      createdAfter?: Date | null;
    }): Promise<RuntimeSchedulerSnapshot> {
      const runningRows = await db
        .select({
          agentId: heartbeatRuns.agentId,
          companyId: heartbeatRuns.companyId,
          count: sql<number>`count(*)`,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.status, "running"))
        .groupBy(heartbeatRuns.agentId, heartbeatRuns.companyId);

      const byAgentId: Record<string, number> = {};
      const byCompanyId: Record<string, number> = {};
      let total = 0;
      for (const row of runningRows) {
        const count = Number(row.count ?? 0);
        total += count;
        byAgentId[row.agentId] = (byAgentId[row.agentId] ?? 0) + count;
        byCompanyId[row.companyId] =
          (byCompanyId[row.companyId] ?? 0) + count;
      }

      const [queuedCountRow] = await db
        .select({ count: sql<number>`count(*)` })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.status, "queued"));
      const queuedTotal = Number(queuedCountRow?.count ?? 0);

      const rows =
        input.limit > 0
          ? await db
              .select({
                runId: heartbeatRuns.id,
                agentId: heartbeatRuns.agentId,
                companyId: heartbeatRuns.companyId,
                createdAt: heartbeatRuns.createdAt,
                contextSnapshot: heartbeatRuns.contextSnapshot,
                runtimeConfig: agents.runtimeConfig,
              })
              .from(heartbeatRuns)
              .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
              .where(
                input.createdAfter
                  ? and(
                      eq(heartbeatRuns.status, "queued"),
                      gte(heartbeatRuns.createdAt, input.createdAfter),
                    )
                  : eq(heartbeatRuns.status, "queued"),
              )
              .orderBy(asc(heartbeatRuns.createdAt))
              .limit(input.limit)
          : [];

      const candidates: QueuedCandidate[] = rows.map((row) => ({
        runId: row.runId,
        agentId: row.agentId,
        companyId: row.companyId,
        createdAt: row.createdAt,
        agentMaxConcurrentRuns: readMaxConcurrentRuns(row.runtimeConfig),
        issueId: readIssueId(row.contextSnapshot),
        dependencyReady: true,
      }));

      const running: RunningCounts = { total, byAgentId, byCompanyId };
      return { running, queuedTotal, candidates };
    },

    async runExclusive<T>(
      fn: () => Promise<T>,
    ): Promise<RuntimeSchedulerLockResult<T>> {
      return withDedicatedDbConnection(db, async (dedicated) => {
        const lockRows = await dedicated.execute(
          sql`select pg_try_advisory_lock(${RUNTIME_SCHEDULER_ADVISORY_LOCK_KEY}) as locked`,
        );
        const acquired = Boolean(
          (lockRows as unknown as Array<{ locked?: unknown }>)[0]?.locked,
        );
        if (!acquired) return { acquired: false } as const;
        try {
          return { acquired: true, value: await fn() } as const;
        } finally {
          await dedicated.execute(
            sql`select pg_advisory_unlock(${RUNTIME_SCHEDULER_ADVISORY_LOCK_KEY})`,
          );
        }
      });
    },
  };
}
