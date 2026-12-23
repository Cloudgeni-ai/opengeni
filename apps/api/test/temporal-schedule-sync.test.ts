import { afterAll, beforeAll, expect, test } from "bun:test";
import { CreateScheduledTaskRequest, type ScheduledTask } from "@opengeni/contracts";
import {
  createValidatedScheduledTask,
  scheduledTaskTimeZoneName,
  scheduledTaskTimeZoneProblem,
  ScheduledTaskScheduleUnavailableError,
  ScheduledTaskScheduleRefusedError,
  ScheduledTaskScheduleRejectedError,
  ScheduledTaskSyncError,
  syncCreatedScheduledTask,
  syncUpdatedScheduledTask,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  deleteScheduledTask,
  getScheduledTask,
  listScheduledTaskScheduleReconciliations,
  enqueueScheduledTaskScheduleReconciliation,
  scheduledTaskScheduleRegistration,
  updateScheduledTask,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { ScheduleNotFoundError, ServiceError } from "@temporalio/client";
import { temporalScheduleOptions } from "../src/index";
import { reconcileExhaustedScheduledTasks } from "../src/scheduled-task-lifecycle";
import {
  createTemporalScheduleSynchronizer,
  isTemporalRefusedError,
  isTemporalUnavailableError,
  temporalScheduleSpecFailure,
  temporalScheduleWriteFailure,
} from "../src/temporal-schedule-sync";

let shared: SharedTestDatabase;
let client: DbClient;
let workspace: { accountId: string; workspaceId: string; subjectId: string };
let available = false;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("temporal-schedule-sync");
  if (!acquired) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1")
      throw new Error("Temporal schedule synchronization requires real PostgreSQL");
    return;
  }
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Schedule synchronization",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Schedule synchronization",
    subjectId: crypto.randomUUID(),
  });
  workspace = access.workspaceGrants[0]!;
  available = true;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

async function task(schedule: ScheduledTask["schedule"] = { type: "interval", everySeconds: 60 }) {
  return await createScheduledTask(client.db, {
    ...workspace,
    name: "Scheduled review",
    status: "active",
    schedule,
    temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "buffer_one",
    agentConfig: {
      prompt: "Review activity",
      resources: [],
      tools: [],
      metadata: {},
    },
    metadata: {},
    createdBy: { kind: "subject", subjectId: workspace.subjectId },
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const withDeadline = async <T>(deadline: number, work: () => Promise<T>): Promise<T> => {
  expect(deadline - Date.now()).toBeGreaterThan(0);
  expect(deadline - Date.now()).toBeLessThanOrEqual(5_000);
  return await work();
};

/** What the Temporal SDK throws when an RPC fails with a gRPC status. */
function temporalRpcFailure(rpc: string, code: number) {
  const status = Object.assign(new Error(`${code} status: synthetic`), {
    code,
    details: "synthetic",
    metadata: {},
  });
  return new ServiceError(`Failed to ${rpc} schedule`, { cause: status });
}

function workflowClientFor(sync: ReturnType<typeof createTemporalScheduleSynchronizer>) {
  return {
    syncScheduledTask: async ({ task: saved, onFailure }) => sync.sync(saved, onFailure),
  } as SessionWorkflowClient;
}

async function pendingReconciliations(taskId: string) {
  return (await listScheduledTaskScheduleReconciliations(client.db, 100)).filter(
    (row) => row.task_id === taskId,
  );
}

/** Every reconciliation entry of the task, due or not. */
async function outboxEntries(taskId: string): Promise<number> {
  const [row] = await shared.admin<{ count: number }[]>`
    select count(*)::int as count from scheduled_task_schedule_outbox where task_id = ${taskId}`;
  return row?.count ?? 0;
}

/** A task created through the product's create lane (HTTP, MCP and packages share it). */
async function createdThroughTheApi(): Promise<ScheduledTask> {
  return await createValidatedScheduledTask({
    settings: testSettings({ sandboxBackend: "none" }),
    db: client.db,
    objectStorage: null,
    grant: {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      subjectId: workspace.subjectId,
      subjectLabel: "Schedule owner",
      principalKind: "human_session",
      permissions: ["workspace:read", "scheduled_tasks:manage", "scheduled_tasks:run"],
      metadata: {},
    },
    toolsProvided: false,
    payload: CreateScheduledTaskRequest.parse({
      name: "Created review",
      schedule: { type: "interval", everySeconds: 3_600 },
      runMode: "new_session_per_run",
      agentConfig: { prompt: "Review activity" },
    }),
  });
}

test("a crash before either immediate sync leaves the saved clock for the pump", async () => {
  if (!available) return;
  const original = await task();
  const writes: Array<[string, number]> = [];
  const removals: string[] = [];
  const sync = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async (saved, revision) => {
      writes.push([saved.id, revision]);
    },
    remove: async (id) => {
      removals.push(id);
    },
  });
  const repair = () =>
    reconcileExhaustedScheduledTasks({ db: client.db, sync: (saved) => sync.sync(saved) });
  expect(await pendingReconciliations(original.id)).toHaveLength(1);
  await repair();
  expect(writes).toEqual([[original.id, 0]]);
  await updateScheduledTask(client.db, original.workspaceId, original.id, {
    schedule: { type: "interval", everySeconds: 7200 },
  });
  await repair();
  expect(writes.at(-1)).toEqual([original.id, 1]);
  await updateScheduledTask(client.db, original.workspaceId, original.id, {
    schedule: { type: "manual" },
  });
  await repair();
  expect(removals).toEqual([original.temporalScheduleId]);
  expect(await pendingReconciliations(original.id)).toEqual([]);
}, 180_000);

test("a previous API cannot acknowledge its unversioned overwrite of a revised timer", async () => {
  if (!available) return;
  const saved = await task();
  const revisions: number[] = [];
  const sync = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async (_, revision) => {
      revisions.push(revision);
    },
    remove: async () => undefined,
  });
  await sync.sync(saved);
  // A previous API commits the edit but never invokes the direct writer.
  await shared.admin`update scheduled_tasks set schedule = '{"type":"interval","everySeconds":7200}'::jsonb where id = ${saved.id}`;
  const [pending] = await pendingReconciliations(saved.id);
  expect(pending).toBeDefined();
  const previousWrite = () => shared.admin`update scheduled_task_fire_state set
    temporal_spec_synced_at = statement_timestamp(), updated_at = statement_timestamp()
    where task_id = ${saved.id}`;
  await previousWrite();
  await shared.admin`delete from scheduled_task_schedule_outbox where id = ${pending!.id}`;
  const repair = () =>
    reconcileExhaustedScheduledTasks({ db: client.db, sync: (current) => sync.sync(current) });
  await repair();
  expect(revisions).toEqual([0, 1]);
  expect(await pendingReconciliations(saved.id)).toEqual([]);
  // An older writer can also arrive last, after a new writer cleared the receipt.
  await previousWrite();
  await repair();
  expect(revisions).toEqual([0, 1, 1]);
  expect(await pendingReconciliations(saved.id)).toEqual([]);
}, 180_000);

