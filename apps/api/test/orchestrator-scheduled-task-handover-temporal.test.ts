import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import { scheduledActionWorkflowId, scheduleMatchingTimes } from "@opengeni/core";
import { advanceScheduledTaskFires } from "@opengeni/core/orchestrator-schedules";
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
  Client,
  Connection,
  ScheduleNotFoundError,
  WorkflowNotFoundError,
  type ScheduleOptions,
} from "@temporalio/client";
import { temporalOverlapPolicy, temporalScheduleSpec } from "../src/index";
import {
  moveScheduledTaskSchedule,
  runScheduledTaskHandoverSweep,
  type ScheduledTaskHandoverContext,
} from "../src/orchestrator/scheduled-task-handover";
import { createOrchestratedScheduleSynchronizer } from "../src/orchestrator/scheduled-task-sync";
import {
  createTemporalSchedulePort,
  type ScheduledTaskTemporalPort,
} from "../src/orchestrator/scheduled-task-temporal-port";

// Moving scheduled tasks between a real Temporal server and the Postgres
// orchestrator (docs/postgres-orchestrator.md §3): every nominal time is
// started by exactly one backend, and a handover resumes after a crash.
// No Temporal worker runs, so a workflow a schedule starts stays running
// until the test terminates it.

const SCHEMA = "og_handover";
const QUEUE = ORCHESTRATOR_JOB_QUEUES.control;
const TASK_QUEUE = `w2s-handover-${crypto.randomUUID()}`;
const temporalAddress = process.env.OPENGENI_TEST_TEMPORAL_ADDRESS;

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let boss: PgBoss | null = null;
let jobs: OrchestratorJobs | null = null;
let connection: Connection | null = null;
let temporal: Client | null = null;
let port: ScheduledTaskTemporalPort | null = null;
let scope: { accountId: string; workspaceId: string; subjectId: string };

beforeAll(async () => {
  if (!temporalAddress) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error(
        "Set OPENGENI_TEST_TEMPORAL_ADDRESS to a Temporal dev server for the handover tests",
      );
    }
    return;
  }
  shared = await acquireRestrictedRuntimeTestDatabase("scheduled-task-handover", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 8, searchPath: SCHEMA });
  // The API's send-only options.
  boss = new PgBoss(orchestratorPgBossOptions({ db: client.db, dbSchema: SCHEMA, role: "api" }));
  await boss.start();
  jobs = new OrchestratorJobs(boss, client.db, { dbSchema: SCHEMA });
  connection = await Connection.connect({ address: temporalAddress });
  temporal = new Client({ connection, namespace: "default" });
  port = createTemporalSchedulePort({
    schedule: temporal.schedule,
    withDeadline: (deadline, work) => temporal!.withDeadline(deadline, work),
    upsert: upsertSchedule,
    remove: async (temporalScheduleId) => {
      try {
        await temporal!.schedule.getHandle(temporalScheduleId).delete();
      } catch (error) {
        if (!(error instanceof ScheduleNotFoundError)) throw error;
      }
    },
  });
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Schedule handover",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Schedule handover",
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

/** The API's Temporal upsert (createTemporalWorkflowClient), on this test's task queue. */
async function upsertSchedule(subject: ScheduledTask): Promise<void> {
  const options: ScheduleOptions = {
    scheduleId: subject.temporalScheduleId,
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
    state: {
      paused: subject.status === "paused",
      ...(subject.schedule.type === "once" ? { remainingActions: 1 } : {}),
    },
  };
  try {
    await temporal!.schedule.getHandle(subject.temporalScheduleId).update(() => ({
      spec: options.spec,
      action: options.action,
      policies: options.policies!,
      state: options.state ?? {},
    }));
  } catch (error) {
    if (!(error instanceof ScheduleNotFoundError)) throw error;
    await temporal!.schedule.create(options);
  }
}

