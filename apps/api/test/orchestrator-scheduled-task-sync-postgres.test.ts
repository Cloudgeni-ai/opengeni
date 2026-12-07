import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import { scheduledActionWorkflowId, scheduleMatchingTimes } from "@opengeni/core";
import { advanceScheduledTaskFires } from "@opengeni/core/orchestrator-schedules";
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
  lockScheduledTaskOrchestration,
  readScheduledTaskOrchestration,
  saveScheduledTaskOrchestration,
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
import { runScheduledTaskHandoverSweep } from "../src/orchestrator/scheduled-task-handover";
import {
  processTemporalScheduleCleanupClaims,
  scheduleCleanupDeleteInput,
  scheduledTaskRemovalOf,
} from "../src/temporal-schedule-cleanup";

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
  // The API's send-only options.
  boss = new PgBoss(orchestratorPgBossOptions({ db: client.db, dbSchema: SCHEMA, role: "api" }));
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

/** One tick of the task's row (claim aside), as the worker's tick advances it. */
async function tick(of: ScheduledTask) {
  await withScheduledTaskScope(client!.db, of, async (tx) => {
    const locked = await lockScheduledTaskOrchestration(tx, of.id);
    if (!locked || locked.backend !== "postgres") return;
    const advanced = await advanceScheduledTaskFires({
      tx,
      jobs: jobs!,
      row: locked,
      nowMs: await databaseClockMs(tx),
    });
    await saveScheduledTaskOrchestration(tx, advanced.row);
  });
}

/**
 * Delete the task the way the API does: tombstone it, then settle its
 * cleanup claim through the workflow client's `deleteScheduledTaskSchedule`
 * (no sync of the task afterwards).
 */
async function deleteLikeTheApi(of: ScheduledTask) {
  const deleted = await deleteScheduledTask(client!.db, scope.workspaceId, of.id);
  expect(deleted.cleanup).not.toBeNull();
  const settled = await processTemporalScheduleCleanupClaims(
    {
      db: client!.db,
      deleteSchedule: async (temporalScheduleId, claim) => {
        const input = scheduleCleanupDeleteInput(temporalScheduleId, claim);
        await sync!.remove(input.temporalScheduleId, scheduledTaskRemovalOf(input));
      },
    },
    [deleted.cleanup!],
  );
  expect(settled).toMatchObject({ claimed: 1, deleted: 1, failed: 0 });
}

async function claimsRows(ids: string[]): Promise<number> {
  const [found] = await shared!.admin<{ n: number }[]>`
    select count(*)::int as n from scheduled_task_orchestration_claims
    where task_id = any(${ids}::uuid[])`;
  return found!.n;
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

  // Review finding (P2): a task without a next fire is never claimed by the
  // tick, so its row must go with the deletion itself.
  test("deleting a paused, a finished run-once or a past-end task drops its rows", async () => {
    if (!client) return;
    const paused = await task();
    await sync!.sync(paused);
    await updateScheduledTask(client.db, scope.workspaceId, paused.id, { status: "paused" });
    await sync!.sync(paused);
    expect((await row(paused))!).toMatchObject({ paused: true, nextFireAtMs: null });

    const runAt = new Date((await databaseClockMs(client.db)) + 1_500).toISOString();
    const once = await task({ type: "once", runAt }, "skip");
    await sync!.sync(once);
    await Bun.sleep(2_500);
    await tick(once);
    expect((await row(once))!).toMatchObject({ remainingActions: 0, nextFireAtMs: null });
    expect(await fired(once)).toHaveLength(1);

    const nowMs = await databaseClockMs(client.db);
    const ended = await task({
      type: "interval",
      everySeconds: 60,
      startAt: new Date(nowMs - 10 * MINUTE).toISOString(),
      endAt: new Date(nowMs - MINUTE).toISOString(),
    });
    await sync!.sync(ended);
    expect((await row(ended))!.nextFireAtMs).toBeNull();

    const subjects = [paused, once, ended];
    expect(await claimsRows(subjects.map((subject) => subject.id))).toBe(3);
    for (const subject of subjects) await deleteLikeTheApi(subject);
    for (const subject of subjects) expect(await row(subject)).toBeNull();
    expect(await claimsRows(subjects.map((subject) => subject.id))).toBe(0);
  });

  test("remove() leaves a live task's row, and a row under another schedule id", async () => {
    if (!client) return;
    const live = await task();
    await sync!.sync(live);
    await sync!.remove(live.temporalScheduleId, {
      workspaceId: scope.workspaceId,
      taskId: live.id,
    });
    expect((await row(live))?.backend).toBe("postgres");
    await deleteScheduledTask(client.db, scope.workspaceId, live.id);
    await sync!.remove(`${live.temporalScheduleId}-other`, {
      workspaceId: scope.workspaceId,
      taskId: live.id,
    });
    expect(await row(live)).not.toBeNull();
    await sync!.remove(live.temporalScheduleId, {
      workspaceId: scope.workspaceId,
      taskId: live.id,
    });
    expect(await row(live)).toBeNull();
  });

  test("the sweep drops a deleted task's row that the other backend owns", async () => {
    if (!client) return;
    const subject = await task();
    await sync!.sync(subject);
    // As a rollback would leave it: recorded as Temporal's, then deleted by a
    // replica that only removed the Temporal Schedule.
    await shared!.admin`
      update scheduled_task_orchestration set backend = 'temporal' where task_id = ${subject.id}::uuid`;
    await shared!.admin`
      update scheduled_task_orchestration_claims set backend = 'temporal', next_fire_at = null
      where task_id = ${subject.id}::uuid`;
    await deleteScheduledTask(client.db, scope.workspaceId, subject.id);
    expect(await claimsRows([subject.id])).toBe(1);
    const swept = await runScheduledTaskHandoverSweep({
      db: client.db,
      jobs: jobs!,
      temporal: null,
      primary: "postgres",
    });
    expect(swept.failed).toBe(0);
    expect(swept.settled).toBeGreaterThanOrEqual(1);
    expect(await claimsRows([subject.id])).toBe(0);
    expect(await row(subject)).toBeNull();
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

  // Review proof (pgorch/review-security): a schedule the synchronizer hands
  // to Postgres must be one the tick can claim on a database exactly as the
  // migrations and provisioning leave it (no GRANT anywhere in this file).
  test("a schedule the synchronizer makes Postgres-owned is one the tick can claim", async () => {
    if (!client) return;
    const created = await task();
    await sync!.sync(created);
    expect((await row(created))?.backend).toBe("postgres");
    await shared!.admin`
      update scheduled_task_orchestration_claims
      set next_fire_at = now() - interval '1 second', claim_until = null
      where task_id = ${created.id}::uuid`;
    const claimed = await claimDueScheduledTaskFires(client.db, { limit: 500, leaseSeconds: 5 });
    expect(claimed.map((ref) => ref.taskId)).toContain(created.id);
  });
});
