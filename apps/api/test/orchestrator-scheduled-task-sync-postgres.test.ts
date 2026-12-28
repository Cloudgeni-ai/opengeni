import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import {
  createValidatedScheduledTask,
  ScheduledTaskScheduleRejectedError,
  ScheduledTaskSyncError,
  syncCreatedScheduledTask,
  syncUpdatedScheduledTask,
  type SessionWorkflowClient,
} from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CreateScheduledTaskRequest, type ScheduledTask } from "@opengeni/contracts";
import { scheduledActionWorkflowId, scheduleMatchingTimes } from "@opengeni/orchestrator/testing";
import { advanceScheduledTaskFires } from "@opengeni/orchestrator/testing";
import {
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  deleteScheduledTask,
  getScheduledTask,
  updateScheduledTask,
  type DbClient,
} from "@opengeni/db";
import { recordOrchestratorPostgresPrimarySeen } from "@opengeni/orchestrator/testing";
import { ORCHESTRATOR_JOB_QUEUES, OrchestratorJobs, PgBoss } from "@opengeni/orchestrator/jobs";
import { orchestratorJobsSchema, orchestratorPgBossOptions } from "@opengeni/orchestrator/testing";
import {
  claimDueScheduledTaskFires,
  databaseClockMs,
  lockScheduledTaskOrchestration,
  readScheduledTaskOrchestration,
  saveScheduledTaskOrchestration,
  withScheduledTaskScope,
} from "@opengeni/orchestrator/testing";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  createScheduledTaskSynchronizer,
  ScheduledTaskHandoverPendingError,
  ScheduledTaskScheduleSpecInvalidError,
  type ScheduledTaskSynchronizer,
} from "@opengeni/orchestrator/schedules";
import { runScheduledTaskHandoverSweep } from "@opengeni/orchestrator/testing";
import { startScheduledTaskHandoverSweep } from "@opengeni/orchestrator/schedules";
import type { ScheduledTaskTemporalPort } from "@opengeni/orchestrator/schedules";
import type { TemporalScheduledTaskSchedule } from "@opengeni/orchestrator/testing";
import { testSettings } from "@opengeni/testing/settings";
import { ServiceError } from "@temporalio/client";
import { orchestratedScheduleWriteFailure } from "../src/orchestrator/workflow-client";
import { reconcileExhaustedScheduledTasks } from "../src/scheduled-task-lifecycle";
import {
  processTemporalScheduleCleanupClaims,
  scheduleCleanupDeleteInput,
  scheduledTaskRemovalOf,
} from "../src/temporal-schedule-cleanup";
import { readScheduledTaskClockRevision } from "../../../packages/db/test/helpers/scheduled-task-rows";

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
  jobs = new OrchestratorJobs(boss, client.db, {
    dbSchema: SCHEMA,
    workflows: ORCHESTRATOR_WORKFLOWS,
  });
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

/** A task created through the product's create lane (HTTP, MCP and packages share it). */
async function createdThroughTheApi(): Promise<ScheduledTask> {
  return await createValidatedScheduledTask({
    settings: testSettings({ sandboxBackend: "none" }),
    db: client!.db,
    objectStorage: null,
    grant: {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      subjectId: scope.subjectId,
      subjectLabel: "Schedule owner",
      principalKind: "human_session",
      permissions: ["workspace:read", "scheduled_tasks:manage", "scheduled_tasks:run"],
      metadata: {},
    },
    toolsProvided: false,
    payload: CreateScheduledTaskRequest.parse({
      name: "Created review",
      schedule: { type: "interval", everySeconds: 60 },
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      agentConfig: { prompt: "Review activity" },
    }),
  });
}

function workflowClientFor(synchronizer: ScheduledTaskSynchronizer): SessionWorkflowClient {
  return {
    syncScheduledTask: async ({ task: saved, onFailure }) => synchronizer.sync(saved, onFailure),
  } as SessionWorkflowClient;
}

async function outboxEntries(taskId: string): Promise<number> {
  const [found] = await shared!.admin<{ n: number }[]>`
    select count(*)::int as n from scheduled_task_schedule_outbox where task_id = ${taskId}::uuid`;
  return found!.n;
}