test("an in-flight sync acknowledges only its own save, even across a timing ABA", async () => {
  if (!available) return;
  const saved = await task();
  const revisions: number[] = [];
  const edit = (change: Parameters<typeof updateScheduledTask>[3]) =>
    updateScheduledTask(client.db, saved.workspaceId, saved.id, change);
  const sync = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async (_task, revision) => {
      revisions.push(revision);
      if (revisions.length === 1) {
        await edit({ status: "paused" });
        await edit({ status: "active" });
      }
      if (revisions.length === 2) await edit({ name: "Renamed" });
    },
    remove: async () => {
      throw new Error("Unexpected removal");
    },
  });
  await sync.sync(saved);
  expect(await pendingReconciliations(saved.id)).toHaveLength(1);
  await sync.sync(saved);
  expect(await pendingReconciliations(saved.id)).toHaveLength(1);
  await sync.sync(saved);
  expect(revisions).toEqual([0, 2, 2]);
  expect(await pendingReconciliations(saved.id)).toEqual([]);
}, 180_000);

async function waitForScheduleLockWaiter(temporalScheduleId: string) {
  const key = `scheduled-task-temporal:${temporalScheduleId}`;
  for (let attempt = 0; attempt < 200; attempt++) {
    const [row] = await shared.admin<{ waiting: number }[]>`
      select count(*)::int as waiting from pg_locks
      where locktype = 'advisory' and not granted and objsubid = 1
        and classid = ((hashtextextended(${key}, 0) >> 32) & 4294967295)::oid
        and objid = (hashtextextended(${key}, 0) & 4294967295)::oid
    `;
    if (row?.waiting) return;
    await Bun.sleep(10);
  }
  throw new Error("Expected the second writer to wait for the schedule lock");
}

test.each(["interval", "manual"] as const)(
  "a late successful %s snapshot writes the newest recurring schedule",
  async (type) => {
    if (!available) return;
    const original = await task(type === "manual" ? { type } : { type, everySeconds: 60 });
    const latest = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
      schedule: { type: "interval", everySeconds: 3_600 },
      status: "paused",
    });
    const writes: ScheduledTask[] = [];
    const removals: string[] = [];
    const sync = createTemporalScheduleSynchronizer({
      db: client.db,
      withDeadline,
      upsert: async (saved) => {
        writes.push(saved);
      },
      remove: async (id) => {
        removals.push(id);
      },
    });
    await sync.sync(latest);
    await sync.sync(original);
    expect(writes).toEqual([latest, latest]);
    expect(removals).toEqual([]);
  },
);

test("a written spec is recorded for the task's fires, and a refused one is not", async () => {
  if (!available) return;
  const saved = await task({ type: "calendar", timeZone: "Europe/Oslo", hour: 2, minute: 30 });
  const syncedAt = async () =>
    (
      await shared.admin<{ synced: Date | null }[]>`
        select temporal_spec_synced_at as synced from scheduled_task_fire_state
        where task_id = ${saved.id}`
    )[0]?.synced ?? null;
  const refused = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw new Error("Temporal refused the spec");
    },
    remove: async () => undefined,
  });
  await expect(refused.sync(saved)).rejects.toThrow("Temporal refused the spec");
  expect(await syncedAt()).toBeNull();

  const before = Date.now();
  await createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => undefined,
    remove: async () => undefined,
  }).sync(saved);
  expect((await syncedAt())!.getTime()).toBeGreaterThanOrEqual(before - 5_000);
});

test("overlapping writers serialize and the waiting replica rereads the newer edit", async () => {
  if (!available) return;
  const original = await task();
  const entered = deferred();
  const release = deferred();
  let external: ScheduledTask | null = null;
  const first = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async (saved) => {
      entered.resolve();
      await release.promise;
      external = saved;
    },
    remove: async () => {
      throw new Error("Unexpected removal");
    },
  });
  const second = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async (saved) => {
      external = saved;
    },
    remove: async () => {
      throw new Error("Unexpected removal");
    },
  });
  const running = first.sync(original);
  await entered.promise;
  const latest = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
    schedule: { type: "interval", everySeconds: 7_200 },
  });
  // Even a replica handed the obsolete row must reread after taking the lock.
  const waiting = second.sync(original);
  try {
    await waitForScheduleLockWaiter(original.temporalScheduleId);
    expect(external).toBeNull();
  } finally {
    release.resolve();
    await Promise.all([running, waiting]);
  }
  expect(external).toEqual(latest);
  expect(await getScheduledTask(client.db, workspace.workspaceId, original.id)).toEqual(latest);
});

test("cleanup follows an in-flight sync and a delayed sync cannot resurrect a tombstone", async () => {
  if (!available) return;
  const original = await task();
  const entered = deferred();
  const release = deferred();
  let present = false;
  const writes: string[] = [];
  const sync = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      entered.resolve();
      await release.promise;
      present = true;
      writes.push("upsert");
    },
    remove: async () => {
      present = false;
      writes.push("delete");
    },
  });
  const running = sync.sync(original);
  await entered.promise;
  await deleteScheduledTask(client.db, workspace.workspaceId, original.id);
  const cleanup = sync.remove(original.temporalScheduleId);
  try {
    await waitForScheduleLockWaiter(original.temporalScheduleId);
    expect(writes).toEqual([]);
  } finally {
    release.resolve();
    await Promise.all([running, cleanup]);
  }
  expect(present).toBe(false);
  await sync.sync(original);
  expect(present).toBe(false);
  expect(writes).toEqual(["upsert", "delete", "delete"]);
});

test("a current manual schedule removes the old recurring schedule", async () => {
  if (!available) return;
  const original = await task();
  await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
    schedule: { type: "manual" },
  });
  const removed: string[] = [];
  await createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw new Error("Manual schedules cannot create timers");
    },
    remove: async (id) => {
      removed.push(id);
    },
  }).sync(original);
  expect(removed).toEqual([original.temporalScheduleId]);
});

test("an unknown network outcome propagates unchanged and releases the writer lock", async () => {
  if (!available) return;
  const original = await task();
  const failure = new Error("Synthetic acknowledgement lost");
  let attempts = 0;
  const sync = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      if (attempts++ === 0) throw failure;
    },
    remove: async () => {},
  });
  await expect(sync.sync(original)).rejects.toBe(failure);
  await sync.sync(original);
  expect(attempts).toBe(2);
});

