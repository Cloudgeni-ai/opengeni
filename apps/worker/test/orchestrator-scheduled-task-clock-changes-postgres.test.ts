import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  AppSyncAction,
  CreateScheduledTaskRequest,
  type AccessGrant,
  type Permission,
  type ScheduledTask,
  type ScheduledTaskScheduleSpec,
} from "@opengeni/contracts";
import {
  createValidatedScheduledTask,
  scheduledTaskLocalMinute,
  scheduledTaskSpringForwardFires,
} from "@opengeni/core";
import {
  createDb,
  getScheduledTaskWithClockIncludingDeleted,
  listScheduledTaskRuns,
  updateScheduledTask,
  type DbClient,
} from "@opengeni/db";
import {
  advanceScheduledTaskFires,
  appliedScheduleOf,
  applyScheduledTaskSchedule,
  compileScheduledTaskSpec,
  createOrchestratedScheduleSynchronizer,
  lockScheduledTaskOrchestration,
  moveScheduledTaskSchedule,
  nextScheduleTimeAfterMs,
  readScheduledTaskOrchestration,
  saveScheduledTaskOrchestration,
  scheduledActionWorkflowId,
  withScheduledTaskScope,
  type CompiledCalendar,
  type CompiledScheduleSpec,
  type ScheduledFireJobs,
  type ScheduledTaskOrchestration,
  type ScheduledTaskTemporalPort,
  type TemporalScheduleSnapshot,
} from "@opengeni/orchestrator/testing";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

/**
 * Postgres-owned calendar and interval schedules fire across downtime and
 * clock changes as Temporal-owned ones do (docs/scheduled-task-access.md,
 * "Missed and repeated fires"; docs/postgres-orchestrator.md): one catch-up
 * run after downtime under every overlap policy, once when the clocks go
 * back, at the first minute after the skip when they go forward, and the
 * same across a handover in either direction on such a night. The engine's
 * own fire passes start the fires; the worker's real fire activity claims
 * them (app data syncs stand in for any run).
 */

