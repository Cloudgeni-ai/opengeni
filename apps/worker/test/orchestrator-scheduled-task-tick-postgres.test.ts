import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import {
  compileScheduledTaskSpec,
  scheduledActionWorkflowId,
  scheduleMatchingTimes,
} from "@opengeni/core";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import {
  ORCHESTRATOR_JOB_QUEUES,
  OrchestratorJobs,
  orchestratorJobsSchema,
  orchestratorPgBossOptions,
  PgBoss,
} from "@opengeni/db/orchestrator-jobs";
import {
  databaseClockMs,
  nudgeScheduledTaskFire,
  readScheduledTaskOrchestration,
  saveScheduledTaskOrchestration,
  SCHEDULED_TASK_ORCHESTRATION_ROUTINES,
  withScheduledTaskScope,
  type ScheduledTaskOrchestration,
} from "@opengeni/db/orchestrator-schedules";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { runScheduledTaskTick, startScheduledTaskTick } from "../src/orchestrator/schedules";

// The Postgres orchestrator's user-schedule tick on PostgreSQL with real
// pg-boss jobs, on the restricted runtime role (docs/postgres-orchestrator.md §2.4).

const SCHEMA = "og_tick";
const QUEUE = ORCHESTRATOR_JOB_QUEUES.control;
const MINUTE = 60_000;

let shared: RestrictedRuntimeTestDatabase | null = null;
let first: DbClient | null = null;
let second: DbClient | null = null;
let boss: PgBoss | null = null;
let jobs: OrchestratorJobs | null = null;
let secondJobs: OrchestratorJobs | null = null;
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("scheduled-task-tick", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  // As the grant migration will.
  await shared.admin.unsafe(
    `GRANT EXECUTE ON FUNCTION ${SCHEDULED_TASK_ORCHESTRATION_ROUTINES.join(", ")} TO opengeni_app`,
  );
  first = createDb(shared.appUrl, { max: 6, searchPath: SCHEMA });
  second = createDb(shared.appUrl, { max: 6, searchPath: SCHEMA });
  // The API's send-only options, with the two values the base commit sets
  // outside pg-boss 12's limits corrected as W2's later revision does.
  const { warningQueueSize: _warningQueueSize, ...options } = orchestratorPgBossOptions({
    db: first.db,
    dbSchema: SCHEMA,
    role: "api",
  }) as ConstructorParameters<typeof PgBoss>[0] & { warningQueueSize?: number };
  boss = new PgBoss({ ...options, cronMonitorIntervalSeconds: 30 });
  await boss.start();
  jobs = new OrchestratorJobs(boss, first.db, { dbSchema: SCHEMA });
  secondJobs = new OrchestratorJobs(boss, second.db, { dbSchema: SCHEMA });
}, 300_000);

afterAll(async () => {
  await boss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  await first?.close();
  await second?.close();
  await shared?.release();
}, 120_000);

type Workspace = { accountId: string; workspaceId: string; subjectId: string };

async function workspace(): Promise<Workspace> {
  const access = await bootstrapWorkspace(first!.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Schedule tick",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Schedule tick",
    subjectId: crypto.randomUUID(),
  });
  return access.workspaceGrants[0]!;
}

async function task(scope: Workspace): Promise<ScheduledTask> {
  return await createScheduledTask(first!.db, {
    ...scope,
    name: "Ticked review",
    status: "active",
    schedule: { type: "interval", everySeconds: 60 },
    temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "buffer_one",
    agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
    metadata: {},
    createdBy: { kind: "subject", subjectId: scope.subjectId },
  });
}

async function dbNow(): Promise<number> {
  return await databaseClockMs(first!.db);
}

/** A Postgres-owned row whose schedule last processed `sinceMs` and is due now. */
async function owned(
  of: ScheduledTask,
  sinceMs: number,
  patch: Partial<ScheduledTaskOrchestration> = {},
): Promise<ScheduledTaskOrchestration> {
  const saved: ScheduledTaskOrchestration = {
    taskId: of.id,
    accountId: of.accountId,
    workspaceId: of.workspaceId,
    backend: "postgres",
    temporalScheduleId: of.temporalScheduleId,
    appliedSchedule: of.schedule,
    overlapPolicy: "allow_all",
    paused: false,
    nextFireAtMs: sinceMs,
    processedThroughMs: sinceMs,
    specUpdatedAtMs: sinceMs,
    bufferedFireAtMs: null,
    runningFireKey: null,
    remainingActions: null,
    claimUntilMs: null,
    handover: null,
    ...patch,
  };
  await withScheduledTaskScope(first!.db, of, (tx) => saveScheduledTaskOrchestration(tx, saved));
  return saved;
}

