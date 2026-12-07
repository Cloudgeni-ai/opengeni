import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import {
  OrchestratorJobs,
  orchestratorPgBossOptions,
  PgBoss,
} from "@opengeni/db/orchestrator-jobs";
import {
  readScheduledTaskOrchestration,
  withScheduledTaskScope,
} from "@opengeni/db/orchestrator-schedules";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createScheduledTaskSynchronizer } from "../../api/src/orchestrator/scheduled-task-sync";
import { createOrchestratorWorkerRuntime } from "../src/orchestrator/runtime";

// Rollout review, round 2 (reviewed 2df52bd). Round-1 R6 was resolved as
// "DRAIN=false while Postgres owns open work: error log with counts +
// degraded readiness". The owned-work check counts only orchestrator
// sessions and unprocessed turn dispatches. A user schedule the Postgres
// orchestrator owns (its Temporal Schedule was deleted at handover) and its
// queued pg-boss fire job are not counted: with DRAIN=false nothing fires
// them, and readiness stays green with no error. Reproduced live on PG17 with
// the API and both workers (a Postgres-owned 5-minute schedule missed its
// slots; /readyz 200; no log line).

const SCHEMA = "og_rr_drain_false";

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let boss: PgBoss | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("review-drain-false-schedules", SCHEMA);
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

describe("review: DRAIN=false with Temporal primary", () => {
  test("a Postgres-owned schedule and its queued fire job are not reported: readiness passes, no error", async () => {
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
    const jobs = new OrchestratorJobs(boss, db, { dbSchema: SCHEMA });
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

    // Rollback with OPENGENI_ORCHESTRATOR_DRAIN=false (Temporal primary).
    const errors: string[] = [];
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
      },
    });
    try {
      expect(runtime!.engines.postgres).toBe(false);
      // Nothing will tick this schedule or run the queued job, yet:
      expect(errors).toEqual([]);
      await runtime!.check();
    } finally {
      await runtime!.close();
    }
  }, 120_000);
});
