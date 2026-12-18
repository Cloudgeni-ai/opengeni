import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ScheduledTask } from "@opengeni/contracts";
import { scheduledActionWorkflowId, scheduleMatchingTimes } from "@opengeni/orchestrator/testing";
import { advanceScheduledTaskFires } from "@opengeni/orchestrator/testing";
import {
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  deleteScheduledTask,
  updateScheduledTask,
  type DbClient,
} from "@opengeni/db";
import { clearOrchestratorCutoverMarker } from "@opengeni/orchestrator/operator";
import {
  createOrchestratorSessionRouter,
  orchestratorEngineActivation,
  orchestratorPostgresOwnedWork,
  orchestratorTemporalScheduleDrainCount,
  recordOrchestratorCutoverMarker,
  signalOrchestratorSession,
} from "@opengeni/orchestrator";
import {
  readOrchestratorSession,
  claimDueOrchestratorSessions,
  insertOrchestratorTurnDispatch,
  readOrchestratorTurnDispatch,
} from "@opengeni/orchestrator/testing";
import { resolveOrchestratorEngines } from "@opengeni/config";
import { ORCHESTRATOR_JOB_QUEUES, OrchestratorJobs, PgBoss } from "@opengeni/orchestrator/jobs";
import { orchestratorJobsSchema, orchestratorPgBossOptions } from "@opengeni/orchestrator/testing";
import {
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
import { startTestServices, type TestServices } from "@opengeni/testing/compose";
import { waitFor } from "@opengeni/testing/process";
import { testSettings } from "@opengeni/testing/settings";
import {
  Client,
  Connection,
  ScheduleNotFoundError,
  WorkflowNotFoundError,
  type ScheduleOptions,
} from "@temporalio/client";
import { temporalOverlapPolicy, temporalScheduleSpec } from "../../apps/api/src/index";
import {
  moveScheduledTaskSchedule,
  runScheduledTaskHandoverSweep,
  type ScheduledTaskHandoverContext,
} from "@opengeni/orchestrator/testing";
import { createOrchestratedScheduleSynchronizer } from "@opengeni/orchestrator/testing";
import {
  createTemporalSchedulePort,
  type ScheduledTaskTemporalPort,
} from "@opengeni/orchestrator/schedules";
import {
  createOrchestratorApiWorkflowClient,
  type ApiWorkflowClientBundle,
} from "../../apps/api/src/orchestrator/workflow-client";
import {
  processTemporalScheduleCleanupClaims,
  scheduleCleanupDeleteInput,
  scheduledTaskRemovalOf,
} from "../../apps/api/src/temporal-schedule-cleanup";
import { createOrchestratorWorkerRuntime } from "../../apps/worker/src/orchestrator/runtime";
import { runScheduledTaskTick } from "@opengeni/orchestrator/testing";
import { fixedTurnAdmission } from "@opengeni/orchestrator";
import { orchestratorTestBackend } from "./helpers/orchestrator";

// The transitional cases of the Postgres orchestrator that need a real
// Temporal server (docs/postgres-orchestrator.md §3), so they run in the
// real-service tier rather than the unit lane (which has PostgreSQL only):
// - moving scheduled tasks between Temporal and Postgres, where every nominal
//   time is started by exactly one backend and a handover resumes after a
//   crash (no Temporal worker runs, so a workflow a schedule starts stays
//   running until the test terminates it);
// - the handover sweep on a freshly migrated database with no extra grant;
// - the API workflow client routing by engine while Temporal still runs;
// - a running default worker starting its Postgres engine when the cutover
//   marker appears.
// The Postgres-only cases stay in the unit files next to the code.
// The informational OPENGENI_ORCHESTRATOR=postgres shard runs without
// Temporal, so this file skips there.

const SCHEMA = "og_handover";
const QUEUE = ORCHESTRATOR_JOB_QUEUES.control;
const TASK_QUEUE = `w2s-handover-${crypto.randomUUID()}`;
const postgresShard = orchestratorTestBackend() === "postgres";
const suite = postgresShard ? describe.skip : describe;

let services: TestServices | null = null;
let temporalAddress: string | null = null;
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let boss: PgBoss | null = null;
let jobs: OrchestratorJobs | null = null;
let connection: Connection | null = null;
let temporal: Client | null = null;
let port: ScheduledTaskTemporalPort | null = null;
let scope: { accountId: string; workspaceId: string; subjectId: string };

beforeAll(async () => {
  if (postgresShard) return;
  // OPENGENI_TEST_TEMPORAL_HOST reuses a running Temporal (local runs);
  // CI starts one for this file.
  const externalTemporalHost = process.env.OPENGENI_TEST_TEMPORAL_HOST?.trim();
  services = externalTemporalHost
    ? ({ temporalHost: externalTemporalHost, down: async () => undefined } as TestServices)
    : await startTestServices({ temporal: true });
  temporalAddress = services.temporalHost;
  shared = await acquireRestrictedRuntimeTestDatabase("scheduled-task-handover", SCHEMA);
  if (!shared) throw new Error("these tests need a real PostgreSQL database");
  client = createDb(shared.appUrl, { max: 8, searchPath: SCHEMA });
  // The API's send-only options.
  boss = new PgBoss(orchestratorPgBossOptions({ db: client.db, dbSchema: SCHEMA, role: "api" }));
  await boss.start();
  jobs = new OrchestratorJobs(boss, client.db, {
    dbSchema: SCHEMA,
    workflows: ORCHESTRATOR_WORKFLOWS,
  });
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
  await services?.down();
}, 180_000);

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

suite("scheduled task handover with a real Temporal server", () => {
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
    // And back, once no Postgres-primary API has swept for a while (a
    // rollback): until then a Temporal-primary sweep moves nothing.
    const yielded = await runScheduledTaskHandoverSweep({ ...context(), primary: "temporal" });
    expect(yielded).toMatchObject({ yieldedToPostgresPrimary: true, listed: 0 });
    expect((await row(active))!.backend).toBe("postgres");
    await shared!
      .admin`update orchestrator_cutover_marker set postgres_primary_seen_at = now() - interval '1 hour'`;
    const back = await runScheduledTaskHandoverSweep({ ...context(), primary: "temporal" });
    expect(back.failed).toBe(0);
    for (const subject of [active, paused]) {
      expect(await row(subject)).toBeNull();
      expect(await port.describe(subject.temporalScheduleId)).not.toBeNull();
    }
    expect((await port.describe(paused.temporalScheduleId))!.paused).toBe(true);
    for (const subject of [active, paused]) await retire(subject);
  }, 90_000);

  // Review finding (P2): deleting a task without a next fire left its
  // Postgres row, so the rollback drain check never reached 0.
  test("deleting tasks without a next fire drops their rows; a stale row goes with the rollback sweep, and both drain checks reach 0", async () => {
    if (!client || !port) return;
    const sync = createOrchestratedScheduleSynchronizer({
      db: client.db,
      jobs: jobs!,
      primary: "postgres",
      temporal: port,
    });
    const deleteLikeTheApi = async (subject: ScheduledTask, settle: boolean) => {
      const deleted = await deleteScheduledTask(client!.db, scope.workspaceId, subject.id);
      if (!settle) return;
      const settled = await processTemporalScheduleCleanupClaims(
        {
          db: client!.db,
          deleteSchedule: async (temporalScheduleId, claim) => {
            const input = scheduleCleanupDeleteInput(temporalScheduleId, claim);
            await sync.remove(input.temporalScheduleId, scheduledTaskRemovalOf(input));
          },
        },
        [deleted.cleanup!],
      );
      expect(settled).toMatchObject({ claimed: 1, deleted: 1, failed: 0 });
    };

    const paused = await task(60, "skip");
    await sync.sync(paused);
    await updateScheduledTask(client.db, scope.workspaceId, paused.id, { status: "paused" });
    await sync.sync(paused);
    expect((await row(paused))!).toMatchObject({ backend: "postgres", nextFireAtMs: null });

    const runAt = new Date((await databaseClockMs(client.db)) + 1_500).toISOString();
    const once = await createScheduledTask(client.db, {
      ...scope,
      name: "Handed-over one-off",
      status: "active",
      schedule: { type: "once", runAt, timeZone: "UTC" },
      temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "skip",
      agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
      metadata: {},
      createdBy: { kind: "subject", subjectId: scope.subjectId },
    });
    await sync.sync(once);
    await Bun.sleep(2_500);
    await tick(once);
    expect((await row(once))!).toMatchObject({ remainingActions: 0, nextFireAtMs: null });

    const nowMs = await databaseClockMs(client.db);
    const ended = await createScheduledTask(client.db, {
      ...scope,
      name: "Handed-over ended",
      status: "active",
      schedule: {
        type: "interval",
        everySeconds: 60,
        startAt: new Date(nowMs - 600_000).toISOString(),
        endAt: new Date(nowMs - 60_000).toISOString(),
      },
      temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "skip",
      agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
      metadata: {},
      createdBy: { kind: "subject", subjectId: scope.subjectId },
    });
    await sync.sync(ended);
    expect((await row(ended))!.nextFireAtMs).toBeNull();

    // A paused task deleted by a replica that only removed the Temporal
    // Schedule (the release before this fix): its row stays behind.
    const stale = await task(60, "skip");
    await sync.sync(stale);
    await updateScheduledTask(client.db, scope.workspaceId, stale.id, { status: "paused" });
    await sync.sync(stale);
    await deleteLikeTheApi(stale, false);
    await port.remove(stale.temporalScheduleId);

    for (const subject of [paused, once, ended]) {
      await deleteLikeTheApi(subject, true);
      expect(await row(subject)).toBeNull();
      expect(await port.describe(subject.temporalScheduleId)).toBeNull();
    }
    expect((await row(stale))?.backend).toBe("postgres");
    expect((await orchestratorPostgresOwnedWork(client.db)).schedules).toBe(1);

    // Roll back: Temporal primary. The sweep drops the stale row instead of
    // settling on it, and creates no Temporal Schedule for a deleted task.
    const back = await runScheduledTaskHandoverSweep({ ...context(), primary: "temporal" });
    expect(back.failed).toBe(0);
    expect(await row(stale)).toBeNull();
    expect(await port.describe(stale.temporalScheduleId)).toBeNull();
    expect((await orchestratorPostgresOwnedWork(client.db)).schedules).toBe(0);
    expect(await orchestratorTemporalScheduleDrainCount(client.db)).toBe(0);
    const again = await runScheduledTaskHandoverSweep({ ...context(), primary: "temporal" });
    expect(again).toMatchObject({ listed: 0, failed: 0 });
  }, 90_000);
});

