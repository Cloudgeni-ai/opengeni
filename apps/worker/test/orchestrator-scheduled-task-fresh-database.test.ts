import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import { scheduledActionWorkflowId, scheduleMatchingTimes } from "@opengeni/orchestrator/testing";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import {
  ORCHESTRATOR_JOB_QUEUES,
  OrchestratorJobs,
  openOrchestratorJobStarts,
  type OrchestratorJobStarts,
} from "@opengeni/orchestrator/jobs";
import { orchestratorDbosSchema } from "@opengeni/orchestrator/testing";
import {
  readScheduledTaskOrchestration,
  withScheduledTaskScope,
} from "@opengeni/orchestrator/testing";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createScheduledTaskSynchronizer } from "@opengeni/orchestrator/schedules";
import { runScheduledTaskTick } from "@opengeni/orchestrator/testing";

// User schedules on the Postgres orchestrator on a database exactly as this
// release's migrations and provisioning leave it: the restricted runtime
// role, and no GRANT anywhere in this file. (This started as the rollout
// review's proof that schedules handed to Postgres could never fire while
// the tick's claim was a withheld SECURITY DEFINER routine; the claim now
// reads the content-free claims table, so it needs no extra grant.)
// Postgres-only: a synced schedule is Postgres-owned and the tick fires it.
// The transitional case (a Temporal-owned task found by the handover sweep,
// moved, then fired, every nominal time exactly once across both engines)
// needs a Temporal server and is in
// test/integration/postgres-orchestrator-temporal.integration.ts.

const SCHEMA = "og_fresh_sched";
const QUEUE = ORCHESTRATOR_JOB_QUEUES.control;

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let starts: OrchestratorJobStarts | null = null;
let jobs: OrchestratorJobs | null = null;
let scope: { accountId: string; workspaceId: string; subjectId: string };

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("fresh-database-schedules", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: SCHEMA });
  starts = await openOrchestratorJobStarts({
    settings: { databaseUrl: shared.appUrl, dbSchema: SCHEMA },
    db: client.db,
    workflows: ORCHESTRATOR_WORKFLOWS,
  });
  jobs = new OrchestratorJobs(starts!.client, client.db, {
    dbSchema: SCHEMA,
    workflows: ORCHESTRATOR_WORKFLOWS,
  });
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Fresh database schedules",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Fresh database schedules",
    subjectId: crypto.randomUUID(),
  });
  scope = access.workspaceGrants[0]!;
}, 300_000);

afterAll(async () => {
  await starts?.close();
  await client?.close();
  await shared?.release();
}, 120_000);

async function task(everySeconds: number): Promise<ScheduledTask> {
  return await createScheduledTask(client!.db, {
    ...scope,
    name: "Fresh database review",
    status: "active",
    schedule: { type: "interval", everySeconds },
    temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "allow_concurrent",
    agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
    metadata: {},
    createdBy: { kind: "subject", subjectId: scope.subjectId },
  });
}

async function row(of: ScheduledTask) {
  return await withScheduledTaskScope(client!.db, of, (tx) =>
    readScheduledTaskOrchestration(tx, of.id),
  );
}

async function postgresFired(of: ScheduledTask): Promise<Set<string>> {
  const rows = await shared!.admin.unsafe<{ key: string }[]>(
    `select attributes->>'workflowId' as key from ${orchestratorDbosSchema(SCHEMA)}.workflow_status
     where queue_name = $1 and attributes->>'workflowId' like $2`,
    [QUEUE, `${of.temporalScheduleId}-workflow-%`],
  );
  return new Set(rows.map((entry) => entry.key));
}

/** Run the worker's tick (claim, then fire) for `ms`. */
async function tickFor(ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await runScheduledTaskTick({ db: client!.db, jobs: jobs! });
    await Bun.sleep(250);
  }
}

describe("user schedules on a freshly migrated database", () => {
  test("Postgres-only: a synced schedule is Postgres-owned and the tick fires it", async () => {
    if (!client || !jobs) return;
    const subject = await task(2);
    const sync = createScheduledTaskSynchronizer({
      engines: { primary: "postgres", temporal: false, postgres: true },
      temporalSynchronizer: {
        sync: async () => {
          throw new Error("unused");
        },
        remove: async () => undefined,
      },
      db: client.db,
      jobs,
    });
    await sync.sync(subject);
    expect((await row(subject))?.backend).toBe("postgres");
    const startedAtMs = Date.now();
    await tickFor(5_000);
    const fired = await postgresFired(subject);
    expect(fired.size).toBeGreaterThanOrEqual(2);
    // Each fired key is a nominal time of the schedule, in Temporal's id format.
    const nominal = new Set(
      scheduleMatchingTimes(subject.schedule, startedAtMs - 4_000, Date.now()).map((time) =>
        scheduledActionWorkflowId(subject.temporalScheduleId, time),
      ),
    );
    for (const key of fired) expect(nominal.has(key)).toBe(true);
    await shared!
      .admin`delete from scheduled_task_orchestration where task_id = ${subject.id}::uuid`;
  }, 60_000);
});