test.each(["restore", "delete"] as const)(
  "a queued writer observes committed %s compensation after a failed sync",
  async (compensation) => {
    if (!available) return;
    const original = await task();
    const changed =
      compensation === "delete"
        ? original
        : await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
            schedule: { type: "interval", everySeconds: 7_200 },
          });
    const entered = deferred();
    const release = deferred();
    const failure = new Error("Synthetic sync rejection");
    let external: ScheduledTask | null = original;
    const failing = createTemporalScheduleSynchronizer({
      db: client.db,
      withDeadline,
      upsert: async () => {
        throw failure;
      },
      remove: async () => {},
    });
    const next = createTemporalScheduleSynchronizer({
      db: client.db,
      withDeadline,
      upsert: async (saved) => {
        external = saved;
      },
      remove: async () => {
        external = null;
      },
    });
    const workflowClient = {
      syncScheduledTask: async ({ task: saved, onFailure }) =>
        failing.sync(saved, async (tx, error) => {
          expect(error).toBe(failure);
          entered.resolve();
          await release.promise;
          return await onFailure!(tx, error);
        }),
    } as SessionWorkflowClient;
    const input = { db: client.db, workflowClient, task: changed };
    const running = (
      compensation === "delete"
        ? syncCreatedScheduledTask(input)
        : syncUpdatedScheduledTask({ ...input, previous: { task: original } })
    ).then(
      () => null,
      (error: unknown) => error,
    );
    await entered.promise;
    const waiting = next.sync(changed);
    let result: unknown;
    try {
      await waitForScheduleLockWaiter(original.temporalScheduleId);
      expect(
        (await getScheduledTask(client.db, workspace.workspaceId, original.id))?.schedule,
      ).toEqual(changed.schedule);
    } finally {
      release.resolve();
      [result] = await Promise.all([running, waiting]);
    }
    expect(result).toBeInstanceOf(ScheduledTaskSyncError);
    expect(result).toMatchObject({
      persistenceRestored: true,
      reason: "scheduler_error",
      cause: failure,
    });
    const saved = await getScheduledTask(client.db, workspace.workspaceId, original.id);
    expect(external).toEqual(saved);
    if (compensation === "delete") expect(saved).toBeNull();
    else expect(saved?.schedule).toEqual(original.schedule);
  },
);

test("a failed transaction commit never reports compensation as committed", async () => {
  if (!available) return;
  const original = await task();
  const changed = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
    schedule: { type: "interval", everySeconds: 7_200 },
  });
  const failure = new Error("Synthetic sync rejection");
  const commitFailure = new Error("Synthetic transaction commit failure");
  const failedCommitDb = {
    transaction: async (work: (tx: Database) => Promise<unknown>) =>
      client.db.transaction(async (tx) => {
        await work(tx);
        throw commitFailure;
      }),
  } as Database;
  const sync = createTemporalScheduleSynchronizer({
    db: failedCommitDb,
    withDeadline,
    upsert: async () => {
      throw failure;
    },
    remove: async () => {},
  });
  await expect(
    syncUpdatedScheduledTask({
      db: client.db,
      task: changed,
      previous: { task: original },
      workflowClient: {
        syncScheduledTask: async ({ task: saved, onFailure }) => sync.sync(saved, onFailure),
      } as SessionWorkflowClient,
    }),
  ).rejects.toMatchObject({
    persistenceRestored: false,
    reason: "storage_error",
    cause: commitFailure,
  });
  expect(await getScheduledTask(client.db, workspace.workspaceId, original.id)).toEqual(changed);
});

test("Temporal unavailability is read from the SDK error's gRPC status", () => {
  // DEADLINE_EXCEEDED, ABORTED, UNAVAILABLE
  for (const code of [4, 10, 14])
    expect(isTemporalUnavailableError(temporalRpcFailure("describe", code))).toBe(true);
  // INVALID_ARGUMENT, NOT_FOUND, PERMISSION_DENIED, RESOURCE_EXHAUSTED, INTERNAL
  for (const code of [3, 5, 7, 8, 13])
    expect(isTemporalUnavailableError(temporalRpcFailure("describe", code))).toBe(false);
  // RESOURCE_EXHAUSTED is Temporal answering "no" for a limit, never an unknown outcome.
  expect(isTemporalRefusedError(temporalRpcFailure("create", 8))).toBe(true);
  for (const code of [3, 4, 13, 14])
    expect(isTemporalRefusedError(temporalRpcFailure("create", code))).toBe(false);
  expect(isTemporalUnavailableError(new ScheduleNotFoundError("missing", "schedule-1"))).toBe(
    false,
  );
  expect(isTemporalUnavailableError(new Error("Failed to describe schedule"))).toBe(false);
});

test("a create Temporal refuses for a limit fails clearly and leaves no task that never fires", async () => {
  if (!available) return;
  const original = await createdThroughTheApi();
  // RESOURCE_EXHAUSTED from CreateSchedule, as a namespace rate or schedule limit answers.
  const failure = temporalRpcFailure("create", 8);
  const refusing = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw failure;
    },
    remove: async () => {},
  });
  const error = await syncCreatedScheduledTask({
    db: client.db,
    workflowClient: workflowClientFor(refusing),
    task: original,
  }).then(
    (result) => result,
    (rejected: unknown) => rejected,
  );
  expect(error).toBeInstanceOf(ScheduledTaskSyncError);
  expect(error).toMatchObject({ persistenceRestored: true, reason: "scheduler_refused" });
  expect((error as ScheduledTaskSyncError).cause).toBeInstanceOf(ScheduledTaskScheduleRefusedError);
  // Undone: no active task is left behind, and no retry is queued for it.
  expect(await getScheduledTask(client.db, workspace.workspaceId, original.id)).toBeNull();
  expect(await outboxEntries(original.id)).toBe(0);
});

test("a refused edit is undone and reported, not kept as a silent pending retry", async () => {
  if (!available) return;
  const original = await task();
  const changed = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
    schedule: { type: "interval", everySeconds: 7_200 },
  });
  const refusing = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw temporalRpcFailure("update", 8);
    },
    remove: async () => {},
  });
  await expect(
    syncUpdatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(refusing),
      previous: { task: original },
      task: changed,
    }),
  ).rejects.toMatchObject({ persistenceRestored: true, reason: "scheduler_refused" });
  expect((await getScheduledTask(client.db, workspace.workspaceId, original.id))?.schedule).toEqual(
    original.schedule,
  );
  // What is left to write is the restored schedule under its new clock
  // revision (the restore is a save with its own receipt), not the edit.
  const installed: ScheduledTask[] = [];
  const up = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async (current) => {
      installed.push(current);
    },
    remove: async () => {},
  });
  await reconcileExhaustedScheduledTasks({ db: client.db, sync: (pending) => up.sync(pending) });
  expect(installed.filter((current) => current.id === original.id).map((t) => t.schedule)).toEqual([
    original.schedule,
  ]);
  expect(await outboxEntries(original.id)).toBe(0);
});

test("a pause Temporal refuses for a limit stays paused and is reconciled, never resumed", async () => {
  if (!available) return;
  const original = await task();
  const paused = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
    status: "paused",
  });
  const refusing = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw temporalRpcFailure("update", 8);
    },
    remove: async () => {},
  });
  const result = await syncUpdatedScheduledTask({
    db: client.db,
    workflowClient: workflowClientFor(refusing),
    previous: { task: original },
    task: paused,
  });
  expect(result).toEqual({ schedule: "pending" });
  // The pause stands (fires check the saved status), and the pump writes it to Temporal later.
  expect(await getScheduledTask(client.db, workspace.workspaceId, original.id)).toEqual(paused);
  expect(await pendingReconciliations(original.id)).toHaveLength(1);

  // Turning it back on adds runs, so a refusal of that is still undone.
  const resumed = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
    status: "active",
  });
  await expect(
    syncUpdatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(refusing),
      previous: { task: paused },
      task: resumed,
    }),
  ).rejects.toMatchObject({ persistenceRestored: true, reason: "scheduler_refused" });
  expect((await getScheduledTask(client.db, workspace.workspaceId, original.id))?.status).toBe(
    "paused",
  );
});