async function current(of: ScheduledTask) {
  return await withScheduledTaskScope(first!.db, of, (tx) =>
    readScheduledTaskOrchestration(tx, of.id),
  );
}

/** Make a row claimable again (time passing for the claim). */
async function due(of: ScheduledTask) {
  await shared!.admin`
    update scheduled_task_orchestration
    set next_fire_at = now() - interval '1 second', claim_until = null
    where task_id = ${of.id}::uuid`;
}

async function firedKeys(of: ScheduledTask): Promise<string[]> {
  const rows = await shared!.admin.unsafe<{ key: string }[]>(
    `select singleton_key as key from ${orchestratorJobsSchema(SCHEMA)}.job
     where name = $1 and singleton_key like $2 order by singleton_key`,
    [QUEUE, `${of.temporalScheduleId}-workflow-%`],
  );
  return rows.map((row) => row.key);
}

/** End every running fire, as the fire job does when its run is dispatched. */
async function finishFires(): Promise<number> {
  const fetched = (await boss!.fetch(QUEUE, { batchSize: 500 })) ?? [];
  for (const job of fetched) {
    // No output: latestRun reads a completed job without a failed outcome as COMPLETED.
    await boss!.complete(QUEUE, job.id);
  }
  return fetched.length;
}

const ids = (of: ScheduledTask, times: number[]) =>
  times.map((time) => scheduledActionWorkflowId(of.temporalScheduleId, time));
const expectedTimes = (fromMs: number, toMs: number) =>
  scheduleMatchingTimes({ type: "interval", everySeconds: 60 }, fromMs, toMs);

