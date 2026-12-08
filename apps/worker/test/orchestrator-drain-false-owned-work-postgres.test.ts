import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import { orchestratorPostgresOwnedWork } from "@opengeni/orchestrator";
import { OrchestratorJobs, PgBoss } from "@opengeni/orchestrator/jobs";
import { orchestratorPgBossOptions } from "@opengeni/orchestrator/testing";
import {
  readScheduledTaskOrchestration,
  withScheduledTaskScope,
} from "@opengeni/orchestrator/testing";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createScheduledTaskSynchronizer } from "@opengeni/orchestrator/schedules";
import { createOrchestratorWorkerRuntime } from "../src/orchestrator/runtime";

// Adapted from the rollout review's round-2 proof (finding B, reviewed
// 2df52bd), which showed the bug: with OPENGENI_ORCHESTRATOR_DRAIN=false and
// Temporal primary, the owned-work check counted only orchestrator sessions
// and unprocessed turn dispatches, so a user schedule the Postgres
// orchestrator owns (its Temporal Schedule was deleted at handover) and its
// queued pg-boss fire job stalled with readiness green and no log line. The
// check now counts schedules (owned or mid-handover) and unfinished jobs, and
// reports them in the error, the gauge and readiness.

const SCHEMA = "og_drain_false_owned";

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let boss: PgBoss | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-drain-false-owned", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: SCHEMA });
  boss = new PgBoss(orchestratorPgBossOptions({ db: client.db, dbSchema: SCHEMA, role: "api" }));
  await boss.start();
}, 300_000);

afterAll(async () => {
  await boss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  await client?.close();
  await shared?.release();
}, 120_000);

describe("DRAIN=false with Temporal primary", () => {
  test("a Postgres-owned schedule and its queued fire job are reported: error with counts, gauge, failing readiness", async () => {
    if (!client || !boss || !shared) return;
    const db = client.db;
    const scope = (
      await bootstrapWorkspace(db, {
        accountExternalSource: "test",
        accountExternalId: crypto.randomUUID(),
        accountName: "Drain false",
        workspaceExternalSource: "test",
        workspaceExternalId: crypto.randomUUID(),
        workspaceName: "Drain false",
        subjectId: crypto.randomUUID(),
      })
    ).workspaceGrants[0]!;
    const task = await createScheduledTask(db, {
      ...scope,
      name: "Every five minutes",
      status: "active",
      schedule: { type: "interval", everySeconds: 300 },
      temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "buffer_one",
      agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
      metadata: {},
      createdBy: { kind: "subject", subjectId: scope.subjectId },
    });
    const jobs = new OrchestratorJobs(boss, db, {
      dbSchema: SCHEMA,
      workflows: ORCHESTRATOR_WORKFLOWS,
    });
    // Postgres was primary for a while: the schedule is Postgres-owned.
    await createScheduledTaskSynchronizer({
      engines: { primary: "postgres", temporal: false, postgres: true },
      temporalSynchronizer: {
        sync: async () => {
          throw new Error("unused");
        },
        remove: async () => undefined,
      },
      db,
      jobs,
    }).sync(task);
    const row = await withScheduledTaskScope(db, task, (tx) =>
      readScheduledTaskOrchestration(tx, task.id),
    );
    expect(row?.backend).toBe("postgres");
    // A fire job is queued and not yet run (as when the operator flips).
    await jobs.startWorkflow({
      workflowType: "scheduledTaskFireWorkflow",
      workflowId: `${task.temporalScheduleId}-workflow-2026-12-07T18:00:00Z`,
      input: {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        taskId: task.id,
        triggerType: "scheduled",
      },
    });

    expect(await orchestratorPostgresOwnedWork(db)).toEqual({
      sessions: 0,
      dispatches: 0,
      schedules: 1,
      jobs: 1,
    });

    // Rollback with OPENGENI_ORCHESTRATOR_DRAIN=false (Temporal primary).
    const errors: string[] = [];
    const gauges = new Map<string, number>();
    const runtime = await createOrchestratorWorkerRuntime({
      role: "control",
      settings: testSettings({
        dbSchema: SCHEMA,
        orchestrator: "temporal",
        orchestratorDrain: "false",
      }),
      db,
      markerRecheckMs: 60_000,
      observability: {
        error: ((message: string) => void errors.push(message)) as never,
        warn: ((message: string) => void errors.push(message)) as never,
        setGauge: ((input: { name: string; labels?: Record<string, string>; value: number }) =>
          void gauges.set(`${input.name}{${input.labels?.kind ?? ""}}`, input.value)) as never,
      },
    });
    try {
      expect(runtime!.engines.postgres).toBe(false);
      // Nothing will tick this schedule or run the queued job: said loudly.
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("OPENGENI_ORCHESTRATOR_DRAIN=false");
      expect(errors[0]).toContain("1 schedules");
      expect(errors[0]).toContain("1 unfinished jobs");
      expect(gauges.get("opengeni_orchestrator_postgres_owned_work{schedules}")).toBe(1);
      expect(gauges.get("opengeni_orchestrator_postgres_owned_work{jobs}")).toBe(1);
      expect(gauges.get("opengeni_orchestrator_postgres_owned_work{sessions}")).toBe(0);
      await expect(runtime!.check()).rejects.toThrow("1 schedules, 1 unfinished jobs");
    } finally {
      await runtime!.close();
    }
  }, 120_000);
});
