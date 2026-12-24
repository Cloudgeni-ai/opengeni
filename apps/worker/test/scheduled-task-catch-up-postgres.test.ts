import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  AppSyncAction,
  CreateScheduledTaskRequest,
  type AccessGrant,
  type Permission,
  type ScheduledTask,
} from "@opengeni/contracts";
import { createValidatedScheduledTask } from "@opengeni/core";
import {
  claimScheduledTaskFire,
  createDb,
  listScheduledTaskRuns,
  markScheduledTaskTemporalSpecSynced,
  updateScheduledTask,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import {
  scheduledClockNextFireAt,
  scheduledFireNominalTime,
} from "../src/activities/scheduled-tasks/occurrence";
import type { ActivityServices } from "../src/activities/types";
import { readScheduledTaskClockRevision } from "../../../packages/db/test/helpers/scheduled-task-rows";

/**
 * Clock fires missed during an outage give one catch-up run, and a local time
 * the clocks repeat runs once (docs/scheduled-task-access.md, "Missed and
 * repeated fires"). App data syncs stand in for any scheduled run: their fire
 * records a run and hands it off without starting a chat.
 */

let shared: SharedTestDatabase;
let client: DbClient;
const bus = new MemoryEventBus();
const HOUR_MS = 60 * 60 * 1000;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("worker-scheduled-catch-up");
  if (!acquired) throw new Error("Scheduled fire catch-up requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

function settings() {
  return testSettings({ databaseUrl: shared.appUrl, sandboxBackend: "none" });
}

const scheduler = () =>
  createScheduledTaskActivities(
    async () =>
      ({
        settings: settings(),
        db: client.db,
        bus,
        wakeSessionWorkflow: async () => undefined,
      }) as unknown as ActivityServices,
  );

const KEY_PERMISSIONS: Permission[] = [
  "workspace:read",
  "scheduled_tasks:manage",
  "scheduled_tasks:run",
  "sessions:read",
  "sessions:create",
  "sessions:control",
];

async function syncTask(schedule: Record<string, unknown>) {
  const [account] = await shared.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('scheduled catch-up') returning id`;
  const [workspace] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'Team') returning id`;
  await shared.admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const key: AccessGrant = {
    accountId: account!.id,
    workspaceId: workspace!.id,
    subjectId: `api_key:${crypto.randomUUID()}`,
    principalKind: "api_key",
    permissions: KEY_PERMISSIONS,
  };
  const task = await createValidatedScheduledTask({
    settings: settings(),
    db: client.db,
    objectStorage: null,
    grant: key,
    payload: CreateScheduledTaskRequest.parse({
      name: "Orders sync",
      schedule,
      runMode: "new_session_per_run",
      overlapPolicy: "buffer_one",
      agentConfig: { prompt: "App data sync: Orders" },
    }),
  });
  const action = AppSyncAction.parse({
    kind: "app_sync",
    siteId: crypto.randomUUID(),
    collection: "orders",
    mode: "shared",
    ownerSubjectId: `user:${crypto.randomUUID()}`,
    tool: { serverId: "orders-server", toolName: "list_orders" },
    declaredTools: [],
    arguments: {},
    recordsPath: null,
    key: "id",
    fields: null,
  });
  await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql`update scheduled_tasks set action = ${sql.json(action)} where id = ${task.id}`;
  });
  return task as ScheduledTask;
}

/** Temporal's workflow id for a schedule's fire: the nominal time appended. */
function fireKey(task: ScheduledTask, firedAt: Date): string {
  return `${task.temporalScheduleId}-workflow-${firedAt.toISOString().replace(/\.\d{3}Z$/, "Z")}`;
}

function fire(task: ScheduledTask, firedAt: Date, clockRevision?: number) {
  return scheduler().dispatchScheduledTaskRun({
    workspaceId: task.workspaceId,
    taskId: task.id,
    triggerType: "scheduled",
    producerKey: fireKey(task, firedAt),
    ...(clockRevision === undefined ? {} : { clockRevision }),
  });
}