/** A database of its own, migrated and provisioned exactly as a release leaves it. */
function restrictedDatabase(label: string, schema: string) {
  const state: { shared: RestrictedRuntimeTestDatabase | null; client: DbClient | null } = {
    shared: null,
    client: null,
  };
  beforeAll(async () => {
    state.shared = await acquireRestrictedRuntimeTestDatabase(label, schema);
    if (!state.shared) throw new Error("these tests need a real PostgreSQL database");
    state.client = createDb(state.shared.appUrl, { max: 6, searchPath: schema });
  }, 300_000);
  afterAll(async () => {
    await state.client?.close();
    await state.shared?.release();
  }, 120_000);
  return state;
}

suite("user schedules on a freshly migrated database, with Temporal", () => {
  // No GRANT anywhere: the sweep and the tick use only what this release's
  // migrations and role provisioning give the runtime.
  const fresh = restrictedDatabase("fresh-database-schedules", "og_fresh_sched");
  let freshBoss: PgBoss | null = null;
  afterAll(async () => {
    await freshBoss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  });

  test("transitional: the sweep hands a Temporal-owned task over and the tick fires it, each time once", async () => {
    const db = fresh.client!.db;
    const admin = fresh.shared!.admin;
    const schema = fresh.shared!.schema;
    freshBoss = new PgBoss(orchestratorPgBossOptions({ db, dbSchema: schema, role: "api" }));
    await freshBoss.start();
    const freshJobs = new OrchestratorJobs(freshBoss, db, {
      dbSchema: schema,
      workflows: ORCHESTRATOR_WORKFLOWS,
    });
    const access = await bootstrapWorkspace(db, {
      accountExternalSource: "test",
      accountExternalId: crypto.randomUUID(),
      accountName: "Fresh database schedules",
      workspaceExternalSource: "test",
      workspaceExternalId: crypto.randomUUID(),
      workspaceName: "Fresh database schedules",
      subjectId: crypto.randomUUID(),
    });
    const owner = access.workspaceGrants[0]!;
    const subject = await createScheduledTask(db, {
      ...owner,
      name: "Fresh database review",
      status: "active",
      schedule: { type: "interval", everySeconds: 2 },
      temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
      metadata: {},
      createdBy: { kind: "subject", subjectId: owner.subjectId },
    });
    const scheduleId = subject.temporalScheduleId;
    const freshRow = async () =>
      await withScheduledTaskScope(db, subject, (tx) =>
        readScheduledTaskOrchestration(tx, subject.id),
      );
    // The API's Temporal Schedule (apps/api/src/index.ts temporalScheduleOptions), memo included.
    await temporal!.schedule.create({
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
      await temporal!.schedule.getHandle(scheduleId).describe()
    ).info.createdAt.getTime();
    expect(await freshRow()).toBeNull();
    // Temporal lists schedules from eventually consistent visibility.
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const swept = await runScheduledTaskHandoverSweep({
        db,
        jobs: freshJobs,
        temporal: port!,
        primary: "postgres",
      });
      expect(swept.failed).toBe(0);
      const moved = await freshRow();
      if (moved?.backend === "postgres" && moved.handover === null) break;
      await Bun.sleep(500);
    }
    expect(await freshRow()).toMatchObject({ backend: "postgres", handover: null });
    expect(await port!.describe(scheduleId)).toBeNull();

    // The worker's tick (claim, then fire).
    const until = Date.now() + 5_000;
    while (Date.now() < until) {
      await runScheduledTaskTick({ db, jobs: freshJobs });
      await Bun.sleep(250);
    }
    const endMs = Date.now() - 1_000;
    const fired = new Set(
      (
        await admin.unsafe<{ key: string }[]>(
          `select singleton_key as key from ${orchestratorJobsSchema(schema)}.job
           where name = $1 and singleton_key like $2`,
          [QUEUE, `${scheduleId}-workflow-%`],
        )
      ).map((entry) => entry.key),
    );
    const entries: Array<{ time: string; temporal: boolean; postgres: boolean }> = [];
    for (const time of scheduleMatchingTimes(subject.schedule, createdAtMs, endMs)) {
      const id = scheduledActionWorkflowId(scheduleId, time);
      entries.push({
        time: new Date(time).toISOString(),
        temporal: await temporalStarted(id),
        postgres: fired.has(id),
      });
    }
    expect(entries.filter((entry) => entry.postgres).length).toBeGreaterThanOrEqual(1);
    expect(entries.filter((entry) => entry.temporal && entry.postgres)).toEqual([]);
    expect(entries.filter((entry) => !entry.temporal && !entry.postgres)).toEqual([]);
    await terminateRunning(subject, createdAtMs, endMs);
    await admin`update scheduled_tasks set status = 'paused', deleted_at = now() where id = ${subject.id}::uuid`;
    await admin`delete from scheduled_task_orchestration where task_id = ${subject.id}::uuid`;
  }, 120_000);
});