let shared: SharedTestDatabase;
let client: DbClient;
const bus = new MemoryEventBus();
// Fires are claimed against the database's real clock, which merges overdue ones,
// so the nights below must lie ahead of it. 2038 has the same calendar as 2027.
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("worker-orchestrator-clock-changes");
  if (!acquired) throw new Error("Scheduled fire clock changes require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

const settings = () => testSettings({ databaseUrl: shared.appUrl, sandboxBackend: "none" });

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

/** The row's overlap policy; an app data sync task itself only takes skip or buffer_one. */
type Overlap = ScheduledTaskOrchestration["overlapPolicy"];

async function syncTask(schedule: Record<string, unknown>, overlap: Overlap = "buffer_one") {
  const [account] = await shared.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('clock changes') returning id`;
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
      overlapPolicy: overlap === "skip" ? "skip" : "buffer_one",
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
  await shared.admin`delete from scheduled_task_schedule_outbox where task_id = ${task.id}`;
  return task as ScheduledTask;
}

type FireResult = { action: string; reason?: string; runId?: string };

/** Run one fire the engine started, as its job does: the workflow id is the producer key. */
async function fire(task: ScheduledTask, workflowId: string): Promise<FireResult> {
  const clockRevision = startedClockRevisions.get(workflowId);
  return (await scheduler().dispatchScheduledTaskRun({
    workspaceId: task.workspaceId,
    taskId: task.id,
    triggerType: "scheduled",
    producerKey: workflowId,
    ...(clockRevision === undefined ? {} : { clockRevision }),
  })) as FireResult;
}

const runCount = async (task: ScheduledTask) =>
  (await listScheduledTaskRuns(client.db, task.workspaceId, task.id)).length;

/** The clock revision each fire the engine started carries in its input. */
const startedClockRevisions = new Map<string, number>();

/** Job queue stand-in: records the fires the engine starts; nothing is running. */
function recordingJobs() {
  const started: string[] = [];
  const jobs = {
    async startWorkflow(request: { workflowId: string; input?: { clockRevision?: number } }) {
      if (started.includes(request.workflowId)) return "already_started";
      started.push(request.workflowId);
      if (request.input?.clockRevision !== undefined) {
        startedClockRevisions.set(request.workflowId, request.input.clockRevision);
      }
      return "started";
    },
    async latestRun(workflowId: string) {
      return started.includes(workflowId) ? "COMPLETED" : null;
    },
  } as unknown as ScheduledFireJobs;
  return { jobs, started };
}

function ownedRow(
  task: ScheduledTask,
  sinceMs: number,
  overlapPolicy: ScheduledTaskOrchestration["overlapPolicy"],
): ScheduledTaskOrchestration {
  return {
    taskId: task.id,
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    backend: "postgres",
    temporalScheduleId: task.temporalScheduleId,
    appliedSchedule: task.schedule,
    overlapPolicy,
    paused: false,
    appliedClockRevision: 0,
    nextFireAtMs: sinceMs,
    processedThroughMs: sinceMs,
    specUpdatedAtMs: sinceMs,
    bufferedFireAtMs: null,
    runningFireKey: null,
    remainingActions: null,
    claimUntilMs: null,
    handover: null,
  };
}

/** The engine's fire pass on a row it owns, at `nowMs`. */
async function tick(
  task: ScheduledTask,
  jobs: ScheduledFireJobs,
  nowMs: number,
  row?: ScheduledTaskOrchestration,
): Promise<ScheduledTaskOrchestration> {
  return await withScheduledTaskScope(client.db, task, async (tx) => {
    const current = row ?? (await lockScheduledTaskOrchestration(tx, task.id));
    if (!current) throw new Error("no orchestration row");
    const advanced = await advanceScheduledTaskFires({ tx, jobs, row: current, nowMs });
    await saveScheduledTaskOrchestration(tx, advanced.row);
    return advanced.row;
  });
}

const nominalOf = (workflowId: string) =>
  Date.parse(/-(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/.exec(workflowId)![1]!);

const daily = (timeZone: string, hour: number, minute: number, daysOfWeek?: string[]) =>
  ({
    type: "calendar",
    timeZone,
    hour,
    minute,
    ...(daysOfWeek ? { daysOfWeek } : {}),
  }) as Extract<ScheduledTaskScheduleSpec, { type: "calendar" }>;

const MONTHS = [
  "JANUARY",
  "FEBRUARY",
  "MARCH",
  "APRIL",
  "MAY",
  "JUNE",
  "JULY",
  "AUGUST",
  "SEPTEMBER",
  "OCTOBER",
  "NOVEMBER",
  "DECEMBER",
];

/**
 * The Temporal Schedule the API writes for a calendar schedule at `nowMs`
 * (temporalScheduleSpec in apps/api): Temporal's literal calendar plus a
 * dated entry at the first minute after each coming skip.
 */
function temporalSpecOf(
  schedule: Extract<ScheduledTaskScheduleSpec, { type: "calendar" }>,
  nowMs: number,
): CompiledScheduleSpec {
  const compiled = compileScheduledTaskSpec(schedule)!;
  const calendars: CompiledCalendar[] = compiled.calendars.map((calendar) => ({
    ...calendar,
    clockChanges: false,
  }));
  for (const extra of scheduledTaskSpringForwardFires(
    schedule,
    new Date(nowMs),
    new Date(nowMs + 3 * 365 * DAY_MS),
  )) {
    calendars.push({
      timeZone: schedule.timeZone,
      year: extra.year,
      month: MONTHS.indexOf(extra.month) + 1,
      dayOfMonth: extra.dayOfMonth,
      daysOfWeek: null,
      hour: extra.hour,
      minute: extra.minute,
      second: 0,
      clockChanges: false,
    });
  }
  return { ...compiled, calendars };
}

function timesOf(spec: CompiledScheduleSpec, startMs: number, endMs: number): number[] {
  const times: number[] = [];
  for (let at = nextScheduleTimeAfterMs(spec, startMs); at !== null && at <= endMs;) {
    times.push(at);
    at = nextScheduleTimeAfterMs(spec, at);
  }
  return times;
}

describe("the Postgres calculator and the API's Temporal spec", () => {
  const cases: Array<[string, Extract<ScheduledTaskScheduleSpec, { type: "calendar" }>]> = [
    ["Oslo 02:30", daily("Europe/Oslo", 2, 30)],
    ["Oslo 02:30 on Sundays", daily("Europe/Oslo", 2, 30, ["SUNDAY"])],
    ["Oslo 02:30 on weekdays", daily("Europe/Oslo", 2, 30, ["MONDAY", "FRIDAY"])],
    ["New York 02:00", daily("America/New_York", 2, 0)],
    ["New York 01:30", daily("America/New_York", 1, 30)],
    ["Lord Howe 02:15", daily("Australia/Lord_Howe", 2, 15)],
    ["Chatham 03:00", daily("Pacific/Chatham", 3, 0)],
    ["Santiago 00:00", daily("America/Santiago", 0, 0)],
    ["Troll 02:30", daily("Antarctica/Troll", 2, 30)],
    ["Kolkata 09:15", daily("Asia/Kolkata", 9, 15)],
  ];
  const fromMs = Date.parse("2027-01-01T00:00:00Z");
  const untilMs = Date.parse("2029-12-01T00:00:00Z");

  for (const [name, schedule] of cases) {
    test(`${name}: every fire is one the Temporal Schedule makes, skipped days included`, () => {
      const postgres = timesOf(compileScheduledTaskSpec(schedule)!, fromMs, untilMs);
      const temporal = new Set(timesOf(temporalSpecOf(schedule, fromMs), fromMs, untilMs));
      expect(postgres.filter((at) => !temporal.has(at)).map((at) => new Date(at))).toEqual([]);

      // The fires at another local time than the schedule's are exactly the
      // API's spring-forward entries.
      const scheduled = `${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")}`;
      const moved = postgres
        .map((at) => scheduledTaskLocalMinute(new Date(at), schedule.timeZone))
        .filter((local) => !local.endsWith(`T${scheduled}`));
      const springForward = scheduledTaskSpringForwardFires(
        schedule,
        new Date(fromMs),
        new Date(untilMs),
      ).map(
        (entry) =>
          `${entry.year}-${String(MONTHS.indexOf(entry.month) + 1).padStart(2, "0")}-${String(entry.dayOfMonth).padStart(2, "0")}T${String(entry.hour).padStart(2, "0")}:${String(entry.minute).padStart(2, "0")}`,
      );
      expect(moved).toEqual(springForward);
      // Each local day the schedule runs on has a fire.
      const days = new Set(
        postgres.map((at) =>
          scheduledTaskLocalMinute(new Date(at), schedule.timeZone).slice(0, 10),
        ),
      );
      if (!schedule.daysOfWeek) expect(days.size).toBeGreaterThan(1_050);
    });
  }
});