/** The clock revision the edited task's Temporal schedule carries in its fires. */
const currentClockRevision = (task: ScheduledTask) =>
  readScheduledTaskClockRevision(client.db, { workspaceId: task.workspaceId, taskId: task.id });

async function runCount(task: ScheduledTask) {
  return (await listScheduledTaskRuns(client.db, task.workspaceId, task.id)).length;
}

test("old clock fires cannot run a later one-shot, manual task or resumed clock", async () => {
  const task = await syncTask({ type: "interval", everySeconds: 3600 });
  const at = new Date(Math.ceil(Date.now() / HOUR_MS) * HOUR_MS);
  const edit = (change: Parameters<typeof updateScheduledTask>[3]) =>
    updateScheduledTask(client.db, task.workspaceId, task.id, change);
  const old = {
    workspaceId: task.workspaceId,
    taskId: task.id,
    triggerType: "scheduled" as const,
    producerKey: fireKey(task, at),
  };
  const dispatch = (clockRevision?: number) =>
    scheduler().dispatchScheduledTaskRun({
      ...old,
      ...(clockRevision === undefined ? {} : { clockRevision }),
    });
  const stale = { action: "blocked", reason: "scheduled_fire_obsolete" };
  await edit({
    schedule: {
      type: "once",
      runAt: new Date(at.getTime() + 8 * HOUR_MS).toISOString(),
      timeZone: "UTC",
    },
  });
  expect(await dispatch()).toEqual(stale);
  await edit({ schedule: { type: "manual" } });
  expect(await dispatch(1)).toEqual(stale);
  await edit({ schedule: task.schedule });
  await edit({ status: "paused" });
  await edit({ status: "active" });
  expect(await dispatch(3)).toEqual(stale);
  await scheduler().recordScheduledTaskDispatchFailure({ ...old, clockRevision: 3 });
  expect(await runCount(task)).toBe(0);
  await edit({ schedule: task.schedule, name: "New instructions", status: "active" });
  const accepted = await dispatch(5);
  expect(accepted).toMatchObject({ action: "handed_off" });
  await edit({ schedule: { type: "manual" } });
  expect(await dispatch(5)).toEqual(accepted);
  expect(await runCount(task)).toBe(1);
}, 180_000);

test("a fire waiting on a concurrent edit rechecks the committed clock under the task lock", async () => {
  const task = await syncTask({
    type: "once",
    runAt: new Date(Date.now() + HOUR_MS).toISOString(),
    timeZone: "UTC",
  });
  let delivery: ReturnType<typeof fire> | undefined;
  await shared.admin.begin(async (tx) => {
    const [editor] =
      await tx`select pg_backend_pid() as pid from scheduled_tasks where id = ${task.id} for update`;
    delivery = fire(task, new Date());
    for (let i = 0; i < 200; i++) {
      const [waiter] =
        await tx`select exists(select 1 from pg_stat_activity where ${editor!.pid}::int = any(pg_blocking_pids(pid))) as waiting`;
      if (waiter!.waiting) {
        await tx`update scheduled_tasks set schedule = '{"type":"manual"}'::jsonb where id = ${task.id}`;
        return;
      }
      await Bun.sleep(10);
    }
    throw new Error("No clock fire waited for the edit");
  });
  expect(await delivery).toEqual({ action: "blocked", reason: "scheduled_fire_obsolete" });
  expect(await runCount(task)).toBe(0);
}, 180_000);

test("the nominal time is read from the schedule's workflow id", () => {
  expect(
    scheduledFireNominalTime("scheduled-task-abc-workflow-2038-03-28T01:00:00Z")?.toISOString(),
  ).toBe("2038-03-28T01:00:00.000Z");
  expect(scheduledFireNominalTime("app-sync-test:7c1d")).toBeNull();
  expect(scheduledFireNominalTime("scheduled-task-event:2038-03-28T01:00:00")).toBeNull();
});