function fakeTemporal(calls: string[]): ApiWorkflowClientBundle {
  const record =
    (name: string) =>
    async (..._args: unknown[]) =>
      void calls.push(name);
  return {
    client: {
      signalUserMessage: record("signalUserMessage"),
      scheduleTransientObjectDeletion: record("temporal:scheduleTransientObjectDeletion"),
      check: record("temporal:check"),
    } as never,
    documentIndexer: { start: record("temporal:documentIndexer") } as never,
    startScheduledTaskEventRun: record("temporal:startScheduledTaskEventRun"),
    startOrgAgentPublishMove: record("temporal:startOrgAgentPublishMove"),
    temporalSchedules: {
      synchronizer: { sync: record("temporal:sync"), remove: record("temporal:remove") },
      schedule: { getHandle: () => ({}) } as never,
      withDeadline: async <T>(_deadline: number, work: () => Promise<T>) => await work(),
      upsert: record("temporal:upsert"),
      remove: record("temporal:remove"),
    },
    close: record("temporal:close"),
  };
}

suite("API workflow client while Temporal runs", () => {
  // Session signals reach the real Temporal server; non-session Temporal
  // starts are recorded by a fake bundle so the routing is visible.
  const api = restrictedDatabase("orchestrator-api-client", "og_api");
  const transitionalSettings = () =>
    testSettings({
      dbSchema: api.shared!.schema,
      orchestrator: "postgres",
      temporalHost: temporalAddress!,
    });
  const jobRows = async () =>
    await api.shared!.admin.unsafe<{ workflowType: string; delayed: boolean; input: unknown }[]>(
      `select data->>'workflowType' as "workflowType", start_after > now() + interval '30 seconds' as delayed,
         data->'input' as input
       from ${orchestratorJobsSchema(api.shared!.schema)}.job`,
    );

  test("a Postgres primary starts non-session work as jobs and keeps session methods on Temporal", async () => {
    const calls: string[] = [];
    const composed = await createOrchestratorApiWorkflowClient({
      settings: transitionalSettings(),
      db: api.client!.db,
      temporal: async () => fakeTemporal(calls),
      engines: {
        primary: "postgres",
        temporal: true,
        postgres: true,
        postgresDrainNeedsMarker: false,
      },
      handoverSweepIntervalMs: 0,
    });
    try {
      // No Postgres-owned session row: the signal goes to Temporal.
      await composed.client.signalUserMessage({
        sessionId: "22222222-2222-4222-8222-222222222222",
        eventId: "33333333-3333-4333-8333-333333333333",
        workflowId: "session-22222222-2222-4222-8222-222222222222",
      } as never);
      await composed.client.scheduleTransientObjectDeletion!({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        objectKeys: ["b", "a", "b"],
        deleteAfter: new Date(Date.now() + 60_000),
      });
      // Same keys again while the first run waits: deduplicated, not an error.
      await composed.client.scheduleTransientObjectDeletion!({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        objectKeys: ["a", "b"],
        deleteAfter: new Date(Date.now() + 60_000),
      });
      await composed.client.check?.();
      expect(calls).toEqual(["signalUserMessage", "temporal:check"]);
      expect(Array.from(await jobRows())).toEqual([
        {
          workflowType: "transientObjectDeletionWorkflow",
          delayed: true,
          input: { workspaceId: "11111111-1111-4111-8111-111111111111", objectKeys: ["a", "b"] },
        },
      ]);
    } finally {
      await composed.close();
    }
    expect(calls).toContain("temporal:close");
  });

  test("a Temporal primary with Postgres draining keeps every start on Temporal", async () => {
    const calls: string[] = [];
    const composed = await createOrchestratorApiWorkflowClient({
      settings: transitionalSettings(),
      db: api.client!.db,
      temporal: async () => fakeTemporal(calls),
      engines: {
        primary: "temporal",
        temporal: true,
        postgres: true,
        postgresDrainNeedsMarker: false,
      },
      handoverSweepIntervalMs: 0,
    });
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const deletionId = `transient-object-deletion-${workspaceId}-${createHash("sha256")
      .update(JSON.stringify(["c"]))
      .digest("hex")}`;
    try {
      await api.shared!.admin.unsafe(
        `delete from ${orchestratorJobsSchema(api.shared!.schema)}.job`,
      );
      await composed.client.scheduleTransientObjectDeletion!({
        workspaceId,
        objectKeys: ["c"],
        deleteAfter: new Date(Date.now() + 60_000),
      });
      // A Temporal workflow (started through this client's own Temporal
      // connection, which routes listed workspaces to Postgres, §3.1), no job.
      expect(await temporalStarted(deletionId)).toBe(true);
      expect(Array.from(await jobRows())).toEqual([]);
      // Schedules go through the orchestrated synchronizer, which hands
      // Postgres-owned tasks back to Temporal.
      expect(composed.client.syncScheduledTask).toBeFunction();
    } finally {
      await composed.close();
      await temporal!.workflow
        .getHandle(deletionId)
        .terminate("test cleanup")
        .catch(() => undefined);
    }
  });

  test("a Temporal-only API keeps the Temporal client until the marker appears, then routes by ownership", async () => {
    await api.shared!.admin.unsafe(`delete from ${api.shared!.schema}.orchestrator_cutover_marker`);
    const calls: string[] = [];
    const warnings: string[] = [];
    const composed = await createOrchestratorApiWorkflowClient({
      settings: testSettings({
        dbSchema: api.shared!.schema,
        orchestrator: "temporal",
        temporalHost: temporalAddress!,
      }),
      db: api.client!.db,
      temporal: async () => fakeTemporal(calls),
      engines: {
        primary: "temporal",
        temporal: true,
        postgres: false,
        postgresDrainNeedsMarker: true,
      },
      handoverSweepIntervalMs: 0,
      recheckMs: 100,
      logger: { warn: (message) => void warnings.push(message) },
    });
    try {
      const sessionId = crypto.randomUUID();
      const workflowId = `session-${sessionId}`;
      await signalOrchestratorSession(api.client!.db, {
        sessionId,
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        workflowId,
        taskQueue: "opengeni-runs-ts",
        kind: "queueChanged",
        start: true,
      });
      // No marker: exactly the Temporal client, even for a Postgres-owned row.
      await composed.client.signalUserMessage({ sessionId, eventId: "e1", workflowId } as never);
      expect(calls).toEqual(["signalUserMessage"]);
      await recordOrchestratorCutoverMarker(api.client!.db);
      await waitFor(() => warnings.some((message) => message.includes("marker appeared")), {
        timeoutMs: 10_000,
      });
      const before = await readOrchestratorSession(api.client!.db, sessionId);
      await composed.client.signalUserMessage({ sessionId, eventId: "e2", workflowId } as never);
      // Routed to the Postgres owner; Temporal saw nothing new.
      expect(calls).toEqual(["signalUserMessage"]);
      const after = await readOrchestratorSession(api.client!.db, sessionId);
      expect(after!.counters.wake).toBe(before!.counters.wake + 1);
    } finally {
      await composed.close();
    }
    expect(calls).toContain("temporal:close");
  });
});

