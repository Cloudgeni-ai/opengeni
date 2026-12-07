import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import { scheduledActionWorkflowId, scheduleMatchingTimes } from "@opengeni/core";
import {
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  deleteScheduledTask,
  updateScheduledTask,
  type DbClient,
} from "@opengeni/db";
import {
  ORCHESTRATOR_JOB_QUEUES,
  OrchestratorJobs,
  orchestratorJobsSchema,
  orchestratorPgBossOptions,
  PgBoss,
} from "@opengeni/db/orchestrator-jobs";
import {
  claimDueScheduledTaskFires,
  databaseClockMs,
  readScheduledTaskOrchestration,
  scheduledTaskOrchestrationRoutinesGranted,
  withScheduledTaskScope,
} from "@opengeni/db/orchestrator-schedules";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  createScheduledTaskSynchronizer,
  type ScheduledTaskSynchronizer,
} from "../src/orchestrator/scheduled-task-sync";

// The API's schedule synchronizer with the Postgres orchestrator as the only
// engine, on PostgreSQL with real pg-boss jobs (docs/postgres-orchestrator.md §2.4).

const SCHEMA = "og_sync";
const QUEUE = ORCHESTRATOR_JOB_QUEUES.control;
const MINUTE = 60_000;

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let boss: PgBoss | null = null;
let jobs: OrchestratorJobs | null = null;
let sync: ScheduledTaskSynchronizer | null = null;
let scope: { accountId: string; workspaceId: string; subjectId: string };

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("scheduled-task-sync", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: SCHEMA });
  // The API's send-only options, with the two values the base commit sets
  // outside pg-boss 12's limits corrected as W2's later revision does.
  const { warningQueueSize: _warningQueueSize, ...options } = orchestratorPgBossOptions({
    db: client.db,
    dbSchema: SCHEMA,
    role: "api",
  }) as ConstructorParameters<typeof PgBoss>[0] & { warningQueueSize?: number };
  boss = new PgBoss({ ...options, cronMonitorIntervalSeconds: 30 });
  await boss.start();
  jobs = new OrchestratorJobs(boss, client.db, { dbSchema: SCHEMA });
  sync = createScheduledTaskSynchronizer({
    engines: { primary: "postgres", temporal: false, postgres: true },
    temporalSynchronizer: unusedTemporal,
    db: client.db,
    jobs,
  });
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Postgres schedule sync",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Postgres schedule sync",
    subjectId: crypto.randomUUID(),
  });
  scope = access.workspaceGrants[0]!;
}, 300_000);

afterAll(async () => {
  await boss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  await client?.close();
  await shared?.release();
}, 120_000);

const unusedTemporal: ScheduledTaskSynchronizer = {
  sync: async () => {
    throw new Error("The Temporal synchronizer must not run with only the Postgres engine");
  },
  remove: async () => {
    throw new Error("The Temporal synchronizer must not run with only the Postgres engine");
  },
};