test("six hours of missed hourly fires give one catch-up run, in any order", async () => {
  const hour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
  // The fires of the last six hours, all still within Temporal's catch-up
  // window; the newest was due less than an hour ago.
  const missed = Array.from({ length: 6 }, (_, index) => new Date(hour - index * HOUR_MS));
  type Fired = { at: Date; result: { action: string; reason?: string; runId?: string } };
  const inSequence = async (task: ScheduledTask, times: Date[]) => {
    const fired: Fired[] = [];
    for (const at of times) fired.push({ at, result: (await fire(task, at)) as Fired["result"] });
    return fired;
  };
  const orders: Array<[string, (task: ScheduledTask) => Promise<Fired[]>]> = [
    [
      "all at once",
      async (task) =>
        await Promise.all(
          missed.map(async (at) => ({ at, result: (await fire(task, at)) as Fired["result"] })),
        ),
    ],
    ["oldest first", async (task) => await inSequence(task, [...missed].reverse())],
    ["newest first", async (task) => await inSequence(task, missed)],
  ];
  for (const [order, replay] of orders) {
    const task = await syncTask({ type: "interval", everySeconds: 3600 });
    const fired = await replay(task);
    const ran = fired.filter(({ result }) => result.action === "handed_off");
    expect({ order, ran: ran.length }).toEqual({ order, ran: 1 });
    expect(fired.filter(({ result }) => result.reason === "scheduled_fire_merged")).toHaveLength(5);
    expect(await runCount(task)).toBe(1);

    // A retried fire that ran hands off its run again; the next hour runs.
    expect(await fire(task, ran[0]!.at)).toEqual({
      action: "handed_off",
      runId: ran[0]!.result.runId!,
    });
    expect(await fire(task, new Date(hour + HOUR_MS))).toMatchObject({ action: "handed_off" });
    expect(await runCount(task)).toBe(2);
  }
}, 180_000);

test("on-time fires each run", async () => {
  const task = await syncTask({ type: "interval", everySeconds: 3600 });
  const next = Math.ceil(Date.now() / HOUR_MS) * HOUR_MS;
  for (let index = 0; index < 3; index += 1) {
    expect(await fire(task, new Date(next + index * HOUR_MS))).toMatchObject({
      action: "handed_off",
    });
  }
  expect(await runCount(task)).toBe(3);
}, 180_000);

test("a local time the clocks go back over runs once", async () => {
  // Fires are claimed against the database clock, so these nights must lie ahead
  // of it. 2038 has the same calendar as 2027.
  // 02:30 in Oslo happens twice on 31 October 2038: at 00:30 and 01:30 UTC.
  const task = await syncTask({
    type: "calendar",
    timeZone: "Europe/Oslo",
    hour: 2,
    minute: 30,
  });
  const first = await fire(task, new Date("2038-10-31T00:30:00Z"));
  expect(first).toMatchObject({ action: "handed_off" });
  expect(await fire(task, new Date("2038-10-31T01:30:00Z"))).toEqual({
    action: "blocked",
    reason: "scheduled_fire_merged",
  });
  // A retry of the fire that ran is the same run; the next day runs.
  expect(await fire(task, new Date("2038-10-31T00:30:00Z"))).toEqual(first);
  expect(await fire(task, new Date("2038-11-01T01:30:00Z"))).toMatchObject({
    action: "handed_off",
  });
  expect(await runCount(task)).toBe(2);
}, 180_000);