suite("worker engine resolution while Temporal runs", () => {
  const resolution = restrictedDatabase("orchestrator-engine-resolution", "og_engine_resolution");

  test("a running default turn worker starts its Postgres engine in place when the marker appears", async () => {
    const db = resolution.client!.db;
    const settings = testSettings({
      dbSchema: resolution.shared!.schema,
      orchestrator: "temporal",
      orchestratorDrain: "auto",
      temporalHost: temporalAddress!,
    });
    // A default turn worker that started before anything ran on Postgres:
    // dormant, Temporal only, healthy.
    const runtime = await createOrchestratorWorkerRuntime({
      role: "turn",
      settings,
      db,
      markerRecheckMs: 100,
      shutdownTiming: { graceMs: 0, forceMs: 50, processExitDeadlineMs: 3000 },
    });
    expect(runtime!.worker.dormant).toBe(true);
    expect(runtime!.engines.postgres).toBe(false);
    await runtime!.check();
    const entered = Promise.withResolvers<void>();
    const checkpoint = Promise.withResolvers<void>();
    const target = runtime!.worker.runTarget({
      activities: {
        runAgentTurn: async () => {
          entered.resolve();
          await checkpoint.promise;
          return { status: "idle" };
        },
      },
      admission: fixedTurnAdmission(1),
    });
    const running = target.run();
    try {
      // The API with OPENGENI_ORCHESTRATOR=postgres writes the marker before
      // it routes anything, then routes a new session to Postgres.
      await recordOrchestratorCutoverMarker(db);
      const sessionId = crypto.randomUUID();
      const router = createOrchestratorSessionRouter({
        db,
        engines: resolveOrchestratorEngines({
          orchestrator: "postgres",
          orchestratorDrain: "auto",
          temporalHostConfigured: false,
        }),
      });
      expect(
        await router.deliver(
          {
            sessionId,
            accountId: crypto.randomUUID(),
            workspaceId: crypto.randomUUID(),
            workflowId: `session-${sessionId}`,
            taskQueue: "opengeni-runs-ts",
          },
          { kind: "queueChanged" },
        ),
      ).toBe("postgres");
      // The already-running worker picks the marker up without a restart:
      // its turn runner starts inside the run target it already returned,
      // and it keeps Temporal for the work Temporal still owns.
      await waitFor(() => runtime!.engines.postgres, { timeoutMs: 10_000 });
      expect(runtime!.engines.temporal).toBe(true);
      const owner = crypto.randomUUID();
      const [claimed] = await claimDueOrchestratorSessions(db, {
        taskQueue: "opengeni-runs-ts",
        owner,
        leaseMs: 60000,
        limit: 1,
      });
      expect(claimed?.sessionId).toBe(sessionId);
      const id = crypto.randomUUID(),
        attemptId = crypto.randomUUID();
      expect(
        await insertOrchestratorTurnDispatch(db, {
          id,
          attemptId,
          sessionId,
          workflowRunId: claimed!.runId!,
          epoch: claimed!.epoch,
          owner,
          leaseMs: 60000,
          taskQueue: runtime!.worker.turnQueueIdentity.taskQueue,
          input: { attemptId, turn: {} },
        }),
      ).toBe(true);
      await entered.promise;
      await waitFor(
        async () => {
          try {
            await runtime!.check();
            return true;
          } catch {
            return false;
          }
        },
        { timeoutMs: 10_000 },
      );
      target.shutdown();
      await running;
      expect(target.inFlightActivities?.()).toBe(1);
      checkpoint.resolve();
      await waitFor(() => target.inFlightActivities?.() === 0);
      expect((await readOrchestratorTurnDispatch(db, id))?.state).toBe("completed");
    } finally {
      checkpoint.resolve();
      target.shutdown();
      await running;
      await runtime!.close();
    }
  }, 60_000);
});