async function task(
  schedule: ScheduledTask["schedule"] = { type: "interval", everySeconds: 60 },
  overlapPolicy: ScheduledTask["overlapPolicy"] = "allow_concurrent",
): Promise<ScheduledTask> {
  return await createScheduledTask(client!.db, {
    ...scope,
    name: "Synchronized review",
    status: "active",
    schedule,
    temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy,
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

async function fired(of: ScheduledTask): Promise<string[]> {
  const rows = await shared!.admin.unsafe<{ key: string }[]>(
    `select singleton_key as key from ${orchestratorJobsSchema(SCHEMA)}.job
     where name = $1 and singleton_key like $2 order by singleton_key`,
    [QUEUE, `${of.temporalScheduleId}-workflow-%`],
  );
  return rows.map((entry) => entry.key);
}

/** As if the row last processed `ms` before now (the API was idle that long). */
async function rewind(of: ScheduledTask, ms: number) {
  await shared!.admin`
    update scheduled_task_orchestration
    set processed_through = processed_through - ${ms} * interval '1 millisecond',
        spec_updated_at = spec_updated_at - ${ms} * interval '1 millisecond'
    where task_id = ${of.id}::uuid`;
}

describe("Postgres schedule synchronizer", () => {
  test("with only the Temporal engine the factory returns the Temporal synchronizer itself", () => {
    const temporal = { sync: async () => undefined, remove: async () => undefined };
    expect(
      createScheduledTaskSynchronizer({
        engines: { primary: "temporal", temporal: true, postgres: false },
        temporalSynchronizer: temporal,
        db: null as never,
      }),
    ).toBe(temporal);
  });

  test("create applies the task's schedule as of now and fires nothing already past", async () => {
    if (!client) return;
    const created = await task();
    const before = await databaseClockMs(client.db);
    await sync!.sync(created);
    const applied = await row(created);
    expect(applied).toMatchObject({
      backend: "postgres",
      temporalScheduleId: created.temporalScheduleId,
      appliedSchedule: created.schedule,
      overlapPolicy: "allow_all",
      paused: false,
      bufferedFireAtMs: null,
      remainingActions: null,
      handover: null,
    });
    expect(applied!.processedThroughMs).toBeGreaterThanOrEqual(before);
    expect(applied!.specUpdatedAtMs).toBe(applied!.processedThroughMs);
    expect(applied!.nextFireAtMs).toBe(
      Math.floor(applied!.processedThroughMs / MINUTE) * MINUTE + MINUTE,
    );
    expect(await fired(created)).toEqual([]);
  });

  test("an update first fires what is due under the old schedule, then applies the new one", async () => {
    if (!client) return;
    const subject = await task();
    await sync!.sync(subject);
    await rewind(subject, 3 * MINUTE);
    const rewound = await row(subject);
    await updateScheduledTask(client.db, scope.workspaceId, subject.id, {
      schedule: { type: "calendar", timeZone: "Europe/Oslo", hour: 9, minute: 30 },
    });
    await sync!.sync(subject);
    const updated = await row(subject);
    const due = scheduleMatchingTimes(
      subject.schedule,
      rewound!.processedThroughMs,
      updated!.specUpdatedAtMs,
    );
    expect(due.length).toBeGreaterThanOrEqual(3);
    expect(await fired(subject)).toEqual(
      due.map((time) => scheduledActionWorkflowId(subject.temporalScheduleId, time)).sort(),
    );
    expect(updated!.appliedSchedule).toEqual({
      type: "calendar",
      timeZone: "Europe/Oslo",
      hour: 9,
      minute: 30,
    });
    expect(updated!.specUpdatedAtMs).toBeGreaterThan(rewound!.specUpdatedAtMs);
    const next = scheduleMatchingTimes(
      updated!.appliedSchedule,
      updated!.processedThroughMs,
      Number.MAX_SAFE_INTEGER,
      1,
    )[0];
    expect(updated!.nextFireAtMs).toBe(next!);
  });

  test("pause stops firing and drops the times it covered; resume fires only later times", async () => {
    if (!client) return;
    const subject = await task();
    await sync!.sync(subject);
    await updateScheduledTask(client.db, scope.workspaceId, subject.id, { status: "paused" });
    await sync!.sync(subject);
    const paused = await row(subject);
    expect(paused!.paused).toBe(true);
    expect(paused!.nextFireAtMs).toBeNull();
    await rewind(subject, 5 * MINUTE);
    await updateScheduledTask(client.db, scope.workspaceId, subject.id, { status: "active" });
    await sync!.sync(subject);
    const resumed = await row(subject);
    expect(resumed!.paused).toBe(false);
    expect(await fired(subject)).toEqual([]);
    expect(resumed!.nextFireAtMs).toBeGreaterThan(resumed!.processedThroughMs);
  });

  test("a run-once task keeps one remaining action until it fires", async () => {
    if (!client) return;
    const runAt = new Date((await databaseClockMs(client.db)) + 10 * MINUTE).toISOString();
    const subject = await task({ type: "once", runAt }, "skip");
    await sync!.sync(subject);
    const applied = await row(subject);
    expect(applied!.remainingActions).toBe(1);
    expect(applied!.overlapPolicy).toBe("skip");
    expect(applied!.nextFireAtMs).toBe(Math.floor(Date.parse(runAt) / 1_000) * 1_000);
  });

  test("delete and a switch to manual remove the row; remove() needs nothing else", async () => {
    if (!client) return;
    const deleted = await task();
    const manual = await task();
    await sync!.sync(deleted);
    await sync!.sync(manual);
    await deleteScheduledTask(client.db, scope.workspaceId, deleted.id);
    await sync!.sync(deleted);
    await sync!.remove(deleted.temporalScheduleId);
    expect(await row(deleted)).toBeNull();
    await updateScheduledTask(client.db, scope.workspaceId, manual.id, {
      schedule: { type: "manual" },
    });
    await sync!.sync(manual);
    expect(await row(manual)).toBeNull();
  });

  test("a failed sync reaches onFailure under the lock and throws its receipt after commit", async () => {
    if (!client) return;
    const subject = await task();
    const settled: unknown[] = [];
    // A replica holding an obsolete identity: the sync refuses it.
    await sync!.sync(
      { ...subject, temporalScheduleId: `${subject.temporalScheduleId}-old` },
      async (_tx, error) => {
        settled.push(error);
        return null;
      },
    );
    expect(String(settled[0])).toContain("Temporal identity changed");
    await expect(
      sync!.sync(
        { ...subject, temporalScheduleId: `${subject.temporalScheduleId}-old` },
        async () => new Error("receipt"),
      ),
    ).rejects.toThrow("receipt");
    expect(await row(subject)).toBeNull();
  });

  // Review proof (pgorch/review-security): migration 1875 creates the tick's
  // cross-workspace claim without runtime EXECUTE, yet the synchronizer still
  // makes the task Postgres-owned. Nothing on this release can then fire it:
  // the tick only logs once and idles. A schedule the synchronizer hands to
  // Postgres must be one the tick can claim.
  test("a schedule the synchronizer makes Postgres-owned is one the tick can claim", async () => {
    if (!client) return;
    const created = await task();
    await sync!.sync(created);
    const applied = await row(created);
    if (applied?.backend !== "postgres") return;
    const claimable = await claimDueScheduledTaskFires(client.db, {
      limit: 1,
      leaseSeconds: 5,
    }).then(
      () => true,
      (error: unknown) => String(error),
    );
    expect({
      granted: await scheduledTaskOrchestrationRoutinesGranted(client.db),
      claimable,
    }).toEqual({ granted: true, claimable: true });
  });
});