test("Temporal's extra fires on a clock-change night run once a day", async () => {
  // Real Temporal fires Oslo 01:30 at 01:30 summer time and again an hour
  // later (02:30 summer time) on 31 October 2038.
  const oslo = await syncTask({ type: "calendar", timeZone: "Europe/Oslo", hour: 1, minute: 30 });
  expect(await fire(oslo, new Date("2038-10-30T23:30:00Z"))).toMatchObject({
    action: "handed_off",
  });
  expect(await fire(oslo, new Date("2038-10-31T00:30:00Z"))).toEqual({
    action: "blocked",
    reason: "scheduled_fire_merged",
  });
  expect(await fire(oslo, new Date("2038-11-01T00:30:00Z"))).toMatchObject({
    action: "handed_off",
  });
  expect(await runCount(oslo)).toBe(2);

  // Lord Howe skips 02:00-02:30 on 3 October 2038: the spec's spring-forward
  // fire at 02:30 runs and Temporal's own match at 02:45 is the same run.
  const lordHowe = await syncTask({
    type: "calendar",
    timeZone: "Australia/Lord_Howe",
    hour: 2,
    minute: 15,
  });
  expect(await fire(lordHowe, new Date("2038-10-02T15:30:00Z"))).toMatchObject({
    action: "handed_off",
  });
  expect(await fire(lordHowe, new Date("2038-10-02T15:45:00Z"))).toEqual({
    action: "blocked",
    reason: "scheduled_fire_merged",
  });
  expect(await runCount(lordHowe)).toBe(1);

  // Oslo 02:00 fires only at its second copy (02:00 winter time): it runs.
  const osloTwo = await syncTask({ type: "calendar", timeZone: "Europe/Oslo", hour: 2, minute: 0 });
  expect(await fire(osloTwo, new Date("2038-10-30T00:00:00Z"))).toMatchObject({
    action: "handed_off",
  });
  expect(await fire(osloTwo, new Date("2038-10-31T01:00:00Z"))).toMatchObject({
    action: "handed_off",
  });
  expect(await runCount(osloTwo)).toBe(2);
}, 180_000);

test("a fire of the earlier time processed after an edit leaves the new time's run", async () => {
  // Daily 09:00 in Oslo (summer time, UTC+2) moved to 15:00 on Tuesday
  // 15 June 2038 while Temporal's 09:00 fire waited to be processed.
  const task = await syncTask({ type: "calendar", timeZone: "Europe/Oslo", hour: 9, minute: 0 });
  expect(await fire(task, new Date("2038-06-14T07:00:00Z"))).toMatchObject({
    action: "handed_off",
  });
  await updateScheduledTask(client.db, task.workspaceId, task.id, {
    schedule: { type: "calendar", timeZone: "Europe/Oslo", hour: 15, minute: 0 },
  });
  // The queued 09:00 fire, processed now, belongs to the old schedule.
  expect(await fire(task, new Date("2038-06-15T07:00:00Z"))).toEqual({
    action: "blocked",
    reason: "scheduled_fire_obsolete",
  });
  // 15:00 is a run of its own, not the queued 09:00 fire's.
  expect(
    await fire(task, new Date("2038-06-15T13:00:00Z"), await currentClockRevision(task)),
  ).toMatchObject({ action: "handed_off" });
  expect(await runCount(task)).toBe(2);
}, 180_000);

test("on the day the clocks go back, a fire of the earlier time leaves the new time's run", async () => {
  // Daily 09:01 in Oslo moved to 09:02 on 31 October 2038, hours after the
  // clocks went back (winter time, UTC+1), while Temporal's 09:01 fire waited
  // to be processed: neither is an extra clock-change fire.
  const task = await syncTask({ type: "calendar", timeZone: "Europe/Oslo", hour: 9, minute: 1 });
  expect(await fire(task, new Date("2038-10-30T07:01:00Z"))).toMatchObject({
    action: "handed_off",
  });
  await updateScheduledTask(client.db, task.workspaceId, task.id, {
    schedule: { type: "calendar", timeZone: "Europe/Oslo", hour: 9, minute: 2 },
  });
  // The queued 09:01 fire, processed now, belongs to the old schedule.
  expect(await fire(task, new Date("2038-10-31T08:01:00Z"))).toEqual({
    action: "blocked",
    reason: "scheduled_fire_obsolete",
  });
  // 09:02 is a run of its own, not the queued 09:01 fire's.
  expect(
    await fire(task, new Date("2038-10-31T08:02:00Z"), await currentClockRevision(task)),
  ).toMatchObject({ action: "handed_off" });
  expect(await runCount(task)).toBe(2);
}, 180_000);

