import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import {
  ORCHESTRATOR_ENGINE_NOT_RUNNING_METRIC,
  orchestratorPostgresOwnedTotal,
  orchestratorPostgresOwnedWork,
  recordOrchestratorCutoverMarker,
} from "@opengeni/orchestrator";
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
  // Review of PR #8997: the rollback (§3) allows DRAIN=false once Postgres
  // owns nothing, before the marker is cleared. That is no engine fault: one
  // warning to clear the marker, no error and no not-running alert. And a
  // DRAIN=false worker whose first check cannot read must not serve without
  // knowing which workspaces to hold. (First here: nothing is owned yet.)
  test("with only the marker left it warns once to clear it, and one that cannot check fails its startup", async () => {
    if (!client || !shared) return;
    const db = client.db;
    expect(orchestratorPostgresOwnedTotal(await orchestratorPostgresOwnedWork(db))).toBe(0);
    await recordOrchestratorCutoverMarker(db);
    const settings = testSettings({
      dbSchema: SCHEMA,
      orchestrator: "temporal",
      orchestratorDrain: "false",
    });
    const lines: Array<{ level: string; message: string }> = [];
    const gauges = new Map<string, number>();
    const runtime = await createOrchestratorWorkerRuntime({
      role: "turn",
      settings,
      db,
      markerRecheckMs: 50,
      observability: {
        info: (message: string) => void lines.push({ level: "info", message }),
        warn: (message: string) => void lines.push({ level: "warn", message }),
        error: (message: string) => void lines.push({ level: "error", message }),
        setGauge: (input: { name: string; value: number }) =>
          void gauges.set(input.name, input.value),
      } as never,
    });
    try {
      await Bun.sleep(300);
      const marker = lines.filter((line) => line.message.includes("marker clear"));
      expect(marker.map((line) => line.level)).toEqual(["warn"]);
      expect(lines.filter((line) => line.level === "error")).toEqual([]);
      expect(gauges.get(ORCHESTRATOR_ENGINE_NOT_RUNNING_METRIC)).toBe(0);
    } finally {
      await runtime.close();
      await shared.admin.unsafe(`delete from ${SCHEMA}.orchestrator_cutover_marker`);
    }
    const closed = createDb(shared.appUrl, { max: 1, searchPath: SCHEMA });
    await closed.close();
    expect(
      await createOrchestratorWorkerRuntime({
        role: "turn",
        settings,
        db: closed.db,
        markerRecheckMs: 50,
      }).then(
        async (served) => {
          await served.close().catch(() => undefined);
          return "served";
        },
        () => "failed",
      ),
    ).toBe("failed");
  }, 60_000);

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
      expect(errors[0]).toContain("1 schedule,");
      expect(errors[0]).toContain("1 unfinished job");
      expect(gauges.get("opengeni_orchestrator_postgres_owned_work{schedules}")).toBe(1);
      expect(gauges.get("opengeni_orchestrator_postgres_owned_work{jobs}")).toBe(1);
      expect(gauges.get("opengeni_orchestrator_postgres_owned_work{sessions}")).toBe(0);
      await expect(runtime!.check()).rejects.toThrow("1 schedule, 1 unfinished job");
    } finally {
      await runtime!.close();
    }
  }, 120_000);
});