/** What the Temporal SDK throws when an RPC fails with a gRPC status. */
function temporalRpcFailure(rpc: string, code: number) {
  const status = Object.assign(new Error(`${code} status: synthetic`), {
    code,
    details: "synthetic",
    metadata: {},
  });
  return new ServiceError(`Failed to ${rpc} schedule`, { cause: status });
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
/** The engine's fire pass on the task's row, at the database's time or at `atMs`. */
async function tick(of: ScheduledTask, atMs?: number) {
  await withScheduledTaskScope(client!.db, of, async (tx) => {
    const locked = await lockScheduledTaskOrchestration(tx, of.id);
    if (!locked || locked.backend !== "postgres") return;
    const advanced = await advanceScheduledTaskFires({
      tx,
      jobs: jobs!,
      row: locked,
      nowMs: atMs ?? (await databaseClockMs(tx)),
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

/** An in-memory Temporal Schedule port, for the handover's moves to Temporal. */
function fakeTemporalPort(
  options: {
    upsert?: (task: ScheduledTask) => Promise<void>;
    list?: () => Promise<TemporalScheduledTaskSchedule[]>;
  } = {},
) {
  const schedules = new Map<string, { createdAtMs: number; paused: boolean }>();
  const upserts: string[] = [];
  const port: ScheduledTaskTemporalPort = {
    withDeadline: async (_deadline, work) => await work(),
    upsert: async (latest) => {
      await options.upsert?.(latest);
      upserts.push(latest.id);
      schedules.set(latest.temporalScheduleId, {
        createdAtMs: schedules.get(latest.temporalScheduleId)?.createdAtMs ?? Date.now(),
        paused: latest.status === "paused",
      });
    },
    remove: async (temporalScheduleId) => {
      schedules.delete(temporalScheduleId);
    },
    describe: async (temporalScheduleId) => {
      const schedule = schedules.get(temporalScheduleId);
      if (!schedule) return null;
      return {
        paused: schedule.paused,
        note: null,
        remainingActions: null,
        runningActions: 0,
        lastActionScheduledMs: null,
        nextActionMs: null,
        createdAtMs: schedule.createdAtMs,
        lastUpdatedAtMs: null,
      };
    },
    pause: async () => undefined,
    backfill: async () => undefined,
    listScheduledTaskSchedules: async () => (await options.list?.()) ?? [],
  };
  return { port, upserts };
}

/** When a Postgres-primary sweep last refreshed its precedence (ms), or null. */
async function postgresPrimarySeenAtMs(): Promise<number | null> {
  const [found] = await shared!.admin<{ ms: number | null }[]>`
    select (extract(epoch from postgres_primary_seen_at) * 1000)::float8 as ms
    from orchestrator_cutover_marker`;
  return found?.ms ?? null;
}

async function setPostgresPrimarySeenAgo(interval: string | null) {
  await shared!.admin.unsafe(
    `insert into orchestrator_cutover_marker as m (singleton, postgres_primary_seen_at)
     values (true, ${interval === null ? "null" : "now() - $1::interval"})
     on conflict (singleton) do update set postgres_primary_seen_at = excluded.postgres_primary_seen_at`,
    interval === null ? [] : [interval],
  );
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
    // Only a minute that began while this test ran may have fired; none normally does.
    const dueDuringTest = scheduleMatchingTimes(
      created.schedule,
      before,
      applied!.processedThroughMs,
    ).map((time) => scheduledActionWorkflowId(created.temporalScheduleId, time));
    expect(dueDuringTest).toEqual(expect.arrayContaining(await fired(created)));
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
    // The applied schedule carries the clock revision of the edit it applies;
    // fires of the old schedule computed before that kept the old one.
    const clockRevision = await readScheduledTaskClockRevision(client.db, {
      workspaceId: scope.workspaceId,
      taskId: subject.id,
    });
    expect(clockRevision).toBeGreaterThan(rewound!.appliedClockRevision);
    expect(updated!.appliedClockRevision).toBe(clockRevision);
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
    // A minute that came due between the create and the pause fired while
    // the task was still active; only fires after the pause count here.
    const firedBeforePause = await fired(subject);
    await rewind(subject, 5 * MINUTE);
    await updateScheduledTask(client.db, scope.workspaceId, subject.id, { status: "active" });
    await sync!.sync(subject);
    const resumed = await row(subject);
    expect(resumed!.paused).toBe(false);
    expect(await fired(subject)).toEqual(firedBeforePause);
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
    // The pass a second after its time, without waiting for it.
    await tick(once, Date.parse(runAt) + 1_000);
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

  test("a create registers its orchestration row and settles its registration entry", async () => {
    if (!client) return;
    const created = await createdThroughTheApi();
    expect(await outboxEntries(created.id)).toBe(1);
    expect(
      await syncCreatedScheduledTask({
        db: client.db,
        workflowClient: workflowClientFor(sync!),
        task: created,
      }),
    ).toEqual({ schedule: "synced" });
    expect(await row(created)).toMatchObject({ backend: "postgres", handover: null });
    expect(await outboxEntries(created.id)).toBe(0);
  });

  test("a create whose request never registered its schedule gets its orchestration row from the pump", async () => {
    if (!client) return;
    const created = await createdThroughTheApi();
    // The request stopped after the row committed (a lost answer, a stopped
    // process): no orchestration row, so no tick would ever fire the task.
    expect(await row(created)).toBeNull();
    await shared!.admin`
      update scheduled_task_schedule_outbox set next_attempt_at = now() where task_id = ${created.id}::uuid`;
    await reconcileExhaustedScheduledTasks({
      db: client.db,
      sync: (pending) => sync!.sync(pending),
    });
    const registered = await row(created);
    expect(registered).toMatchObject({
      backend: "postgres",
      appliedSchedule: created.schedule,
      handover: null,
    });
    expect(registered!.nextFireAtMs).not.toBeNull();
    expect(await outboxEntries(created.id)).toBe(0);
    // A retried sync of the same create converges on the same single row.
    await syncCreatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(sync!),
      task: created,
    });
    expect(await claimsRows([created.id])).toBe(1);
    expect((await row(created))?.backend).toBe("postgres");
  });

  test("a schedule the Postgres engine can't compute is rejected: kept, parked, registered once fixed", async () => {
    if (!client) return;
    const mapped = createScheduledTaskSynchronizer({
      engines: { primary: "postgres", temporal: false, postgres: true },
      temporalSynchronizer: unusedTemporal,
      db: client.db,
      jobs: jobs!,
      schedulerError: (error) =>
        orchestratedScheduleWriteFailure(
          error,
          ScheduledTaskHandoverPendingError,
          ScheduledTaskScheduleSpecInvalidError,
        ),
    });
    // Saved before the time zone check existed.
    const saved = await task({ type: "calendar", timeZone: "Europe/Osol", hour: 9, minute: 0 });
    const failures: unknown[] = [];
    const synced = await syncCreatedScheduledTask({
      db: client.db,
      workflowClient: {
        syncScheduledTask: async ({ task: current, onFailure }) =>
          mapped.sync(current, async (tx, error) => {
            failures.push(error);
            return await onFailure!(tx, error);
          }),
      } as SessionWorkflowClient,
      task: saved,
      keepOnFailure: true,
    });
    expect(synced).toEqual({ schedule: "failed" });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toBeInstanceOf(ScheduledTaskScheduleRejectedError);
    expect(await getScheduledTask(client.db, scope.workspaceId, saved.id)).toEqual(saved);
    expect(await row(saved)).toBeNull();
    expect(await outboxEntries(saved.id)).toBe(1);

    // Fixed: queued again at once, and the pump registers it.
    await updateScheduledTask(client.db, scope.workspaceId, saved.id, {
      schedule: { type: "calendar", timeZone: "Europe/Oslo", hour: 9, minute: 0 },
    });
    for (let pass = 0; pass < 3 && (await outboxEntries(saved.id)) > 0; pass += 1) {
      await reconcileExhaustedScheduledTasks({
        db: client.db,
        sync: (pending) => mapped.sync(pending),
      });
    }
    expect(await outboxEntries(saved.id)).toBe(0);
    expect(await row(saved)).toMatchObject({ backend: "postgres", handover: null });
  });

  test("a stale rejection never parks the entry of a corrected schedule saved meanwhile", async () => {
    if (!client) return;
    const mapped = createScheduledTaskSynchronizer({
      engines: { primary: "postgres", temporal: false, postgres: true },
      temporalSynchronizer: unusedTemporal,
      db: client.db,
      jobs: jobs!,
      schedulerError: (error) =>
        orchestratedScheduleWriteFailure(
          error,
          ScheduledTaskHandoverPendingError,
          ScheduledTaskScheduleSpecInvalidError,
        ),
    });
    const broken = { type: "calendar", timeZone: "Europe/Osol", hour: 9, minute: 0 } as const;
    // Saved before the time zone check existed.
    const saved = await task(broken);
    const renamed = await updateScheduledTask(client.db, scope.workspaceId, saved.id, {
      name: "Renamed review",
    });
    const entry = async () => {
      const [found] = await shared!.admin<
        { id: string; next_attempt_at: Date; rejected: boolean; due: boolean }[]
      >`
        select id::text, next_attempt_at, (rejected_entry_id is not distinct from id) as rejected,
          next_attempt_at <= now() as due
        from scheduled_task_schedule_outbox where task_id = ${saved.id}::uuid`;
      return found ?? null;
    };
    let fixed: Awaited<ReturnType<typeof entry>> = null;
    const synced = await syncUpdatedScheduledTask({
      db: client.db,
      workflowClient: {
        syncScheduledTask: async ({ task: current, onFailure }) =>
          mapped.sync(current, async (tx, error) => {
            // The fix commits after the engine judged the rename's schedule,
            // before the rename's result is recorded.
            await updateScheduledTask(client!.db, scope.workspaceId, saved.id, {
              schedule: { ...broken, timeZone: "Europe/Oslo" },
            });
            fixed = await entry();
            return await onFailure!(tx, error);
          }),
      } as SessionWorkflowClient,
      previous: { task: saved },
      task: renamed,
    });
    expect(synced).toEqual({ schedule: "pending" });
    expect(fixed).not.toBeNull();
    expect(await entry()).toEqual(fixed);
    expect(fixed!.rejected).toBe(false);
    expect(fixed!.due).toBe(true);
    // The pump registers the fix at once.
    for (let pass = 0; pass < 3 && (await outboxEntries(saved.id)) > 0; pass += 1) {
      await reconcileExhaustedScheduledTasks({
        db: client.db,
        sync: (pending) => mapped.sync(pending),
      });
    }
    expect(await outboxEntries(saved.id)).toBe(0);
    expect(await row(saved)).toMatchObject({ backend: "postgres", handover: null });
  });

  test("a transitional create that Temporal refuses for a limit fails clearly and leaves nothing", async () => {
    if (!client) return;
    const { port } = fakeTemporalPort();
    const refusing = createScheduledTaskSynchronizer({
      engines: { primary: "postgres", temporal: true, postgres: true },
      temporalSynchronizer: unusedTemporal,
      db: client.db,
      jobs: jobs!,
      temporal: {
        ...port,
        // RESOURCE_EXHAUSTED: Temporal answered and applied nothing.
        describe: async () => {
          throw temporalRpcFailure("describe", 8);
        },
      },
      schedulerError: (error) =>
        orchestratedScheduleWriteFailure(error, ScheduledTaskHandoverPendingError),
    });
    const created = await createdThroughTheApi();
    const error = await syncCreatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(refusing),
      task: created,
    }).then(
      (result) => result,
      (rejected: unknown) => rejected,
    );
    expect(error).toBeInstanceOf(ScheduledTaskSyncError);
    expect(error).toMatchObject({ persistenceRestored: true, reason: "scheduler_refused" });
    expect(await getScheduledTask(client.db, scope.workspaceId, created.id)).toBeNull();
    expect(await row(created)).toBeNull();
    expect(await outboxEntries(created.id)).toBe(0);
  });

  test("a transitional pause that Temporal refuses for a limit stays paused and is reconciled", async () => {
    if (!client) return;
    const { port } = fakeTemporalPort();
    let refuse = false;
    const transitional = createScheduledTaskSynchronizer({
      engines: { primary: "postgres", temporal: true, postgres: true },
      temporalSynchronizer: unusedTemporal,
      db: client.db,
      jobs: jobs!,
      temporal: {
        ...port,
        // RESOURCE_EXHAUSTED on removing a leftover Temporal Schedule.
        remove: async (temporalScheduleId) => {
          if (refuse) throw temporalRpcFailure("delete", 8);
          await port.remove(temporalScheduleId);
        },
      },
      schedulerError: (error) =>
        orchestratedScheduleWriteFailure(error, ScheduledTaskHandoverPendingError),
    });
    const created = await createdThroughTheApi();
    await syncCreatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(transitional),
      task: created,
    });
    expect(await row(created)).toMatchObject({ backend: "postgres", paused: false });

    refuse = true;
    const paused = await updateScheduledTask(client.db, scope.workspaceId, created.id, {
      status: "paused",
    });
    const result = await syncUpdatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(transitional),
      previous: { task: created },
      task: paused,
    });
    expect(result).toEqual({ schedule: "pending" });
    // Still paused (fires check the saved status), and queued for the pump.
    expect(await getScheduledTask(client.db, scope.workspaceId, created.id)).toEqual(paused);
    expect(await outboxEntries(created.id)).toBe(1);

    // Once Temporal answers again, the pump applies the pause to the row.
    refuse = false;
    await shared!.admin`
      update scheduled_task_schedule_outbox set next_attempt_at = now() where task_id = ${created.id}::uuid`;
    await reconcileExhaustedScheduledTasks({
      db: client.db,
      sync: (pending) => transitional.sync(pending),
    });
    expect(await row(created)).toMatchObject({ backend: "postgres", paused: true });
    expect(await outboxEntries(created.id)).toBe(0);
  });
});