async function task(
  everySeconds: number,
  overlapPolicy: ScheduledTask["overlapPolicy"],
): Promise<ScheduledTask> {
  return await createScheduledTask(client!.db, {
    ...scope,
    name: "Handed-over review",
    status: "active",
    schedule: { type: "interval", everySeconds },
    temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy,
    agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
    metadata: {},
    createdBy: { kind: "subject", subjectId: scope.subjectId },
  });
}

function context(overrides: Partial<ScheduledTaskTemporalPort> = {}): ScheduledTaskHandoverContext {
  return { db: client!.db, jobs: jobs!, temporal: { ...port!, ...overrides } };
}

async function row(of: ScheduledTask) {
  return await withScheduledTaskScope(client!.db, of, (tx) =>
    readScheduledTaskOrchestration(tx, of.id),
  );
}

/** One pass of the worker tick for one task (claim aside). */
async function tick(of: ScheduledTask): Promise<void> {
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

async function tickFor(of: ScheduledTask, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await tick(of);
    await Bun.sleep(200);
  }
}

async function postgresFired(of: ScheduledTask): Promise<Set<string>> {
  const rows = await shared!.admin.unsafe<{ key: string }[]>(
    `select singleton_key as key from ${orchestratorJobsSchema(SCHEMA)}.job
     where name = $1 and singleton_key like $2`,
    [QUEUE, `${of.temporalScheduleId}-workflow-%`],
  );
  return new Set(rows.map((entry) => entry.key));
}

async function temporalStarted(id: string): Promise<boolean> {
  try {
    await temporal!.workflow.getHandle(id).describe();
    return true;
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return false;
    throw error;
  }
}

/** Take a finished test's task out of later sweeps. */
async function retire(of: ScheduledTask) {
  await shared!.admin`
    update scheduled_tasks set status = 'paused', deleted_at = now() where id = ${of.id}::uuid`;
  await shared!.admin`delete from scheduled_task_orchestration where task_id = ${of.id}::uuid`;
  await port!.remove(of.temporalScheduleId);
}

async function terminateRunning(of: ScheduledTask, fromMs: number, toMs: number) {
  for (const time of scheduleMatchingTimes(of.schedule, fromMs - 1_000, toMs)) {
    const id = scheduledActionWorkflowId(of.temporalScheduleId, time);
    try {
      await temporal!.workflow.getHandle(id).terminate("test: the fire ended");
    } catch {
      // Not started, or already closed.
    }
  }
}

/**
 * Which backend started each nominal time in (fromMs, toMs]: every time
 * exactly one unless `allowNone` (SKIP may legitimately skip times).
 */
async function ledger(of: ScheduledTask, fromMs: number, toMs: number) {
  const postgres = await postgresFired(of);
  const entries: Array<{ time: string; temporal: boolean; postgres: boolean }> = [];
  for (const time of scheduleMatchingTimes(of.schedule, fromMs, toMs)) {
    const id = scheduledActionWorkflowId(of.temporalScheduleId, time);
    entries.push({
      time: new Date(time).toISOString(),
      temporal: await temporalStarted(id),
      postgres: postgres.has(id),
    });
  }
  return {
    entries,
    doubles: entries.filter((entry) => entry.temporal && entry.postgres),
    misses: entries.filter((entry) => !entry.temporal && !entry.postgres),
    temporal: entries.filter((entry) => entry.temporal).length,
    postgres: entries.filter((entry) => entry.postgres).length,
  };
}