describe("scheduled task tick", () => {
  test("fires each due nominal time once, with Temporal's action ids, in the row's transaction", async () => {
    if (!shared || !first || !jobs) return;
    const scope = await workspace();
    const subject = await task(scope);
    const since = (await dbNow()) - 5 * MINUTE - 5_000;
    await owned(subject, since);
    const tick = await runScheduledTaskTick({ db: first.db, jobs, logger: quiet });
    const after = await current(subject);
    const expected = ids(subject, expectedTimes(since, after!.processedThroughMs));
    expect(expected.length).toBeGreaterThanOrEqual(5);
    expect(tick.started.filter((id) => id.startsWith(subject.temporalScheduleId))).toEqual(
      expected,
    );
    expect(await firedKeys(subject)).toEqual([...expected].sort());
    const [job] = await shared.admin.unsafe<{ data: { workflowType: string; input: unknown } }[]>(
      `select data from ${orchestratorJobsSchema(SCHEMA)}.job where singleton_key = $1`,
      [expected[0]],
    );
    expect(job!.data.workflowType).toBe("scheduledTaskFireWorkflow");
    expect(job!.data.input).toEqual({
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      taskId: subject.id,
      triggerType: "scheduled",
    });
    expect(after!.nextFireAtMs).toBe(
      scheduleMatchingTimes(
        subject.schedule,
        after!.processedThroughMs,
        Number.MAX_SAFE_INTEGER,
        1,
      )[0]!,
    );
    expect(compileScheduledTaskSpec(subject.schedule)!.intervals[0]!.everySeconds).toBe(60);
    expect(after!.claimUntilMs).toBeNull();
    // Not due again until its next time: another tick starts nothing.
    const idle = await runScheduledTaskTick({ db: first.db, jobs, logger: quiet });
    expect(idle.started.filter((id) => id.startsWith(subject.temporalScheduleId))).toEqual([]);
  });

  test("two ticking processes never fire a nominal time twice", async () => {
    if (!shared || !first || !second || !jobs || !secondJobs) return;
    const scopes = [await workspace(), await workspace()];
    const since = (await dbNow()) - 10 * MINUTE;
    const tasks: ScheduledTask[] = [];
    for (let index = 0; index < 16; index += 1) {
      const subject = await task(scopes[index % 2]!);
      tasks.push(subject);
      await owned(subject, since);
    }
    const run = async (db: DbClient, queue: OrchestratorJobs) => {
      for (let round = 0; round < 40; round += 1) {
        const tick = await runScheduledTaskTick({
          db: db.db,
          jobs: queue,
          limit: 3,
          logger: quiet,
        });
        if (tick.claimed === 0) return;
      }
    };
    await Promise.all([
      run(first, jobs),
      run(second, secondJobs),
      run(first, jobs),
      run(second, secondJobs),
    ]);
    // Force every row due again at once and race again at the same instant:
    // the row lock and the re-check start nothing new.
    for (const subject of tasks) await due(subject);
    const at = await dbNow();
    await Promise.all(
      [first, second, first, second].map((db, index) =>
        runScheduledTaskTick({
          db: db.db,
          jobs: index % 2 ? secondJobs! : jobs!,
          nowMs: at - 1,
          logger: quiet,
        }),
      ),
    );
    for (const subject of tasks) {
      const keys = await firedKeys(subject);
      const row = await current(subject);
      expect(new Set(keys).size).toBe(keys.length);
      expect(keys).toEqual(ids(subject, expectedTimes(since, row!.processedThroughMs)).sort());
      expect(keys.length).toBeGreaterThanOrEqual(10);
    }
  });

  test("SKIP starts nothing while the last fire runs, and the next time after it ends", async () => {
    if (!shared || !first || !jobs) return;
    await finishFires();
    const scope = await workspace();
    const subject = await task(scope);
    const now = await dbNow();
    await owned(subject, now - 3 * MINUTE, { overlapPolicy: "skip" });
    await runScheduledTaskTick({ db: first.db, jobs, logger: quiet });
    const firstFire = ids(subject, expectedTimes(now - 3 * MINUTE, now)).slice(0, 1);
    expect(await firedKeys(subject)).toEqual(firstFire);
    expect((await current(subject))!.runningFireKey).toBe(firstFire[0]!);

    await due(subject);
    await runScheduledTaskTick({ db: first.db, jobs, nowMs: now + 2 * MINUTE, logger: quiet });
    expect(await firedKeys(subject)).toEqual(firstFire);

    expect(await finishFires()).toBeGreaterThanOrEqual(1);
    await due(subject);
    await runScheduledTaskTick({ db: first.db, jobs, nowMs: now + 4 * MINUTE, logger: quiet });
    const keys = await firedKeys(subject);
    expect(keys).toHaveLength(2);
    // The first time after the skipped ones.
    const row = await current(subject);
    expect(row!.runningFireKey).toBe(
      ids(subject, expectedTimes(now + 2 * MINUTE, now + 4 * MINUTE)).slice(0, 1)[0]!,
    );
  });

  test("BUFFER_ONE keeps one time while a fire runs and starts it once the fire's end nudges the row", async () => {
    if (!shared || !first || !jobs) return;
    await finishFires();
    const scope = await workspace();
    const subject = await task(scope);
    const now = await dbNow();
    // Exactly one time due: the last minute boundary.
    const boundary = Math.floor(now / MINUTE) * MINUTE;
    await owned(subject, boundary - 1_000, { overlapPolicy: "buffer_one" });
    await runScheduledTaskTick({ db: first.db, jobs, logger: quiet });
    expect(await firedKeys(subject)).toEqual(ids(subject, [boundary]));
    const fired = await current(subject);

    await due(subject);
    await runScheduledTaskTick({ db: first.db, jobs, nowMs: now + 3 * MINUTE, logger: quiet });
    const waiting = await current(subject);
    const buffered = expectedTimes(fired!.processedThroughMs, now + 3 * MINUTE)[0]!;
    expect(waiting!.bufferedFireAtMs).toBe(buffered);
    // The buffer recheck, or the next nominal time when that comes first.
    const nextNominal = Math.floor((now + 3 * MINUTE) / MINUTE) * MINUTE + MINUTE;
    expect(waiting!.nextFireAtMs).toBe(Math.min(now + 3 * MINUTE + 15_000, nextNominal));
    expect(await firedKeys(subject)).toHaveLength(1);

    await finishFires();
    expect(await nudgeScheduledTaskFire(first.db, { ...scope, taskId: subject.id })).toBe(true);
    const tick = await runScheduledTaskTick({
      db: first.db,
      jobs,
      nowMs: now + 3 * MINUTE + 1_000,
      logger: quiet,
    });
    expect(tick.started).toEqual(ids(subject, [buffered]));
    expect((await current(subject))!.bufferedFireAtMs).toBeNull();
  });

  test("a capped pass leaves the rest due for the next tick", async () => {
    if (!shared || !first || !jobs) return;
    const scope = await workspace();
    const subject = await task(scope);
    const since = (await dbNow()) - 10 * MINUTE - 1_000;
    await owned(subject, since);
    await runScheduledTaskTick({ db: first.db, jobs, maxEntriesPerTask: 4, logger: quiet });
    expect(await firedKeys(subject)).toHaveLength(4);
    const row = await current(subject);
    expect(row!.nextFireAtMs).toBeLessThanOrEqual(await dbNow());
    await runScheduledTaskTick({ db: first.db, jobs, maxEntriesPerTask: 4, logger: quiet });
    await runScheduledTaskTick({ db: first.db, jobs, maxEntriesPerTask: 4, logger: quiet });
    const keys = await firedKeys(subject);
    expect(keys).toEqual(
      ids(subject, expectedTimes(since, (await current(subject))!.processedThroughMs)).sort(),
    );
    expect(keys.length).toBeGreaterThanOrEqual(10);
  });

  test("a fire already started under the same id is not started again", async () => {
    if (!shared || !first || !jobs) return;
    const scope = await workspace();
    const subject = await task(scope);
    const now = await dbNow();
    const times = expectedTimes(now - 2 * MINUTE, now);
    // Another producer (a boundary fire) already started the first time.
    await jobs.startWorkflow({
      workflowType: "scheduledTaskFireWorkflow",
      workflowId: ids(subject, times)[0]!,
      input: {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        taskId: subject.id,
        triggerType: "scheduled",
      },
      idReusePolicy: "REJECT_DUPLICATE",
    });
    await owned(subject, now - 2 * MINUTE);
    await runScheduledTaskTick({ db: first.db, jobs, logger: quiet });
    expect(await firedKeys(subject)).toEqual(ids(subject, times).sort());
  });

  test("a deleted or paused task fires nothing; a deleted one loses its row", async () => {
    if (!shared || !first || !jobs) return;
    const scope = await workspace();
    const deleted = await task(scope);
    const paused = await task(scope);
    const now = await dbNow();
    await owned(deleted, now - 3 * MINUTE);
    await owned(paused, now - 3 * MINUTE, { paused: true });
    await shared.admin`update scheduled_tasks set status = 'paused', deleted_at = now() where id = ${deleted.id}::uuid`;
    await runScheduledTaskTick({ db: first.db, jobs, logger: quiet });
    expect(await firedKeys(deleted)).toEqual([]);
    expect(await current(deleted)).toBeNull();
    expect(await firedKeys(paused)).toEqual([]);
    expect((await current(paused))!.nextFireAtMs).toBeNull();
  });

  test("the tick loop fires due rows until closed", async () => {
    if (!shared || !first || !jobs) return;
    const scope = await workspace();
    const subject = await task(scope);
    await owned(subject, (await dbNow()) - 2 * MINUTE - 1_000);
    const loop = startScheduledTaskTick({ db: first.db, jobs, intervalMs: 100, logger: quiet });
    const deadline = Date.now() + 10_000;
    while ((await firedKeys(subject)).length < 2 && Date.now() < deadline) await Bun.sleep(100);
    await loop.close();
    expect((await firedKeys(subject)).length).toBeGreaterThanOrEqual(2);
  });

  test("while the grant is withheld the tick reports itself unavailable, then fires once granted", async () => {
    if (!shared || !first || !jobs) return;
    const scope = await workspace();
    const subject = await task(scope);
    await owned(subject, (await dbNow()) - 2 * MINUTE - 1_000);
    await shared.admin.unsafe(
      `REVOKE EXECUTE ON FUNCTION ${SCHEDULED_TASK_ORCHESTRATION_ROUTINES.join(", ")} FROM opengeni_app`,
    );
    const lines: Array<{ level: string; message: string }> = [];
    const record = (level: string) => (message?: unknown) =>
      void lines.push({ level, message: String(message) });
    const availability: boolean[] = [];
    const loop = startScheduledTaskTick({
      db: first.db,
      jobs,
      intervalMs: 50,
      grantRecheckMs: 100,
      withheldLogIntervalMs: 0,
      onAvailability: (available) => void availability.push(available),
      logger: { info: record("info"), warn: record("warn"), error: record("error") },
    });
    try {
      await Bun.sleep(400);
      expect(loop.available()).toBe(false);
      expect(availability.length).toBeGreaterThanOrEqual(2);
      expect(availability.every((available) => !available)).toBe(true);
      expect(await firedKeys(subject)).toEqual([]);
      // Postgres-only (no Temporal keeps the schedules): an error naming the migration.
      const withheld = lines.filter((line) => line.message.includes("grant migration"));
      expect(withheld.length).toBeGreaterThanOrEqual(2);
      expect(withheld.every((line) => line.level === "error")).toBe(true);
    } finally {
      await shared.admin.unsafe(
        `GRANT EXECUTE ON FUNCTION ${SCHEDULED_TASK_ORCHESTRATION_ROUTINES.join(", ")} TO opengeni_app`,
      );
    }
    const deadline = Date.now() + 10_000;
    while ((await firedKeys(subject)).length < 2 && Date.now() < deadline) await Bun.sleep(100);
    await loop.close();
    expect(loop.available()).toBe(true);
    expect(availability.at(-1)).toBe(true);
    expect((await firedKeys(subject)).length).toBeGreaterThanOrEqual(2);
    expect(lines.some((line) => line.level === "info" && line.message.includes("fire again"))).toBe(
      true,
    );
  });
});