// Review findings on the handover precedence (review 6232504459): APIs of
// both primaries run at once during a mixed-primary rollout.
describe("Postgres-primary precedence over Temporal-primary APIs", () => {
  const postgresSweep = () =>
    runScheduledTaskHandoverSweep({
      db: client!.db,
      jobs: jobs!,
      temporal: null,
      primary: "postgres",
    });

  test("a Temporal-primary edit between two Postgres sweeps leaves the schedule with Postgres", async () => {
    if (!client) return;
    const subject = await task();
    await sync!.sync(subject);
    expect((await postgresSweep()).failed).toBe(0);
    const temporal = fakeTemporalPort();
    const temporalPrimary = createScheduledTaskSynchronizer({
      engines: { primary: "temporal", temporal: true, postgres: true },
      temporalSynchronizer: unusedTemporal,
      db: client.db,
      jobs: jobs!,
      temporal: temporal.port,
    });
    await updateScheduledTask(client.db, scope.workspaceId, subject.id, {
      schedule: { type: "interval", everySeconds: 300 },
    });
    await temporalPrimary.sync(subject);
    // The edit went to the current owner; nothing moved to Temporal.
    expect(await row(subject)).toMatchObject({
      backend: "postgres",
      appliedSchedule: { type: "interval", everySeconds: 300 },
      handover: null,
    });
    expect(temporal.upserts).toEqual([]);
    expect((await postgresSweep()).failed).toBe(0);
    expect((await row(subject))?.backend).toBe("postgres");
  });

  test("a slow Postgres-primary sweep keeps its precedence alive while its pass runs", async () => {
    if (!client) return;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let listing!: () => void;
    const listed = new Promise<void>((resolve) => (listing = resolve));
    // A pass held up listing Temporal schedules, longer than the window below.
    const slow = fakeTemporalPort({
      list: async () => {
        listing();
        await released;
        return [];
      },
    });
    const handle = startScheduledTaskHandoverSweep({
      db: client.db,
      jobs: jobs!,
      temporal: slow.port,
      primary: "postgres",
      intervalMs: 60_000,
      primaryHeartbeatMs: 200,
    });
    try {
      await listed;
      const passStartedAtMs = (await postgresPrimarySeenAtMs())!;
      await Bun.sleep(1_200);
      // Same pass, refreshed since it began.
      expect((await postgresPrimarySeenAtMs())!).toBeGreaterThan(passStartedAtMs + 600);
      const temporal = fakeTemporalPort();
      const yielded = await runScheduledTaskHandoverSweep({
        db: client.db,
        jobs: jobs!,
        temporal: temporal.port,
        primary: "temporal",
        postgresPrecedenceMs: 600,
      });
      expect(yielded).toMatchObject({ yieldedToPostgresPrimary: true, listed: 0 });
      expect(temporal.upserts).toEqual([]);
    } finally {
      release();
      await handle.close();
    }
  });

  test("a running Temporal-primary sweep stops once a Postgres-primary sweep refreshes precedence", async () => {
    if (!client) return;
    const subjects = [await task(), await task(), await task()];
    for (const subject of subjects) await sync!.sync(subject);
    // A rollback: no Postgres-primary sweep for a long time.
    await setPostgresPrimarySeenAgo("1 hour");
    let refreshed = false;
    // A Postgres-primary API comes back while the first move runs.
    const temporal = fakeTemporalPort({
      upsert: async () => {
        if (refreshed) return;
        refreshed = true;
        await recordOrchestratorPostgresPrimarySeen(client!.db);
      },
    });
    const swept = await runScheduledTaskHandoverSweep({
      db: client.db,
      jobs: jobs!,
      temporal: temporal.port,
      primary: "temporal",
    });
    expect(swept.yieldedToPostgresPrimary).toBe(true);
    expect(swept.failed).toBe(0);
    // The started move finished; no other one began.
    expect(temporal.upserts).toHaveLength(1);
    const owners = await Promise.all(
      subjects.map(async (subject) => (await row(subject))?.backend),
    );
    expect(owners.filter((owner) => owner === "postgres").length).toBeGreaterThanOrEqual(2);
    await setPostgresPrimarySeenAgo(null);
  });
});