describe("downtime", () => {
  for (const overlap of ["skip", "buffer_one", "allow_all"] as const) {
    test(`six missed hourly fires give one catch-up run (${overlap})`, async () => {
      const task = await syncTask({ type: "interval", everySeconds: 3600 }, overlap);
      const { jobs, started } = recordingJobs();
      // Hourly fires fall on the hour: at a quarter to, six and a half hours
      // span six of them (from half past, seven). The last one has passed and
      // the next is still ahead.
      const nowMs = Math.floor(Date.now() / HOUR_MS) * HOUR_MS + 45 * 60_000;
      // Down for six and a half hours: six fires were missed.
      let row = await tick(task, jobs, nowMs, ownedRow(task, nowMs - 6.5 * HOUR_MS, overlap));
      const results: FireResult[] = [];
      for (const workflowId of started) results.push(await fire(task, workflowId));
      // A buffered fire starts once the running one ended.
      row = await tick(task, jobs, nowMs + 1_000);
      for (const workflowId of started.slice(results.length)) {
        results.push(await fire(task, workflowId));
      }
      expect(started.length).toBe(overlap === "allow_all" ? 6 : overlap === "buffer_one" ? 2 : 1);
      expect(results.filter((result) => result.action === "handed_off")).toHaveLength(1);
      expect(results.filter((result) => result.reason === "scheduled_fire_merged")).toHaveLength(
        started.length - 1,
      );
      expect(await runCount(task)).toBe(1);
      expect(row.bufferedFireAtMs).toBeNull();

      // The fire that ran claimed its own nominal time, read from its workflow id.
      const ran = started[results.findIndex((result) => result.action === "handed_off")]!;
      const [state] = await shared.admin<{ last_fire_at: Date }[]>`
        select last_fire_at from scheduled_task_fire_state where task_id = ${task.id}`;
      expect(state!.last_fire_at.getTime()).toBe(nominalOf(ran));

      // The next fire on time runs as usual.
      const next = nextScheduleTimeAfterMs(compileScheduledTaskSpec(task.schedule)!, nowMs)!;
      expect(
        await fire(task, scheduledActionWorkflowId(task.temporalScheduleId, next)),
      ).toMatchObject({ action: "handed_off" });
      expect(await runCount(task)).toBe(2);
    }, 180_000);
  }
});