describe("scheduled task handover with a real Temporal server", () => {
  test("Temporal to Postgres through the routed sync: every nominal time starts exactly once", async () => {
    if (!client || !port) return;
    const subject = await task(2, "allow_concurrent");
    await upsertSchedule(subject);
    const createdAtMs = (await port.describe(subject.temporalScheduleId))!.createdAtMs;
    await Bun.sleep(5_000);
    const sync = createOrchestratedScheduleSynchronizer({
      db: client.db,
      jobs: jobs!,
      primary: "postgres",
      temporal: port,
    });
    await sync.sync(subject);
    expect(await port.describe(subject.temporalScheduleId)).toBeNull();
    const moved = await row(subject);
    expect(moved).toMatchObject({
      backend: "postgres",
      handover: null,
      overlapPolicy: "allow_all",
    });
    await tickFor(subject, 5_000);
    const endMs = (await row(subject))!.processedThroughMs;
    const result = await ledger(subject, createdAtMs, endMs);
    expect(result.doubles).toEqual([]);
    expect(result.misses).toEqual([]);
    expect(result.temporal).toBeGreaterThanOrEqual(2);
    expect(result.postgres).toBeGreaterThanOrEqual(2);
    await terminateRunning(subject, createdAtMs, endMs);
    await retire(subject);
  }, 60_000);

  test("a handover waits for a running SKIP fire, then hands over without a double start", async () => {
    if (!client || !port) return;
    const subject = await task(3, "skip");
    await upsertSchedule(subject);
    const createdAtMs = (await port.describe(subject.temporalScheduleId))!.createdAtMs;
    // The first fire starts and, with no worker, keeps running.
    const deadline = Date.now() + 10_000;
    while (
      (await port.describe(subject.temporalScheduleId))!.runningActions === 0 &&
      Date.now() < deadline
    ) {
      await Bun.sleep(250);
    }
    expect(await moveScheduledTaskSchedule(context(), subject, "postgres")).toEqual({
      owner: "temporal",
      state: "deferred",
    });
    expect(await row(subject)).toBeNull();
    expect((await port.describe(subject.temporalScheduleId))!.paused).toBe(false);

    let moved = { owner: "temporal", state: "deferred" } as Awaited<
      ReturnType<typeof moveScheduledTaskSchedule>
    >;
    for (let attempt = 0; attempt < 10 && moved.state !== "settled"; attempt += 1) {
      await terminateRunning(subject, createdAtMs, Date.now());
      moved = await moveScheduledTaskSchedule(context(), subject, "postgres");
    }
    expect(moved).toEqual({ owner: "postgres", state: "settled" });
    await tickFor(subject, 7_000);
    const endMs = (await row(subject))!.processedThroughMs;
    const result = await ledger(subject, createdAtMs, endMs);
    expect(result.doubles).toEqual([]);
    expect(result.temporal).toBeGreaterThanOrEqual(1);
    expect(result.postgres).toBeGreaterThanOrEqual(1);
    await terminateRunning(subject, createdAtMs, endMs);
    await retire(subject);
  }, 90_000);

  test("a handover that crashes after pausing resumes from its row without a double or a miss", async () => {
    if (!client || !port) return;
    const subject = await task(2, "allow_concurrent");
    await upsertSchedule(subject);
    const createdAtMs = (await port.describe(subject.temporalScheduleId))!.createdAtMs;
    await Bun.sleep(3_000);
    // The process dies right after Temporal accepted the pause.
    const crashing = context({
      pause: async (temporalScheduleId, note) => {
        await port!.pause(temporalScheduleId, note);
        throw new Error("process crashed");
      },
    });
    await expect(moveScheduledTaskSchedule(crashing, subject, "postgres")).rejects.toThrow(
      "process crashed",
    );
    const intent = await row(subject);
    expect(intent).toMatchObject({
      backend: "temporal",
      handover: { direction: "to_postgres", phase: "pausing" },
    });
    // Down for a few nominal times, while Temporal stays paused.
    await Bun.sleep(4_000);
    expect((await port.describe(subject.temporalScheduleId))!.paused).toBe(true);
    expect(await moveScheduledTaskSchedule(context(), subject, "postgres")).toEqual({
      owner: "postgres",
      state: "settled",
    });
    await tickFor(subject, 3_000);
    const endMs = (await row(subject))!.processedThroughMs;
    const result = await ledger(subject, createdAtMs, endMs);
    expect(result.doubles).toEqual([]);
    expect(result.misses).toEqual([]);
    await terminateRunning(subject, createdAtMs, endMs);
    await retire(subject);
  }, 60_000);

  test("Postgres back to Temporal: the gap before the new schedule is backfilled, nothing twice", async () => {
    if (!client || !port) return;
    const subject = await task(2, "allow_concurrent");
    // Owned by Postgres from the start (a Postgres-primary sync).
    const postgresOnly = createOrchestratedScheduleSynchronizer({
      db: client.db,
      jobs: jobs!,
      primary: "postgres",
      temporal: null,
    });
    await postgresOnly.sync(subject);
    const startMs = (await row(subject))!.processedThroughMs;
    await tickFor(subject, 4_000);
    // Creating the Temporal schedule is slow: nominal times pass before it exists.
    const slow = context({
      upsert: async (latest) => {
        await Bun.sleep(4_500);
        await port!.upsert(latest);
      },
    });
    expect(await moveScheduledTaskSchedule(slow, subject, "temporal")).toEqual({
      owner: "temporal",
      state: "settled",
    });
    expect(await row(subject)).toBeNull();
    const description = (await port.describe(subject.temporalScheduleId))!;
    expect(description.paused).toBe(false);
    await Bun.sleep(5_000);
    const endMs = (await port.describe(subject.temporalScheduleId))!.lastActionScheduledMs!;
    const result = await ledger(subject, startMs, endMs);
    expect(result.doubles).toEqual([]);
    expect(result.misses).toEqual([]);
    expect(result.postgres).toBeGreaterThanOrEqual(1);
    // Backfilled (before creation) and Temporal's own (after it).
    const createdAt = description.createdAtMs;
    expect(
      result.entries.filter((entry) => entry.temporal && Date.parse(entry.time) <= createdAt)
        .length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      result.entries.filter((entry) => entry.temporal && Date.parse(entry.time) > createdAt).length,
    ).toBeGreaterThanOrEqual(1);
    await terminateRunning(subject, startMs, endMs);
    await retire(subject);
  }, 90_000);

  test("the sweep moves every task the other backend owns, and a paused task stays paused", async () => {
    if (!client || !port) return;
    const active = await task(60, "buffer_one");
    const paused = await task(60, "skip");
    await upsertSchedule(active);
    await upsertSchedule({ ...paused, status: "paused" });
    await shared!.admin`update scheduled_tasks set status = 'paused' where id = ${paused.id}::uuid`;
    // Neither task has a row: the sweep finds them from their Temporal
    // Schedules (this upsert sets no memo, so from the action's input).
    // Temporal lists schedules from eventually consistent visibility.
    expect(await row(active)).toBeNull();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const swept = await runScheduledTaskHandoverSweep({ ...context(), primary: "postgres" });
      expect(swept.failed).toBe(0);
      if (
        (await row(active))?.backend === "postgres" &&
        (await row(paused))?.backend === "postgres"
      )
        break;
      await Bun.sleep(500);
    }
    for (const subject of [active, paused]) {
      expect((await row(subject))!.backend).toBe("postgres");
      expect(await port.describe(subject.temporalScheduleId)).toBeNull();
    }
    expect((await row(paused))!).toMatchObject({ paused: true, nextFireAtMs: expect.any(Number) });
    await tick(paused);
    expect((await row(paused))!.nextFireAtMs).toBeNull();
    expect((await postgresFired(paused)).size).toBe(0);
    // And back.
    const back = await runScheduledTaskHandoverSweep({ ...context(), primary: "temporal" });
    expect(back.failed).toBe(0);
    for (const subject of [active, paused]) {
      expect(await row(subject)).toBeNull();
      expect(await port.describe(subject.temporalScheduleId)).not.toBeNull();
    }
    expect((await port.describe(paused.temporalScheduleId))!.paused).toBe(true);
    for (const subject of [active, paused]) await retire(subject);
  }, 90_000);
});