test("a refused pause whose retry cannot be queued still answers paused", async () => {
  if (!available) return;
  const original = await task();
  const paused = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
    status: "paused",
  });
  const refusing = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw temporalRpcFailure("update", 8);
    },
    remove: async () => {},
  });
  let savepoints = 0;
  const result = await syncUpdatedScheduledTask({
    db: client.db,
    previous: { task: original },
    task: paused,
    workflowClient: {
      syncScheduledTask: async ({ task: saved, onFailure }) =>
        refusing.sync(saved, async (tx, cause) =>
          onFailure!(
            {
              // The first savepoint is the outbox enqueue; fail only that one.
              transaction: async (work: (savepoint: Database) => Promise<unknown>) =>
                tx.transaction(async (savepoint) => {
                  const outcome = await work(savepoint);
                  if (savepoints++ === 0) throw new Error("Synthetic outbox failure");
                  return outcome;
                }),
            } as Database,
            cause,
          ),
        ),
    } as SessionWorkflowClient,
  });
  // The saved pause stops runs, so the caller is told it is paused, not that it failed.
  expect(result).toEqual({ schedule: "pending" });
  expect(await getScheduledTask(client.db, workspace.workspaceId, original.id)).toEqual(paused);
});

test("a created task whose schedule the request never registered is registered by the pump", async () => {
  if (!available) return;
  const created = await createdThroughTheApi();
  // The create's registration entry is committed with the row (main #8936:
  // every save has its own receipt, due at once).
  expect(await outboxEntries(created.id)).toBe(1);
  expect(await pendingReconciliations(created.id)).toHaveLength(1);

  // The request stops before Temporal answers (a lost answer, a stopped
  // process, a failed commit): the saved task has no schedule yet.
  const stopped = await syncCreatedScheduledTask({
    db: client.db,
    task: created,
    workflowClient: {
      syncScheduledTask: async () => {
        throw new Error("Synthetic process stop before the schedule write");
      },
    } as unknown as SessionWorkflowClient,
  }).then(
    () => null,
    (rejected: unknown) => rejected,
  );
  expect(stopped).toMatchObject({ persistenceRestored: false, reason: "storage_error" });
  expect(await getScheduledTask(client.db, workspace.workspaceId, created.id)).toEqual(created);

  const installed: ScheduledTask[] = [];
  const up = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async (current) => {
      installed.push(current);
    },
    remove: async () => {
      throw new Error("Unexpected removal");
    },
  });
  await shared.admin`
    update scheduled_task_schedule_outbox set next_attempt_at = now() where task_id = ${created.id}`;
  await reconcileExhaustedScheduledTasks({ db: client.db, sync: (pending) => up.sync(pending) });
  expect(installed.filter((current) => current.id === created.id)).toEqual([created]);
  expect(await outboxEntries(created.id)).toBe(0);

  // A second pass (an idempotent retry) converges on the same schedule.
  await up.sync(created);
  expect(installed.filter((current) => current.id === created.id)).toEqual([created, created]);
});

test("a registered create settles its registration entry, so the pump writes nothing more", async () => {
  if (!available) return;
  const created = await createdThroughTheApi();
  const installed: string[] = [];
  const up = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async (current) => {
      installed.push(current.id);
    },
    remove: async () => {},
  });
  expect(
    await syncCreatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(up),
      task: created,
    }),
  ).toEqual({ schedule: "synced" });
  expect(installed).toEqual([created.id]);
  expect(await outboxEntries(created.id)).toBe(0);
});

test("an unreachable Temporal is reported as schedule unavailability and frees the lock", async () => {
  if (!available) return;
  const original = await task();
  const failure = temporalRpcFailure("describe", 4);
  const sync = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw failure;
    },
    remove: async () => {},
  });
  const error = await sync.sync(original).then(
    () => null,
    (rejected: unknown) => rejected,
  );
  expect(error).toBeInstanceOf(ScheduledTaskScheduleUnavailableError);
  expect(error).toMatchObject({ cause: failure, message: "Failed to describe schedule" });
  // The writer lock is free for the next attempt.
  await createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {},
    remove: async () => {},
  }).sync(original);
});

