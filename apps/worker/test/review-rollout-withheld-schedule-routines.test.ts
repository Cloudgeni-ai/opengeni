import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import {
  OrchestratorJobs,
  orchestratorPgBossOptions,
  PgBoss,
} from "@opengeni/db/orchestrator-jobs";
import {
  readScheduledTaskOrchestration,
  scheduledTaskOrchestrationRoutinesGranted,
  withScheduledTaskScope,
} from "@opengeni/db/orchestrator-schedules";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createScheduledTaskSynchronizer } from "../../api/src/orchestrator/scheduled-task-sync";
import { runScheduledTaskTick } from "../src/orchestrator/schedules";

// Review proof (rollout): this release creates the tick's claim routine
// withheld from the runtime role (1875, DEFERRED_RUNTIME_PRIVATE_ROUTINES).
// Nothing stops an operator from setting OPENGENI_ORCHESTRATOR=postgres on it
// (docs/deployment.md "Moving an existing release off Temporal" step 1-2 says
// to do exactly that). Then every schedule sync hands the task to Postgres,
// and no tick can ever claim it: the schedule silently stops firing.

const SCHEMA = "og_rr_withheld";

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let boss: PgBoss | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("review-withheld-routines", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  // No GRANT here: the database is exactly as this release's migrations and
  // provision-roles leave it.
  client = createDb(shared.appUrl, { max: 6, searchPath: SCHEMA });
  boss = new PgBoss(orchestratorPgBossOptions({ db: client.db, dbSchema: SCHEMA, role: "api" }));
  await boss.start();
}, 300_000);

afterAll(async () => {
  await boss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  await client?.close();
  await shared?.release();
}, 120_000);

describe("review: Postgres primary on the release that withholds the schedule routines", () => {
  test("a synced schedule becomes Postgres-owned but no tick can fire it", async () => {
    if (!client || !boss) return;
    const db = client.db;
    expect(await scheduledTaskOrchestrationRoutinesGranted(db)).toBe(false);

    const scope = (
      await bootstrapWorkspace(db, {
        accountExternalSource: "test",
        accountExternalId: crypto.randomUUID(),
        accountName: "Withheld routines",
        workspaceExternalSource: "test",
        workspaceExternalId: crypto.randomUUID(),
        workspaceName: "Withheld routines",
        subjectId: crypto.randomUUID(),
      })
    ).workspaceGrants[0]!;
    const task = await createScheduledTask(db, {
      ...scope,
      name: "Every minute",
      status: "active",
      schedule: { type: "interval", everySeconds: 60 },
      temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "buffer_one",
      agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
      metadata: {},
      createdBy: { kind: "subject", subjectId: scope.subjectId },
    });

    // The API's synchronizer with Postgres as primary (Postgres-only here;
    // a transitional API hands Temporal-owned tasks over the same way).
    const sync = createScheduledTaskSynchronizer({
      engines: { primary: "postgres", temporal: false, postgres: true },
      temporalSynchronizer: {
        sync: async () => {
          throw new Error("unused");
        },
        remove: async () => undefined,
      },
      db,
      jobs: new OrchestratorJobs(boss, db, { dbSchema: SCHEMA }),
    });
    // Succeeds: nothing tells the API (or the user) that nothing will fire it.
    await sync.sync(task);
    const row = await withScheduledTaskScope(db, task, (tx) =>
      readScheduledTaskOrchestration(tx, task.id),
    );
    expect(row?.backend).toBe("postgres");
    expect(row?.nextFireAtMs).not.toBeNull();

    // Make it due now, then run the control worker's tick as the runtime role.
    await shared!.admin.unsafe(
      `update ${SCHEMA}.scheduled_task_orchestration set next_fire_at = now() - interval '1 minute' where task_id = '${task.id}'`,
    );
    let tickError: unknown = null;
    try {
      await runScheduledTaskTick({
        db,
        jobs: new OrchestratorJobs(boss, db, { dbSchema: SCHEMA }),
      });
    } catch (error) {
      tickError = error;
    }
    // The claim is refused, so the task can never fire on this release.
    const failure = tickError as { message?: string; cause?: { message?: string } } | null;
    expect(failure?.message).toContain("claim_due_scheduled_task_fires_v1");
    expect(String(failure?.cause?.message ?? "")).toMatch(/permission denied/);
    const jobs = await shared!.admin.unsafe(
      `select count(*)::int as n from ${SCHEMA}_jobs.job where data::text like '%${task.id}%'`,
    );
    expect(jobs[0]?.n).toBe(0);
  }, 120_000);
});