suite("in-place activation of a control worker, with Temporal", () => {
  const inPlace = restrictedDatabase("orchestrator-in-place-jobs", "og_in_place_jobs");
  let apiBoss: PgBoss | null = null;
  afterAll(async () => {
    await apiBoss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  });

  test("the marker appearing mid-run starts the job lanes too, the Temporal engine is recorded only once its worker is connected, and marker clear stops it again", async () => {
    const db = inPlace.client!.db;
    const schema = inPlace.shared!.schema;
    const admin = inPlace.shared!.admin;
    await admin.unsafe(`delete from ${schema}.orchestrator_cutover_marker`);
    const settings = testSettings({
      dbSchema: schema,
      orchestrator: "temporal",
      orchestratorDrain: "auto",
      temporalHost: temporalAddress!,
    });
    const lines: string[] = [];
    const observability = {
      info: (message: string) => void lines.push(`info ${message}`),
      warn: (message: string) => void lines.push(`warn ${message}`),
      error: (message: string) => void lines.push(`error ${message}`),
    };
    // A default control worker that started before anything ran on Postgres.
    const runtime = await createOrchestratorWorkerRuntime({
      role: "control",
      settings,
      db,
      markerRecheckMs: 100,
      observability,
    });
    expect(runtime!.worker.dormant).toBe(true);
    // What apps/worker/src/index.ts registers: the worker's own job lanes
    // and schedule tick. The first start fails and is retried.
    let starts = 0;
    let closed = 0;
    const ran: string[] = [];
    runtime!.onActivated!(async () => {
      starts += 1;
      if (starts === 1) throw new Error("job lanes not reachable yet");
      const { openPostgresWorkerJobs } =
        await import("../../apps/worker/src/orchestrator/jobs/worker-jobs");
      const opened = await openPostgresWorkerJobs({
        settings,
        engines: runtime!.engines,
        db,
        role: "control",
        observability: observability as never,
        runtime: { idlePollMs: 100, shutdownGraceMs: 1_000 },
      });
      await opened!.run({
        maintainSiteAuthConnections: async () => {
          ran.push("maintainSiteAuthConnections");
        },
      } as never);
      return {
        close: async () => {
          closed += 1;
          await opened!.close();
        },
      };
    });
    const target = runtime!.worker.runTarget({ activities: {} });
    const running = target.run();
    try {
      // The Postgres-primary API queued a job before any worker ran the engine.
      apiBoss = new PgBoss(orchestratorPgBossOptions({ db, dbSchema: schema, role: "api" }));
      await apiBoss.start();
      await new OrchestratorJobs(apiBoss, db, {
        dbSchema: schema,
        workflows: ORCHESTRATOR_WORKFLOWS,
      }).startWorkflow({
        workflowType: "siteAuthMaintenanceWorkflow",
        workflowId: `site-auth-maintenance-${crypto.randomUUID()}`,
        input: null,
      });
      await Bun.sleep(500);
      expect(ran).toEqual([]);
      expect(starts).toBe(0);
      await recordOrchestratorCutoverMarker(db);
      // No restart: the engine starts in place, and with it the job lanes.
      await waitFor(() => ran.length > 0, { timeoutMs: 20_000 });
      expect(starts).toBe(2);
      expect(
        lines.some((line) =>
          line.startsWith("warn Postgres orchestrator could not start its job lanes"),
        ),
      ).toBe(true);
      expect(lines.some((line) => line.includes("job lanes not reachable yet"))).toBe(true);
      // The Temporal worker of this process has not reported its connection.
      const seenAt = async () =>
        (
          await admin.unsafe<{ seen: Date | null }[]>(
            `select temporal_engine_seen_at as seen from ${schema}.orchestrator_cutover_marker`,
          )
        )[0]?.seen ?? null;
      expect(await seenAt()).toBeNull();
      runtime!.worker.temporalWorkerConnected!();
      await waitFor(async () => (await seenAt()) !== null, { timeoutMs: 10_000 });
      // The operator clears the marker once the job finished (nothing left on
      // Postgres): the engine and its job lanes stop at the next check, and
      // this process, which only started in place, never writes it again.
      const operator = createDb(inPlace.shared!.adminUrl, { max: 1, searchPath: schema });
      try {
        await waitFor(async () => (await clearOrchestratorCutoverMarker(operator.db)).cleared, {
          timeoutMs: 20_000,
        });
      } finally {
        await operator.close();
      }
      await waitFor(() => lines.some((line) => line.includes("stopping it in this process")), {
        timeoutMs: 10_000,
      });
      expect(closed).toBe(1);
      await Bun.sleep(500);
      expect((await orchestratorEngineActivation(db)).marker).toBe(false);
    } finally {
      target.shutdown();
      await running;
      await runtime!.close();
    }
    expect(closed).toBe(1);
  }, 90_000);
});
