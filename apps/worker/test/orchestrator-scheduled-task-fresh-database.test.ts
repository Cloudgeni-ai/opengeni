import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import { scheduledActionWorkflowId, scheduleMatchingTimes } from "@opengeni/core";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import {
  ORCHESTRATOR_JOB_QUEUES,
  OrchestratorJobs,
  orchestratorJobsSchema,
  orchestratorPgBossOptions,
  PgBoss,
} from "@opengeni/db/orchestrator-jobs";
import {
  readScheduledTaskOrchestration,
  withScheduledTaskScope,
} from "@opengeni/db/orchestrator-schedules";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  Client,
  Connection,
  ScheduleNotFoundError,
  WorkflowNotFoundError,
} from "@temporalio/client";
import { temporalOverlapPolicy, temporalScheduleSpec } from "../../api/src/index";
import { runScheduledTaskHandoverSweep } from "../../api/src/orchestrator/scheduled-task-handover";
import { createScheduledTaskSynchronizer } from "../../api/src/orchestrator/scheduled-task-sync";
import {
  createTemporalSchedulePort,
  type ScheduledTaskTemporalPort,
} from "../../api/src/orchestrator/scheduled-task-temporal-port";
import { runScheduledTaskTick } from "../src/orchestrator/schedules";

// User schedules on the Postgres orchestrator on a database exactly as this
// release's migrations and provisioning leave it: the restricted runtime
// role, and no GRANT anywhere in this file. (This started as the rollout
// review's proof that schedules handed to Postgres could never fire while
// the tick's claim was a withheld SECURITY DEFINER routine; the claim now
// reads the content-free claims table, so it needs no extra grant.)
// - Postgres-only: a synced schedule is Postgres-owned and the tick fires it.
// - Transitional (needs OPENGENI_TEST_TEMPORAL_ADDRESS): a task Temporal owns,
//   with the API's schedule memo and no orchestration row, is found by the
//   handover sweep, moved, and then fired by the tick, with every nominal
//   time started exactly once across both engines.

const SCHEMA = "og_fresh_sched";
const QUEUE = ORCHESTRATOR_JOB_QUEUES.control;
const TASK_QUEUE = `fresh-schedules-${crypto.randomUUID()}`;
const temporalAddress = process.env.OPENGENI_TEST_TEMPORAL_ADDRESS;

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let boss: PgBoss | null = null;
let jobs: OrchestratorJobs | null = null;
let connection: Connection | null = null;
let temporal: Client | null = null;
let scope: { accountId: string; workspaceId: string; subjectId: string };

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("fresh-database-schedules", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: SCHEMA });
  boss = new PgBoss(orchestratorPgBossOptions({ db: client.db, dbSchema: SCHEMA, role: "api" }));
  await boss.start();
  jobs = new OrchestratorJobs(boss, client.db, { dbSchema: SCHEMA });
  if (temporalAddress) {
    connection = await Connection.connect({ address: temporalAddress });
    temporal = new Client({ connection, namespace: "default" });
  }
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
  await boss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  await connection?.close();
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
    `select singleton_key as key from ${orchestratorJobsSchema(SCHEMA)}.job
     where name = $1 and singleton_key like $2`,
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

  test("transitional: the sweep hands a Temporal-owned task over and the tick fires it, each time once", async () => {
    if (!client || !jobs || !temporal) return;
    const subject = await task(2);
    const scheduleId = subject.temporalScheduleId;
    // The API's Temporal Schedule (apps/api/src/index.ts temporalScheduleOptions), memo included.
    await temporal.schedule.create({
      scheduleId,
      spec: temporalScheduleSpec(subject.schedule),
      action: {
        type: "startWorkflow",
        workflowType: "scheduledTaskFireWorkflow",
        taskQueue: TASK_QUEUE,
        args: [
          {
            accountId: subject.accountId,
            workspaceId: subject.workspaceId,
            taskId: subject.id,
            triggerType: "scheduled",
          },
        ],
      },
      policies: {
        overlap: temporalOverlapPolicy(subject.overlapPolicy),
        catchupWindow: "24h",
        pauseOnFailure: false,
      },
      memo: {
        accountId: subject.accountId,
        workspaceId: subject.workspaceId,
        scheduledTaskId: subject.id,
        name: subject.name,
      },
    });
    const createdAtMs = (
      await temporal.schedule.getHandle(scheduleId).describe()
    ).info.createdAt.getTime();
    const port: ScheduledTaskTemporalPort = createTemporalSchedulePort({
      schedule: temporal.schedule,
      withDeadline: (deadline, work) => temporal!.withDeadline(deadline, work),
      upsert: async () => {
        throw new Error("The sweep only moves to Postgres here");
      },
      remove: async (id) => {
        try {
          await temporal!.schedule.getHandle(id).delete();
        } catch (error) {
          if (!(error instanceof ScheduleNotFoundError)) throw error;
        }
      },
    });
    expect(await row(subject)).toBeNull();
    // Temporal lists schedules from eventually consistent visibility.
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const swept = await runScheduledTaskHandoverSweep({
        db: client.db,
        jobs,
        temporal: port,
        primary: "postgres",
      });
      expect(swept.failed).toBe(0);
      const moved = await row(subject);
      if (moved?.backend === "postgres" && moved.handover === null) break;
      await Bun.sleep(500);
    }
    expect(await row(subject)).toMatchObject({ backend: "postgres", handover: null });
    expect(await port.describe(scheduleId)).toBeNull();

    await tickFor(5_000);
    const endMs = Date.now() - 1_000;
    const postgres = await postgresFired(subject);
    const entries: Array<{ time: string; temporal: boolean; postgres: boolean }> = [];
    for (const time of scheduleMatchingTimes(subject.schedule, createdAtMs, endMs)) {
      const id = scheduledActionWorkflowId(scheduleId, time);
      let started = true;
      try {
        await temporal.workflow.getHandle(id).describe();
      } catch (error) {
        if (!(error instanceof WorkflowNotFoundError)) throw error;
        started = false;
      }
      entries.push({
        time: new Date(time).toISOString(),
        temporal: started,
        postgres: postgres.has(id),
      });
    }
    expect(entries.filter((entry) => entry.postgres).length).toBeGreaterThanOrEqual(1);
    expect(entries.filter((entry) => entry.temporal && entry.postgres)).toEqual([]);
    expect(entries.filter((entry) => !entry.temporal && !entry.postgres)).toEqual([]);

    for (const entry of entries.filter((candidate) => candidate.temporal)) {
      const id = scheduledActionWorkflowId(scheduleId, Date.parse(entry.time));
      await temporal.workflow
        .getHandle(id)
        .terminate("test: the fire ended")
        .catch(() => undefined);
    }
    await shared!
      .admin`update scheduled_tasks set status = 'paused', deleted_at = now() where id = ${subject.id}::uuid`;
    await shared!
      .admin`delete from scheduled_task_orchestration where task_id = ${subject.id}::uuid`;
  }, 120_000);
});