test("a calendar fire asks for its Temporal spec to be written again until it is", async () => {
  const task = await syncTask({ type: "calendar", timeZone: "Europe/Oslo", hour: 2, minute: 30 });
  const outbox = async () =>
    (
      await shared.admin<{ count: number }[]>`
        select count(*)::int as count from scheduled_task_schedule_outbox where task_id = ${task.id}`
    )[0]!.count;
  await shared.admin`delete from scheduled_task_schedule_outbox where task_id = ${task.id}`;
  await fire(task, new Date("2038-03-01T01:30:00Z"));
  expect(await outbox()).toBe(1);

  await shared.admin`delete from scheduled_task_schedule_outbox where task_id = ${task.id}`;
  await markScheduledTaskTemporalSpecSynced(client.db, {
    workspaceId: task.workspaceId,
    taskId: task.id,
  });
  await fire(task, new Date("2038-03-02T01:30:00Z"));
  expect(await outbox()).toBe(0);

  // A spec written over a year ago is written again.
  await shared.admin`update scheduled_task_fire_state
    set temporal_spec_synced_at = now() - interval '400 days' where task_id = ${task.id}`;
  await fire(task, new Date("2038-03-03T01:30:00Z"));
  expect(await outbox()).toBe(1);
}, 180_000);

test("a calendar schedule's next fire follows its own time zone's day lengths", () => {
  const next = (schedule: Record<string, unknown>, firedAt: string) =>
    scheduledClockNextFireAt(
      { type: "calendar", hour: 3, minute: 30, ...schedule } as Parameters<
        typeof scheduledClockNextFireAt
      >[0],
      new Date(firedAt),
    ).toISOString();
  // Troll moves its clocks forward by two hours: 03:30 on 28 March 2038 is
  // 22 hours after 03:30 the day before.
  expect(next({ timeZone: "Antarctica/Troll" }, "2038-03-27T03:30:00Z")).toBe(
    "2038-03-28T01:30:00.000Z",
  );
  // 02:30 is skipped in Oslo on 28 March 2038 and runs at 03:00 instead.
  expect(next({ timeZone: "Europe/Oslo", hour: 2 }, "2038-03-27T01:30:00Z")).toBe(
    "2038-03-28T01:00:00.000Z",
  );
  // 02:30 happens twice in Oslo on 31 October 2038; the first one is the fire.
  expect(next({ timeZone: "Europe/Oslo", hour: 2 }, "2038-10-30T00:30:00Z")).toBe(
    "2038-10-31T00:30:00.000Z",
  );
  // Weekdays only: Friday's fire is followed by Monday's.
  expect(
    next(
      { timeZone: "America/New_York", daysOfWeek: ["MONDAY", "FRIDAY"] },
      "2038-01-08T08:30:00Z",
    ),
  ).toBe("2038-01-11T08:30:00.000Z");
  expect(
    scheduledClockNextFireAt(
      { type: "interval", everySeconds: 3600 },
      new Date("2038-01-01T00:00:00Z"),
    ).toISOString(),
  ).toBe("2038-01-01T01:00:00.000Z");
});

test("a missed fire followed by a shorter day still gives one catch-up run", async () => {
  // Two daily fires 22 hours apart, as across Troll's two-hour clock change,
  // both missed and replayed oldest first half an hour after the second.
  const task = await syncTask({ type: "calendar", timeZone: "UTC", hour: 3, minute: 30 });
  const now = Date.now();
  const earlier = new Date(now - 22.5 * HOUR_MS);
  const later = new Date(now - 0.5 * HOUR_MS);
  const claim = (firedAt: Date, nextFireAt: Date, localTime: string) =>
    claimScheduledTaskFire(client.db, {
      workspaceId: task.workspaceId,
      taskId: task.id,
      firedAt,
      nextFireAt,
      localTime,
    });
  expect((await claim(earlier, later, "2038-03-27T03:30")).runs).toBe(true);
  expect(
    (await claim(later, new Date(later.getTime() + 24 * HOUR_MS), "2038-03-28T03:30")).runs,
  ).toBe(false);
}, 180_000);