test.each(["create", "update"] as const)(
  "an unreachable Temporal keeps the saved %s and the outbox pump installs it later",
  async (write) => {
    if (!available) return;
    const original = await task();
    const saved =
      write === "create"
        ? original
        : await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
            schedule: { type: "interval", everySeconds: 7_200 },
          });
    const failure = temporalRpcFailure("describe", 14);
    const down = createTemporalScheduleSynchronizer({
      db: client.db,
      withDeadline,
      upsert: async () => {
        throw failure;
      },
      remove: async () => {
        throw failure;
      },
    });
    const input = { db: client.db, workflowClient: workflowClientFor(down), task: saved };
    const result =
      write === "create"
        ? await syncCreatedScheduledTask(input)
        : await syncUpdatedScheduledTask({ ...input, previous: { task: original } });
    expect(result).toEqual({ schedule: "pending" });
    // The write stands: no compensation deleted or restored it.
    expect(await getScheduledTask(client.db, workspace.workspaceId, original.id)).toEqual(saved);
    expect(await pendingReconciliations(original.id)).toHaveLength(1);

    // While Temporal stays down, the pump keeps the entry for a later attempt.
    await reconcileExhaustedScheduledTasks({
      db: client.db,
      sync: (pending) => down.sync(pending),
    });
    expect(await pendingReconciliations(original.id)).toHaveLength(0); // deferred, not yet due
    await shared.admin`
      update scheduled_task_schedule_outbox set next_attempt_at = now() where task_id = ${original.id}
    `;
    expect(await pendingReconciliations(original.id)).toHaveLength(1);

    const installed: ScheduledTask[] = [];
    const up = createTemporalScheduleSynchronizer({
      db: client.db,
      withDeadline,
      upsert: async (current) => {
        installed.push(current);
      },
      remove: async () => {
        throw new Error("Unexpected removal");
      },
    });
    await reconcileExhaustedScheduledTasks({ db: client.db, sync: (pending) => up.sync(pending) });
    expect(installed.filter((current) => current.id === original.id)).toEqual([saved]);
    const [remaining] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from scheduled_task_schedule_outbox where task_id = ${original.id}
    `;
    expect(remaining?.count).toBe(0);
  },
);

test("a create kept on failure stays saved, queued for the pump, which registers it", async () => {
  if (!available) return;
  const created = await createdThroughTheApi();
  const refusing = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw temporalRpcFailure("create", 8);
    },
    remove: async () => {},
  });
  expect(
    await syncCreatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(refusing),
      task: created,
      keepOnFailure: true,
    }),
  ).toEqual({ schedule: "pending" });
  // Never undone: the task stands, and its registration is still queued.
  expect(await getScheduledTask(client.db, workspace.workspaceId, created.id)).toEqual(created);
  expect(await outboxEntries(created.id)).toBe(1);

  const installed: string[] = [];
  const up = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async (current) => {
      installed.push(current.id);
    },
    remove: async () => {},
  });
  await shared.admin`
    update scheduled_task_schedule_outbox set next_attempt_at = now() where task_id = ${created.id}`;
  await reconcileExhaustedScheduledTasks({ db: client.db, sync: (pending) => up.sync(pending) });
  expect(installed).toContain(created.id);
  expect(await outboxEntries(created.id)).toBe(0);
});

test("a create kept on failure whose retry can't be queued keeps the entry saved with it", async () => {
  if (!available) return;
  const created = await createdThroughTheApi();
  expect(await outboxEntries(created.id)).toBe(1);
  const refusing = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw temporalRpcFailure("create", 8);
    },
    remove: async () => {},
  });
  let savepoints = 0;
  const error = await syncCreatedScheduledTask({
    db: client.db,
    task: created,
    keepOnFailure: true,
    workflowClient: {
      syncScheduledTask: async ({ task: saved, onFailure }) =>
        refusing.sync(saved, async (tx, cause) =>
          onFailure!(
            {
              // Every savepoint fails: the retry can't be queued.
              transaction: async (work: (savepoint: Database) => Promise<unknown>) =>
                tx.transaction(async (savepoint) => {
                  await work(savepoint);
                  savepoints += 1;
                  throw new Error("Synthetic outbox failure");
                }),
            } as Database,
            cause,
          ),
        ),
    } as SessionWorkflowClient,
  }).then(
    () => null,
    (rejected: unknown) => rejected,
  );
  expect(savepoints).toBeGreaterThan(0);
  expect(error).toBeInstanceOf(ScheduledTaskSyncError);
  expect(error).toMatchObject({ persistenceRestored: false, reason: "scheduler_refused" });
  // Neither undone nor acknowledged: the entry saved with it has the pump register it.
  expect(await getScheduledTask(client.db, workspace.workspaceId, created.id)).toEqual(created);
  expect(await outboxEntries(created.id)).toBe(1);
});

test("when the retry cannot be queued, an unreachable Temporal still undoes the create", async () => {
  if (!available) return;
  const original = await task();
  const failure = temporalRpcFailure("create", 14);
  const down = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw failure;
    },
    remove: async () => {},
  });
  let savepoints = 0;
  const error = await syncCreatedScheduledTask({
    db: client.db,
    task: original,
    workflowClient: {
      syncScheduledTask: async ({ task: saved, onFailure }) =>
        down.sync(saved, async (tx, cause) =>
          onFailure!(
            {
              // The first savepoint is the outbox enqueue; fail only that one.
              transaction: async (work: (savepoint: Database) => Promise<unknown>) =>
                tx.transaction(async (savepoint) => {
                  const result = await work(savepoint);
                  if (savepoints++ === 0) throw new Error("Synthetic outbox failure");
                  return result;
                }),
            } as Database,
            cause,
          ),
        ),
    } as SessionWorkflowClient,
  }).then(
    () => null,
    (rejected: unknown) => rejected,
  );
  expect(error).toBeInstanceOf(ScheduledTaskSyncError);
  expect(error).toMatchObject({ persistenceRestored: true, reason: "scheduler_unavailable" });
  expect(await getScheduledTask(client.db, workspace.workspaceId, original.id)).toBeNull();
  expect(await pendingReconciliations(original.id)).toHaveLength(0);
});

test("a failed compensation savepoint rolls back its edits and reports unrestored persistence", async () => {
  if (!available) return;
  const original = await task();
  const changed = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
    schedule: { type: "interval", everySeconds: 7_200 },
  });
  const failure = new Error("Synthetic sync rejection");
  const sync = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw failure;
    },
    remove: async () => {},
  });
  await expect(
    syncUpdatedScheduledTask({
      db: client.db,
      task: changed,
      previous: { task: original },
      workflowClient: {
        syncScheduledTask: async ({ task: saved, onFailure }) =>
          sync.sync(saved, async (tx, error) =>
            onFailure!(
              {
                transaction: async (work: (savepoint: Database) => Promise<unknown>) =>
                  tx.transaction(async (savepoint) => {
                    await work(savepoint);
                    throw new Error("Synthetic compensation savepoint failure");
                  }),
              } as Database,
              error,
            ),
          ),
      } as SessionWorkflowClient,
    }),
  ).rejects.toMatchObject({ persistenceRestored: false, cause: failure });
  expect(await getScheduledTask(client.db, workspace.workspaceId, original.id)).toEqual(changed);
});

test.each(["create", "update"] as const)(
  "failed %s synchronization cannot compensate over a concurrent name-only edit",
  async (operation) => {
    if (!available) return;
    const original = await task();
    const changed =
      operation === "create"
        ? original
        : await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
            schedule: { type: "interval", everySeconds: 7_200 },
          });
    const entered = deferred();
    const release = deferred();
    const failure = new Error("Synthetic sync rejection");
    let external: ScheduledTask | null = original;
    const failing = createTemporalScheduleSynchronizer({
      db: client.db,
      withDeadline,
      upsert: async () => {
        entered.resolve();
        await release.promise;
        throw failure;
      },
      remove: async () => {
        throw new Error("Unexpected removal");
      },
    });
    const workflowClient = {
      syncScheduledTask: async ({ task: saved, onFailure }) => failing.sync(saved, onFailure),
    } as SessionWorkflowClient;
    const input = { db: client.db, workflowClient, task: changed };
    const running = (
      operation === "create"
        ? syncCreatedScheduledTask(input)
        : syncUpdatedScheduledTask({ ...input, previous: { task: original } })
    ).catch((error: unknown) => error);
    await entered.promise;
    let latest: ScheduledTask;
    let result: unknown;
    try {
      latest = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
        name: "Concurrent edit must survive",
      });
      // Names are outside the execution digest; compensation must fence the
      // complete saved row, not only the execution configuration.
      expect(latest.executionDigest).toBe(changed.executionDigest);
    } finally {
      release.resolve();
      result = await running;
    }
    expect(result).toBeInstanceOf(ScheduledTaskSyncError);
    expect(result).toMatchObject({ persistenceRestored: false, cause: failure });
    expect(await getScheduledTask(client.db, workspace.workspaceId, original.id)).toEqual(latest!);
    await createTemporalScheduleSynchronizer({
      db: client.db,
      withDeadline,
      upsert: async (saved) => {
        external = saved;
      },
      remove: async () => {
        external = null;
      },
    }).sync(changed);
    expect(external).toEqual(latest!);
  },
);

test("a schedule Temporal can never accept, or that can't be built, is a rejection, not a retry", () => {
  const rejected = temporalScheduleWriteFailure(temporalRpcFailure("create", 3));
  expect(rejected).toBeInstanceOf(ScheduledTaskScheduleRejectedError);
  const unbuildable = new ScheduledTaskScheduleRejectedError(
    new RangeError("Invalid time zone specified: Europe/Osol"),
  );
  expect(temporalScheduleWriteFailure(unbuildable)).toBe(unbuildable);
  // A RangeError from anywhere else in the write (a buffer, transport or
  // storage code) is not read as the schedule's fault.
  const elsewhere = new RangeError('The value of "offset" is out of range.');
  expect(temporalScheduleWriteFailure(elsewhere)).toBe(elsewhere);
  const wrapped = new Error("write failed", { cause: elsewhere });
  expect(temporalScheduleWriteFailure(wrapped)).toBe(wrapped);
  // Limits and an unreachable Temporal keep their own meaning; anything
  // else stays as it is (retried).
  expect(temporalScheduleWriteFailure(temporalRpcFailure("create", 8))).toBeInstanceOf(
    ScheduledTaskScheduleRefusedError,
  );
  expect(temporalScheduleWriteFailure(temporalRpcFailure("create", 14))).toBeInstanceOf(
    ScheduledTaskScheduleUnavailableError,
  );
  const internal = temporalRpcFailure("create", 13);
  expect(temporalScheduleWriteFailure(internal)).toBe(internal);
});

test("the time zone check refuses every name the schedule can't be built with", () => {
  for (const timeZone of [
    "Europe/Oslo",
    "UTC",
    "Etc/UTC",
    "America/New_York",
    "Asia/Kolkata",
    "Etc/GMT+5",
    "Europe/Osol",
    "Mars/Olympus_Mons",
    "europe/oslo",
    "EUROPE/OSLO",
    "Oslo",
  ]) {
    const problem = scheduledTaskTimeZoneProblem(timeZone);
    let built: unknown = null;
    try {
      temporalScheduleOptions(
        {
          id: crypto.randomUUID(),
          temporalScheduleId: "scheduled-task-zone-check",
          schedule: { type: "calendar", timeZone, hour: 9, minute: 0 },
          overlapPolicy: "buffer_one",
          status: "active",
        } as ScheduledTask,
        "scheduled-tasks",
        0,
      );
    } catch (error) {
      built = error;
    }
    if (built !== null) {
      expect(problem, timeZone).toContain(timeZone);
      // What the scheduler would meet: a rejection, parked, not retried.
      expect(built, timeZone).toBeInstanceOf(ScheduledTaskScheduleRejectedError);
      expect(temporalScheduleWriteFailure(built), timeZone).toBe(built);
    }
    // Temporal reads zone names exactly as written: other letter case is
    // accepted and saved as the zone data writes it.
    if (timeZone.toLowerCase() === "europe/oslo") {
      expect(problem, timeZone).toBeNull();
      expect(scheduledTaskTimeZoneName(timeZone), timeZone).toBe("Europe/Oslo");
    }
  }
  for (const known of ["Europe/Oslo", "UTC", "Etc/UTC", "America/New_York", "Etc/GMT+5"])
    expect(scheduledTaskTimeZoneProblem(known), known).toBeNull();
  // Fixed offsets: this runtime reads them, but Temporal loads zones by name.
  for (const offset of ["+01:00", "-05:30", "+0100", "+00:00"])
    expect(scheduledTaskTimeZoneProblem(offset), offset).toContain(offset);
  // Aliases and refused names are kept as given.
  expect(scheduledTaskTimeZoneName("Asia/Calcutta")).toBe("Asia/Calcutta");
  expect(scheduledTaskTimeZoneName("Europe/Osol")).toBe("Europe/Osol");
});

test("a one-time run in a year Temporal refuses is the schedule's fault, not a server fault", async () => {
  // The client reports the server's "Invalid schedule spec" like this.
  const refused = new TypeError("Year is not in range [2000-2100]");
  const once = (runAt: string) => ({ type: "once", runAt, timeZone: "UTC" }) as const;
  for (const runAt of [
    "1999-12-31T23:59:59.000Z",
    "2101-01-01T00:00:00.000Z",
    // 2101 in UTC, which is how it is written.
    "2100-12-31T23:30:00.000-01:00",
    "9999-12-31T23:59:59.999Z",
  ]) {
    const failure = temporalScheduleSpecFailure(refused, once(runAt));
    expect(failure, runAt).toBeInstanceOf(ScheduledTaskScheduleRejectedError);
    expect(failure, runAt).toMatchObject({ scheduleUnbuildable: true, runYearOutOfRange: true });
    expect(temporalScheduleWriteFailure(failure), runAt).toBe(failure);
    // Not refused by Temporal: an unreachable one says nothing about the year.
    const unreachable = temporalRpcFailure("create", 14);
    expect(temporalScheduleSpecFailure(unreachable, once(runAt)), runAt).toBe(unreachable);
  }
  // The same error for any other schedule stays what it was.
  for (const schedule of [
    once("2000-01-01T00:00:00.000Z"),
    once("2100-12-31T23:59:59.000Z"),
    { type: "interval", everySeconds: 600 } as const,
  ])
    expect(temporalScheduleSpecFailure(refused, schedule)).toBe(refused);
});

test("while Temporal is unreachable, a one-time run in any year is still saved", async () => {
  if (!available) return;
  const created = await createdThroughTheApi();
  const updated = await updateScheduledTask(client.db, workspace.workspaceId, created.id, {
    schedule: { type: "once", runAt: "2150-01-01T00:00:00.000Z", timeZone: "UTC" },
  });
  const unreachable = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async (current) => {
      temporalScheduleOptions(current, "scheduled-tasks", 0);
      throw temporalScheduleSpecFailure(temporalRpcFailure("create", 14), current.schedule);
    },
    remove: async () => {},
  });
  expect(
    await syncCreatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(unreachable),
      task: updated,
    }),
  ).toMatchObject({ schedule: "pending" });
  expect(await getScheduledTask(client.db, workspace.workspaceId, updated.id)).not.toBeNull();
});

test("a calendar schedule in a time zone the scheduler doesn't know isn't saved", async () => {
  if (!available) return;
  for (const timeZone of ["Europe/Osol", "+01:00"]) {
    const error = await createValidatedScheduledTask({
      settings: testSettings({ sandboxBackend: "none" }),
      db: client.db,
      objectStorage: null,
      grant: {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: workspace.subjectId,
        subjectLabel: "Schedule owner",
        principalKind: "human_session",
        permissions: ["workspace:read", "scheduled_tasks:manage", "scheduled_tasks:run"],
        metadata: {},
      },
      toolsProvided: false,
      payload: CreateScheduledTaskRequest.parse({
        name: "Misspelt zone",
        schedule: { type: "calendar", timeZone, hour: 9, minute: 0 },
        runMode: "new_session_per_run",
        agentConfig: { prompt: "Review activity" },
      }),
    }).then(
      () => null,
      (rejected: unknown) => rejected,
    );
    expect(error).toMatchObject({ status: 422 });
    expect(String((error as Error).message)).toContain(timeZone);
  }
});

test("a kept create the scheduler can never accept is parked as failed until its schedule changes", async () => {
  if (!available) return;
  // Saved before the check existed: its schedule can't be built.
  const saved = await task({ type: "calendar", timeZone: "Europe/Osol", hour: 9, minute: 0 });
  expect(await outboxEntries(saved.id)).toBe(1);
  const installed: string[] = [];
  const real = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async (current) => {
      // As the real writer does: build the schedule, then write it.
      temporalScheduleOptions(current, "scheduled-tasks", 0);
      installed.push(current.id);
    },
    remove: async () => {},
  });
  expect(
    await syncCreatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(real),
      task: saved,
      keepOnFailure: true,
    }),
  ).toEqual({ schedule: "failed" });
  // Never undone, and not retried: its entry stays, never due.
  expect(await getScheduledTask(client.db, workspace.workspaceId, saved.id)).toEqual(saved);
  expect(await outboxEntries(saved.id)).toBe(1);
  expect(await pendingReconciliations(saved.id)).toEqual([]);
  const said: string[] = [];
  const observability = {
    error: (message: string) => said.push(message),
    warn: (message: string) => said.push(message),
  };
  await reconcileExhaustedScheduledTasks({
    db: client.db,
    sync: (pending) => real.sync(pending),
    observability,
  });
  expect(installed).not.toContain(saved.id);

  // Its schedule fixed: queued again at once, and the pump registers it.
  await updateScheduledTask(client.db, workspace.workspaceId, saved.id, {
    schedule: { type: "calendar", timeZone: "Europe/Oslo", hour: 9, minute: 0 },
  });
  expect(await pendingReconciliations(saved.id)).toHaveLength(1);
  await reconcileExhaustedScheduledTasks({
    db: client.db,
    sync: (pending) => real.sync(pending),
    observability,
  });
  expect(installed.filter((id) => id === saved.id)).toEqual([saved.id]);
  expect(await outboxEntries(saved.id)).toBe(0);
  expect(said.filter((message) => message.includes(saved.id))).toEqual([]);
});

test("Temporal's INVALID_ARGUMENT on a kept create is parked; the pump parks one it finds, said once", async () => {
  if (!available) return;
  const created = await createdThroughTheApi();
  const invalid = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw temporalRpcFailure("create", 3);
    },
    remove: async () => {},
  });
  expect(
    await syncCreatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(invalid),
      task: created,
      keepOnFailure: true,
    }),
  ).toEqual({ schedule: "failed" });
  expect(await getScheduledTask(client.db, workspace.workspaceId, created.id)).toEqual(created);
  expect(await outboxEntries(created.id)).toBe(1);
  expect(await pendingReconciliations(created.id)).toEqual([]);

  // Found due by the pump (an older build left it due): parked, said once.
  await shared.admin`
    update scheduled_task_schedule_outbox set next_attempt_at = now() where task_id = ${created.id}`;
  const warnings: unknown[] = [];
  const errors: unknown[] = [];
  const observability = {
    error: (_message: string, fields: { taskId?: string }) => {
      if (fields.taskId === created.id) errors.push(fields);
    },
    warn: (_message: string, fields: { taskId?: string }) => {
      if (fields.taskId === created.id) warnings.push(fields);
    },
  };
  for (let pass = 0; pass < 3; pass += 1) {
    await reconcileExhaustedScheduledTasks({
      db: client.db,
      sync: (pending) => invalid.sync(pending),
      observability,
    });
  }
  expect(warnings).toHaveLength(1);
  expect(errors).toEqual([]);
  expect(await outboxEntries(created.id)).toBe(1);
  expect(await pendingReconciliations(created.id)).toEqual([]);

  // Tried again rarely, not never: after a day, then after about as long as
  // it has waited, up to a week. A release that fixes a fault on our side
  // so recovers it on its own.
  const parkedFor = async () => {
    const [row] = await shared.admin<{ hours: number }[]>`
      select extract(epoch from next_attempt_at - now()) / 3600 as hours
      from scheduled_task_schedule_outbox where task_id = ${created.id}`;
    return Number(row!.hours);
  };
  expect(await parkedFor()).toBeGreaterThan(23);
  expect(await parkedFor()).toBeLessThan(25);
  for (const [waitedDays, parkedDays] of [
    [3, 3],
    [30, 7],
  ] as const) {
    await shared.admin`
      update scheduled_task_schedule_outbox
      set next_attempt_at = now(), created_at = now() - make_interval(days => ${waitedDays})
      where task_id = ${created.id}`;
    await reconcileExhaustedScheduledTasks({
      db: client.db,
      sync: (pending) => invalid.sync(pending),
      observability,
    });
    expect(await parkedFor()).toBeGreaterThan(parkedDays * 24 - 1);
    expect(await parkedFor()).toBeLessThan(parkedDays * 24 + 1);
  }
  expect(warnings).toHaveLength(3);
  // Once the scheduler accepts it, the next try registers it.
  await shared.admin`
    update scheduled_task_schedule_outbox set next_attempt_at = now() where task_id = ${created.id}`;
  const accepting = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {},
    remove: async () => {},
  });
  await reconcileExhaustedScheduledTasks({
    db: client.db,
    sync: (pending) => accepting.sync(pending),
    observability,
  });
  expect(await outboxEntries(created.id)).toBe(0);
});

test("a create Temporal can never accept, not kept, is undone and reported", async () => {
  if (!available) return;
  const created = await createdThroughTheApi();
  const invalid = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw temporalRpcFailure("create", 3);
    },
    remove: async () => {},
  });
  const error = await syncCreatedScheduledTask({
    db: client.db,
    workflowClient: workflowClientFor(invalid),
    task: created,
  }).then(
    () => null,
    (rejected: unknown) => rejected,
  );
  expect(error).toBeInstanceOf(ScheduledTaskSyncError);
  expect(error).toMatchObject({ persistenceRestored: true, reason: "scheduler_error" });
  expect((error as ScheduledTaskSyncError).cause).toBeInstanceOf(
    ScheduledTaskScheduleRejectedError,
  );
  expect(await getScheduledTask(client.db, workspace.workspaceId, created.id)).toBeNull();
  expect(await outboxEntries(created.id)).toBe(0);
});

/**
 * The task's reconciliation entry as it stands: its id (the generation of the
 * write it carries), when it was queued, whether it records a rejection and
 * whether it is due.
 */
async function entryOf(taskId: string) {
  const [row] = await shared.admin<
    { id: string; created_at: Date; next_attempt_at: Date; rejected: boolean; due: boolean }[]
  >`
    select id::text, created_at, next_attempt_at,
      (rejected_entry_id is not distinct from id) as rejected, next_attempt_at <= now() as due
    from scheduled_task_schedule_outbox where task_id = ${taskId}`;
  return row ?? null;
}

const unbuildable = { type: "calendar", timeZone: "Europe/Osol", hour: 9, minute: 0 } as const;

/** A synchronizer that builds the schedule as the real writer does, after `during`. */
function buildingSynchronizer(during: (current: ScheduledTask) => Promise<void> = async () => {}) {
  const installed: ScheduledTask[] = [];
  const sync = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async (current) => {
      await during(current);
      temporalScheduleOptions(current, "scheduled-tasks", 0);
      installed.push(current);
    },
    remove: async () => {},
  });
  return { sync, installed };
}

test.each([
  ["a corrected schedule", "active", "fix"],
  ["a pause", "active", "pause"],
  ["a resume", "paused", "resume"],
  ["a delete", "active", "delete"],
] as const)(
  "a stale rejection never parks the entry of %s saved while it was in flight",
  async (_label, status, newer) => {
    if (!available) return;
    // Saved before the check existed: its schedule can't be built.
    const original = await updateScheduledTask(
      client.db,
      workspace.workspaceId,
      (await task(unbuildable)).id,
      { status },
    );
    const renamed = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
      name: "Renamed review",
    });
    let newerEntry: Awaited<ReturnType<typeof entryOf>> = null;
    const { sync } = buildingSynchronizer(async () => {
      if (newerEntry) return;
      // Committed while the rename's sync holds the old, unbuildable schedule.
      if (newer === "fix")
        await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
          schedule: { ...unbuildable, timeZone: "Europe/Oslo" },
        });
      if (newer === "pause")
        await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
          status: "paused",
        });
      if (newer === "resume")
        await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
          status: "active",
        });
      if (newer === "delete")
        await deleteScheduledTask(client.db, workspace.workspaceId, original.id);
      newerEntry = await entryOf(original.id);
    });
    const result = await syncUpdatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(sync),
      previous: { task: original },
      task: renamed,
    });
    // The rename stands; the newer write is left to be tried as it was saved.
    expect(result).toEqual({ schedule: "pending" });
    expect(newerEntry).not.toBeNull();
    expect(await entryOf(original.id)).toEqual(newerEntry);
    expect(newerEntry!.rejected).toBe(false);
    expect(newerEntry!.due).toBe(true);
    if (newer !== "delete")
      expect(
        await scheduledTaskScheduleRegistration(client.db, workspace.workspaceId, original.id),
      ).toBe("pending");
    if (newer !== "fix") return;
    // The pump registers the corrected schedule at once.
    const pump = buildingSynchronizer();
    await reconcileExhaustedScheduledTasks({
      db: client.db,
      sync: (pending) => pump.sync.sync(pending),
    });
    expect(pump.installed.filter((current) => current.id === original.id)).toHaveLength(1);
    expect(await outboxEntries(original.id)).toBe(0);
  },
);

test("a stale rejection the pump finds never parks a newer write's entry", async () => {
  if (!available) return;
  const original = await task(unbuildable);
  let newerEntry: Awaited<ReturnType<typeof entryOf>> = null;
  const { sync } = buildingSynchronizer(async (current) => {
    if (current.id !== original.id || newerEntry) return;
    await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
      schedule: { ...unbuildable, timeZone: "Europe/Oslo" },
    });
    newerEntry = await entryOf(original.id);
  });
  await reconcileExhaustedScheduledTasks({
    db: client.db,
    sync: (pending) => sync.sync(pending),
    observability: { error: () => {}, warn: () => {} },
  });
  expect(newerEntry).not.toBeNull();
  expect(await entryOf(original.id)).toEqual(newerEntry);
  expect(newerEntry!.due).toBe(true);
});

test("a stale retry for an unreachable scheduler leaves a newer write's entry as it was saved", async () => {
  if (!available) return;
  const original = await task();
  const renamed = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
    name: "Renamed review",
  });
  let newerEntry: Awaited<ReturnType<typeof entryOf>> = null;
  const sync = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
        schedule: { type: "interval", everySeconds: 7_200 },
      });
      newerEntry = await entryOf(original.id);
      throw temporalRpcFailure("update", 14);
    },
    remove: async () => {},
  });
  const result = await syncUpdatedScheduledTask({
    db: client.db,
    workflowClient: workflowClientFor(sync),
    previous: { task: original },
    task: renamed,
  });
  expect(result).toEqual({ schedule: "pending" });
  expect(newerEntry).not.toBeNull();
  expect(await entryOf(original.id)).toEqual(newerEntry);
});

test("a stale success leaves a newer write's entry for the pump, a delete's included", async () => {
  if (!available) return;
  for (const newer of ["edit", "delete"] as const) {
    const original = await task();
    let newerEntry: Awaited<ReturnType<typeof entryOf>> = null;
    const removed: string[] = [];
    const sync = createTemporalScheduleSynchronizer({
      db: client.db,
      withDeadline,
      upsert: async () => {
        if (newerEntry) return;
        if (newer === "edit")
          await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
            schedule: { type: "interval", everySeconds: 7_200 },
          });
        else await deleteScheduledTask(client.db, workspace.workspaceId, original.id);
        newerEntry = await entryOf(original.id);
      },
      remove: async (id) => {
        removed.push(id);
      },
    });
    // The request's own sync of the create succeeds for the state it read.
    expect(
      await syncCreatedScheduledTask({
        db: client.db,
        workflowClient: workflowClientFor(sync),
        task: original,
      }),
    ).toEqual({ schedule: "synced" });
    expect(newerEntry).not.toBeNull();
    expect(await entryOf(original.id)).toEqual(newerEntry);
    // The pump then writes the newer state and settles it.
    await reconcileExhaustedScheduledTasks({
      db: client.db,
      sync: (pending) => sync.sync(pending),
    });
    expect(await outboxEntries(original.id)).toBe(0);
    expect(removed).toEqual(newer === "delete" ? [original.temporalScheduleId] : []);
  }
});

test("a write landing between a save and its sync is judged on its own, never as that save", async () => {
  if (!available) return;
  const original = await task(unbuildable);
  const paused = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
    status: "paused",
  });
  // A resume commits before the pause's sync takes the scheduler's lock.
  const resumed = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
    status: "active",
  });
  const resumeEntry = await entryOf(original.id);
  const { sync } = buildingSynchronizer();
  // The pause is kept on a rejection, but what the scheduler judged was the
  // resume: its entry is left as it was saved, not parked as failed.
  expect(
    await syncUpdatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(sync),
      previous: { task: original },
      task: paused,
    }),
  ).toEqual({ schedule: "pending" });
  expect(await entryOf(original.id)).toEqual(resumeEntry);
  expect(resumeEntry!.rejected).toBe(false);
  // The resume's own sync undoes it, as for any resume the scheduler rejects.
  await expect(
    syncUpdatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(sync),
      previous: { task: paused },
      task: resumed,
    }),
  ).rejects.toMatchObject({ persistenceRestored: true });
  expect((await getScheduledTask(client.db, workspace.workspaceId, original.id))?.status).toBe(
    "paused",
  );
  expect((await entryOf(original.id))?.rejected).toBe(false);
});

test("a spec refresh queued during a sync is left for the pump, which judges it", async () => {
  if (!available) return;
  const original = await task(unbuildable);
  const renamed = await updateScheduledTask(client.db, workspace.workspaceId, original.id, {
    name: "Renamed review",
  });
  let refreshed: Awaited<ReturnType<typeof entryOf>> = null;
  const { sync } = buildingSynchronizer(async () => {
    if (refreshed) return;
    // As the worker does when a fire finds its spec stale: same state, new id.
    await enqueueScheduledTaskScheduleReconciliation(client.db, workspace.workspaceId, original.id);
    refreshed = await entryOf(original.id);
  });
  expect(
    await syncUpdatedScheduledTask({
      db: client.db,
      workflowClient: workflowClientFor(sync),
      previous: { task: original },
      task: renamed,
    }),
  ).toEqual({ schedule: "pending" });
  expect(await entryOf(original.id)).toEqual(refreshed);
  await reconcileExhaustedScheduledTasks({
    db: client.db,
    sync: (pending) => sync.sync(pending),
    observability: { error: () => {}, warn: () => {} },
  });
  expect(
    await scheduledTaskScheduleRegistration(client.db, workspace.workspaceId, original.id),
  ).toBe("failed");
});

test("a failure the caller keeps is never acknowledged by the synchronizer", async () => {
  if (!available) return;
  const saved = await task();
  const before = await entryOf(saved.id);
  const sync = createTemporalScheduleSynchronizer({
    db: client.db,
    withDeadline,
    upsert: async () => {
      throw temporalRpcFailure("update", 14);
    },
    remove: async () => {},
  });
  await sync.sync(saved, async () => null);
  await expect(
    sync.sync(saved, async (_tx, error) => new ScheduledTaskSyncError(error, false)),
  ).rejects.toBeInstanceOf(ScheduledTaskSyncError);
  expect(before).not.toBeNull();
  expect(await entryOf(saved.id)).toEqual(before);
});