describe("clock changes", () => {
  /** Fires the engine starts for a schedule it owns over (fromMs, toMs], ticking every 10 minutes. */
  async function firesOver(
    schedule: Record<string, unknown>,
    fromMs: number,
    toMs: number,
    overlap: Overlap = "allow_all",
  ) {
    const task = await syncTask(schedule, overlap);
    const { jobs, started } = recordingJobs();
    await tick(task, jobs, fromMs, ownedRow(task, fromMs, overlap));
    for (let at = fromMs + 10 * 60_000; at <= toMs; at += 10 * 60_000) await tick(task, jobs, at);
    const results: FireResult[] = [];
    for (const workflowId of started) results.push(await fire(task, workflowId));
    return { task, started, results };
  }

  test("a local time the clocks go back over runs once", async () => {
    // 01:30 in New York happens twice on 7 November 2038: at 05:30 and 06:30 UTC.
    for (const policy of ["allow_all", "buffer_one", "skip"] as const) {
      const { task, started, results } = await firesOver(
        daily("America/New_York", 1, 30),
        Date.parse("2038-11-06T12:00:00Z"),
        Date.parse("2038-11-07T12:00:00Z"),
        policy,
      );
      expect(started.map(nominalOf).map((at) => new Date(at).toISOString())).toEqual([
        "2038-11-07T05:30:00.000Z",
        "2038-11-07T06:30:00.000Z",
      ]);
      expect(results.map((result) => result.action)).toEqual(["handed_off", "blocked"]);
      expect(results[1]!.reason).toBe("scheduled_fire_merged");
      expect(await runCount(task)).toBe(1);
    }
    // Oslo's 01:30 is not fired again at 02:30 summer time (Temporal's extra pass).
    const oslo = await firesOver(
      daily("Europe/Oslo", 1, 30),
      Date.parse("2038-10-30T12:00:00Z"),
      Date.parse("2038-10-31T12:00:00Z"),
    );
    expect(oslo.started.map(nominalOf).map((at) => new Date(at).toISOString())).toEqual([
      "2038-10-30T23:30:00.000Z",
    ]);
    expect(await runCount(oslo.task)).toBe(1);
  }, 180_000);

  test("a local time the clocks skip runs at the first minute after the skip", async () => {
    const nominal = async (schedule: Record<string, unknown>, fromIso: string, toIso: string) => {
      const { task, started, results } = await firesOver(
        schedule,
        Date.parse(fromIso),
        Date.parse(toIso),
      );
      expect(results.every((result) => result.action === "handed_off")).toBe(true);
      expect(await runCount(task)).toBe(started.length);
      const [state] = await shared.admin<{ last_fire_local_time: string }[]>`
        select last_fire_local_time from scheduled_task_fire_state where task_id = ${task.id}`;
      return {
        fires: started.map(nominalOf).map((at) => new Date(at).toISOString()),
        localTime: state?.last_fire_local_time ?? null,
      };
    };
    // 02:30 does not exist in Oslo on 28 March 2038: it runs at 03:00 (01:00 UTC).
    expect(
      await nominal(daily("Europe/Oslo", 2, 30), "2038-03-27T12:00:00Z", "2038-03-28T12:00:00Z"),
    ).toEqual({ fires: ["2038-03-28T01:00:00.000Z"], localTime: "2038-03-28T03:00" });
    // Lord Howe skips 02:00-02:30 on 3 October 2038: 02:15 runs at 02:30.
    expect(
      await nominal(
        daily("Australia/Lord_Howe", 2, 15),
        "2038-10-02T12:00:00Z",
        "2038-10-03T12:00:00Z",
      ),
    ).toEqual({ fires: ["2038-10-02T15:30:00.000Z"], localTime: "2038-10-03T02:30" });
    // Not on a day the schedule does not run (28 March 2038 is a Sunday).
    expect(
      await nominal(
        daily("Europe/Oslo", 2, 30, ["SATURDAY", "MONDAY"]),
        "2038-03-27T12:00:00Z",
        "2038-03-29T12:00:00Z",
      ),
    ).toEqual({ fires: ["2038-03-29T00:30:00.000Z"], localTime: "2038-03-29T02:30" });
  }, 180_000);

  test("a Postgres-owned calendar schedule never asks for a Temporal spec", async () => {
    const task = await syncTask(daily("Europe/Oslo", 2, 30));
    const { jobs } = recordingJobs();
    const synchronizer = createOrchestratedScheduleSynchronizer({
      db: client.db,
      jobs,
      primary: "postgres",
      temporal: null,
      logger: quiet,
    });
    await synchronizer.sync(task);
    const row = await withScheduledTaskScope(client.db, task, (tx) =>
      readScheduledTaskOrchestration(tx, task.id),
    );
    expect(row?.backend).toBe("postgres");
    await shared.admin`delete from scheduled_task_schedule_outbox where task_id = ${task.id}`;
    for (const at of ["2038-03-27T01:30:00Z", "2038-03-28T01:00:00Z", "2038-03-29T00:30:00Z"]) {
      expect(
        await fire(task, scheduledActionWorkflowId(task.temporalScheduleId, Date.parse(at))),
      ).toMatchObject({ action: "handed_off" });
    }
    const [outbox] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from scheduled_task_schedule_outbox where task_id = ${task.id}`;
    expect(outbox!.count).toBe(0);
  }, 180_000);
});

describe("schedule edits", () => {
  /** The API's synchronizer applying the task's current schedule at `nowMs`. */
  async function applyEdit(task: ScheduledTask, jobs: ScheduledFireJobs, nowMs: number) {
    await withScheduledTaskScope(client.db, task, async (tx) => {
      // The schedule and its clock revision in one snapshot, as the synchronizer reads them.
      const current = await getScheduledTaskWithClockIncludingDeleted(
        tx,
        task.workspaceId,
        task.id,
      );
      const row = await lockScheduledTaskOrchestration(tx, task.id);
      const applied = await applyScheduledTaskSchedule({
        tx,
        jobs,
        identity: {
          taskId: task.id,
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          temporalScheduleId: task.temporalScheduleId,
        },
        row,
        applied: appliedScheduleOf(current!),
        clockRevision: current!.clockRevision,
        nowMs,
      });
      await saveScheduledTaskOrchestration(tx, applied.row);
    });
  }

  /**
   * A daily schedule in Oslo moved from `before` to `after` local time, after
   * the engine started the fire at `queuedIso` and before that fire ran; the
   * edit lands at `editIso`. The fire the day before ran as usual.
   */
  async function editRace(input: {
    before: [number, number];
    after: [number, number];
    previousIso: string;
    queuedIso: string;
    editIso: string;
    nextIso: string;
  }) {
    const task = await syncTask(daily("Europe/Oslo", ...input.before));
    const { jobs, started } = recordingJobs();
    const sinceMs = Date.parse(input.previousIso) - 10 * 60_000;
    await tick(task, jobs, sinceMs, ownedRow(task, sinceMs, "buffer_one"));
    await tick(task, jobs, Date.parse(input.previousIso) + 30_000);
    expect(await fire(task, started[0]!)).toMatchObject({ action: "handed_off" });
    await tick(task, jobs, Date.parse(input.queuedIso) + 30_000);
    expect(started.map(nominalOf).map((at) => new Date(at).toISOString())).toEqual([
      new Date(input.previousIso).toISOString(),
      new Date(input.queuedIso).toISOString(),
    ]);

    await updateScheduledTask(client.db, task.workspaceId, task.id, {
      schedule: daily("Europe/Oslo", ...input.after),
    });
    await applyEdit(task, jobs, Date.parse(input.editIso));
    // The queued fire, processed now, belongs to the old schedule.
    expect(await fire(task, started[1]!)).toEqual({
      action: "blocked",
      reason: "scheduled_fire_obsolete",
    });

    await tick(task, jobs, Date.parse(input.nextIso) + 30_000);
    expect(
      started
        .slice(2)
        .map(nominalOf)
        .map((at) => new Date(at).toISOString()),
    ).toEqual([new Date(input.nextIso).toISOString()]);
    // The new time is a run of its own, not the queued fire's.
    expect(await fire(task, started[2]!)).toMatchObject({ action: "handed_off" });
    expect(await runCount(task)).toBe(2);
  }

  test("a fire of the earlier time processed after an edit leaves the new time's run", async () => {
    // Daily 09:00 (summer time, UTC+2) moved to 15:00 on Tuesday 15 June 2038.
    await editRace({
      before: [9, 0],
      after: [15, 0],
      previousIso: "2038-06-14T07:00:00Z",
      queuedIso: "2038-06-15T07:00:00Z",
      editIso: "2038-06-15T08:00:00Z",
      nextIso: "2038-06-15T13:00:00Z",
    });
  }, 180_000);

  test("on the day the clocks go back, a fire of the earlier time leaves the new time's run", async () => {
    // Daily 09:01 moved to 09:02 on 31 October 2038, hours after the clocks
    // went back (winter time, UTC+1): neither is an extra clock-change fire.
    await editRace({
      before: [9, 1],
      after: [9, 2],
      previousIso: "2038-10-30T07:01:00Z",
      queuedIso: "2038-10-31T08:01:00Z",
      editIso: "2038-10-31T08:01:40Z",
      nextIso: "2038-10-31T08:02:00Z",
    });
  }, 180_000);

  /**
   * Daily 09:00 Oslo (summer time, UTC+2) edited to 15:00 on Tuesday 15 June
   * 2038 at 06:50 UTC, before the edit is applied, so the engine still
   * computes 09:00 local from its applied schedule. A Temporal Schedule
   * written before the edit fires that time too, with the old revision,
   * and its fire is obsolete (main's #8936). `reach` brings the old time's
   * fire about while the edit is not applied yet.
   */
  async function staleApply(
    reach: (task: ScheduledTask, jobs: ScheduledFireJobs) => Promise<void>,
  ) {
    const task = await syncTask(daily("Europe/Oslo", 9, 0));
    const { jobs, started } = recordingJobs();
    const sinceMs = Date.parse("2038-06-14T07:00:00Z") - 10 * 60_000;
    await tick(task, jobs, sinceMs, ownedRow(task, sinceMs, "buffer_one"));
    await tick(task, jobs, Date.parse("2038-06-14T07:00:30Z"));
    expect(await fire(task, started[0]!)).toMatchObject({ action: "handed_off" });

    await updateScheduledTask(client.db, task.workspaceId, task.id, {
      schedule: daily("Europe/Oslo", 15, 0),
    });
    await reach(task, jobs);
    expect(started.slice(1).map((id) => new Date(nominalOf(id)).toISOString())).toEqual([
      "2038-06-15T07:00:00.000Z",
    ]);
    expect(await fire(task, started[1]!)).toEqual({
      action: "blocked",
      reason: "scheduled_fire_obsolete",
    });

    // Once applied, the new time fires with the edit's revision and runs.
    await applyEdit(task, jobs, Date.parse("2038-06-15T08:00:00Z"));
    await tick(task, jobs, Date.parse("2038-06-15T13:00:30Z"));
    expect(started.slice(2).map((id) => new Date(nominalOf(id)).toISOString())).toEqual([
      "2038-06-15T13:00:00.000Z",
    ]);
    expect(await fire(task, started[2]!)).toMatchObject({ action: "handed_off" });
    expect(await runCount(task)).toBe(2);
  }

  test("a fire of the old time ticked after an edit committed but before it is applied creates no run", async () => {
    await staleApply(async (task, jobs) => {
      const old = await tick(task, jobs, Date.parse("2038-06-15T07:00:30Z"));
      expect(old.appliedSchedule).toEqual(daily("Europe/Oslo", 9, 0));
    });
  }, 180_000);

  test("a fire of the old time from a late sync's pass over the old schedule creates no run", async () => {
    // No tick before the synchronizer applies the edit at 07:10 UTC: its
    // first pass fires what came due under the old schedule.
    await staleApply(async (task, jobs) => {
      await applyEdit(task, jobs, Date.parse("2038-06-15T07:10:00Z"));
    });
  }, 180_000);

  test("with Temporal unreachable side by side, the old time's fire during the outage creates no run", async () => {
    // The synchronizer removes a leftover Temporal Schedule before applying
    // the edit; with Temporal down that fails, the edit stays pending, and
    // the row keeps the old time for the whole outage.
    await staleApply(async (task, jobs) => {
      const synchronizer = createOrchestratedScheduleSynchronizer({
        db: client.db,
        jobs,
        primary: "postgres",
        temporal: {
          withDeadline: async <T>(_deadline: number, work: () => Promise<T>) => await work(),
          remove: async () => {
            throw new Error("Temporal is unreachable");
          },
        } as unknown as ScheduledTaskTemporalPort,
        logger: quiet,
      });
      await expect(synchronizer.sync(task)).rejects.toThrow("Temporal is unreachable");
      const old = await tick(task, jobs, Date.parse("2038-06-15T07:00:30Z"));
      expect(old.appliedSchedule).toEqual(daily("Europe/Oslo", 9, 0));
    });
  }, 180_000);

  /**
   * An hourly BUFFER_ONE schedule whose 07:00 UTC fire (15 June 2038) still
   * runs at 08:00, so 08:00 waits in the buffer; `edit` changes the task at
   * 08:05 and the synchronizer applies it at 08:10, before 07:00's fire ends.
   */
  async function bufferedAcrossEdit(edit: (task: ScheduledTask) => Promise<void>) {
    const task = await syncTask({ type: "interval", everySeconds: 3600 }, "buffer_one");
    const { jobs: recording, started } = recordingJobs();
    const running = new Set<string>();
    const jobs = {
      startWorkflow: recording.startWorkflow,
      async latestRun(workflowId: string) {
        if (running.has(workflowId)) return "RUNNING";
        return recording.latestRun(workflowId);
      },
    } as unknown as ScheduledFireJobs;
    const sinceMs = Date.parse("2038-06-15T06:50:00Z");
    await tick(task, jobs, sinceMs, ownedRow(task, sinceMs, "buffer_one"));
    await tick(task, jobs, Date.parse("2038-06-15T07:00:30Z"));
    expect(started.map((id) => new Date(nominalOf(id)).toISOString())).toEqual([
      "2038-06-15T07:00:00.000Z",
    ]);
    running.add(started[0]!);
    const waiting = await tick(task, jobs, Date.parse("2038-06-15T08:00:30Z"));
    expect(waiting.bufferedFireAtMs).toBe(Date.parse("2038-06-15T08:00:00Z"));
    expect(started).toHaveLength(1);

    await edit(task);
    await applyEdit(task, jobs, Date.parse("2038-06-15T08:10:00Z"));
    // 07:00's fire ends; the next pass sees nothing running.
    running.delete(started[0]!);
    return { task, jobs, started };
  }

  test("an occurrence buffered behind a running fire is dropped by a timing edit; the one-shot runs at its time", async () => {
    const { task, jobs, started } = await bufferedAcrossEdit(async (edited) => {
      await updateScheduledTask(client.db, edited.workspaceId, edited.id, {
        schedule: { type: "once", runAt: "2038-06-15T10:00:00Z", timeZone: "UTC" },
      });
    });
    const row = await tick(task, jobs, Date.parse("2038-06-15T08:10:30Z"));
    expect(row.bufferedFireAtMs).toBeNull();
    expect(started).toHaveLength(1);

    await tick(task, jobs, Date.parse("2038-06-15T10:00:30Z"));
    expect(started.slice(1).map((id) => new Date(nominalOf(id)).toISOString())).toEqual([
      "2038-06-15T10:00:00.000Z",
    ]);
    expect(await fire(task, started[1]!)).toMatchObject({ action: "handed_off" });
  }, 180_000);

  test("an occurrence buffered behind a running fire survives a sync that keeps the clock", async () => {
    // A name change leaves the clock revision as it is.
    const { task, jobs, started } = await bufferedAcrossEdit(async (edited) => {
      await updateScheduledTask(client.db, edited.workspaceId, edited.id, {
        name: "Orders sync 2",
      });
    });
    const row = await tick(task, jobs, Date.parse("2038-06-15T08:10:30Z"));
    expect(started.slice(1).map((id) => new Date(nominalOf(id)).toISOString())).toEqual([
      "2038-06-15T08:00:00.000Z",
    ]);
    expect(row.bufferedFireAtMs).toBeNull();
    expect(await fire(task, started[1]!)).toMatchObject({ action: "handed_off" });
  }, 180_000);
});

/**
 * A Temporal Schedule as the handover sees it, running on a simulated clock
 * with the spec the API writes. Its fires are collected like the engine's.
 * Like the Temporal scheduler it searches each next time from where it last
 * woke: its creation, then each nominal time (a paused schedule wakes and
 * drops it). Temporal's search started inside a repeated hour can fire a
 * later local time (Oslo's 02:30 at 03:30); the simulation keeps that.
 */
function simulatedTemporal(
  task: ScheduledTask,
  clock: { nowMs: number },
  started: string[],
): ScheduledTaskTemporalPort & { runTo(toMs: number): void } {
  const schedule = task.schedule as Extract<ScheduledTaskScheduleSpec, { type: "calendar" }>;
  let state: {
    spec: CompiledScheduleSpec;
    paused: boolean;
    createdAtMs: number;
    processedMs: number;
    lastActionMs: number | null;
  } | null = null;
  const start = (nominalMs: number) => {
    const id = scheduledActionWorkflowId(task.temporalScheduleId, nominalMs);
    if (!started.includes(id)) started.push(id);
  };
  return {
    async withDeadline(_deadline, work) {
      return await work();
    },
    async upsert() {
      if (!state) {
        state = {
          spec: temporalSpecOf(schedule, clock.nowMs),
          paused: false,
          createdAtMs: clock.nowMs,
          processedMs: clock.nowMs,
          lastActionMs: null,
        };
      }
    },
    async remove() {
      state = null;
    },
    async describe(): Promise<TemporalScheduleSnapshot | null> {
      if (!state) return null;
      return {
        paused: state.paused,
        note: null,
        remainingActions: null,
        runningActions: 0,
        lastActionScheduledMs: state.lastActionMs,
        nextActionMs: nextScheduleTimeAfterMs(state.spec, state.processedMs),
        createdAtMs: state.createdAtMs,
        lastUpdatedAtMs: null,
      };
    },
    async pause() {
      if (state) state.paused = true;
    },
    async backfill(_id, range) {
      if (!state) throw new Error("no schedule");
      for (const at of timesOf(state.spec, range.startMs - 1, range.endMs)) start(at);
    },
    async listScheduledTaskSchedules() {
      return [];
    },
    runTo(toMs: number) {
      if (!state) return;
      for (const at of timesOf(state.spec, state.processedMs, toMs)) {
        if (!state.paused) {
          start(at);
          state.lastActionMs = at;
        }
        state.processedMs = at;
      }
    },
  };
}

describe("handover across a clock-change night", () => {
  const STEP_MS = 10 * 60_000;
  const nights: Array<[string, ReturnType<typeof daily>, string, string]> = [
    // Spring forward: 02:30 runs at 03:00 (01:00 UTC).
    [
      "Oslo 02:30, 28 March 2038",
      daily("Europe/Oslo", 2, 30),
      "2038-03-28T00:00:00Z",
      "2038-03-28T02:00:00Z",
    ],
    // Spring forward on Lord Howe: 02:15 runs at 02:30 (15:30 UTC).
    [
      "Lord Howe 02:15, 3 October 2038",
      daily("Australia/Lord_Howe", 2, 15),
      "2038-10-02T15:00:00Z",
      "2038-10-02T16:00:00Z",
    ],
    // Fall back: 01:30 happens at 05:30 and 06:30 UTC.
    [
      "New York 01:30, 7 November 2038",
      daily("America/New_York", 1, 30),
      "2038-11-07T05:00:00Z",
      "2038-11-07T07:00:00Z",
    ],
    // Fall back: 02:30 happens at 00:30 and 01:30 UTC; both engines fire 01:30.
    [
      "Oslo 02:30, 31 October 2038",
      daily("Europe/Oslo", 2, 30),
      "2038-10-31T00:00:00Z",
      "2038-10-31T02:00:00Z",
    ],
  ];

  for (const [name, schedule, firstMove, lastMove] of nights) {
    for (const direction of ["postgres", "temporal"] as const) {
      test(`${name}: moving to ${direction} at any time of the night keeps one run a day`, async () => {
        const firstMs = Date.parse(firstMove);
        const lastMs = Date.parse(lastMove);
        for (let moveMs = firstMs; moveMs <= lastMs; moveMs += 20 * 60_000) {
          const task = await syncTask(schedule, "buffer_one");
          const { jobs, started } = recordingJobs();
          const clock = { nowMs: moveMs - 1.5 * DAY_MS };
          const endMs = moveMs + 1.5 * DAY_MS;
          const temporal = simulatedTemporal(task, clock, started);
          const context = {
            db: client.db,
            jobs,
            temporal,
            logger: quiet,
            clockMs: async () => clock.nowMs,
          };
          const from = direction === "postgres" ? "temporal" : "postgres";
          // The source engine owns the schedule from a day and a half before.
          if (from === "temporal") await temporal.upsert(task);
          else
            expect((await moveScheduledTaskSchedule(context, task, "postgres")).owner).toBe(
              "postgres",
            );
          const runEngines = async (toMs: number) => {
            // Only the moves between these runs and the engine's own ticks
            // change the row, so it is read once per run and then carried
            // from each tick's result instead of read again every step.
            let row = await withScheduledTaskScope(client.db, task, (tx) =>
              readScheduledTaskOrchestration(tx, task.id),
            );
            for (let at = clock.nowMs + STEP_MS; at <= toMs; at += STEP_MS) {
              clock.nowMs = at;
              temporal.runTo(at);
              if (row?.backend === "postgres" && row.handover === null)
                row = await tick(task, jobs, at);
            }
            clock.nowMs = toMs;
          };
          await runEngines(moveMs);
          temporal.runTo(moveMs);
          // As the handover sweep does: a deferred move is tried again on its next pass.
          let moved = await moveScheduledTaskSchedule(context, task, direction);
          while (moved.state === "deferred" && clock.nowMs < endMs) {
            await runEngines(clock.nowMs + STEP_MS);
            moved = await moveScheduledTaskSchedule(context, task, direction);
          }
          expect({ moveMs: new Date(moveMs), moved }).toEqual({
            moveMs: new Date(moveMs),
            moved: { owner: direction, state: "settled" },
          });
          await runEngines(endMs);

          const results: Array<{ local: string; result: FireResult }> = [];
          for (const workflowId of [...started].sort((a, b) => nominalOf(a) - nominalOf(b))) {
            results.push({
              local: scheduledTaskLocalMinute(new Date(nominalOf(workflowId)), schedule.timeZone),
              result: await fire(task, workflowId),
            });
          }
          const ranDays = results
            .filter(({ result }) => result.action === "handed_off")
            .map(({ local }) => local.slice(0, 10));
          const expectedDays = [-1, 0, 1].map((offset) =>
            scheduledTaskLocalMinute(new Date(moveMs + offset * DAY_MS), schedule.timeZone).slice(
              0,
              10,
            ),
          );
          // One run on each local day around the move: none missed, none twice.
          expect({ moveMs: new Date(moveMs), ranDays }).toEqual({
            moveMs: new Date(moveMs),
            ranDays: [...new Set(expectedDays)].sort(),
          });
          expect(await runCount(task)).toBe(ranDays.length);
        }
      }, 600_000);
    }
  }
});
