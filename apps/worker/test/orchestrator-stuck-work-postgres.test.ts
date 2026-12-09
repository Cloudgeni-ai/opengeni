import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Context } from "@temporalio/activity";
import type { ScheduledTask } from "@opengeni/contracts";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import {
  ORCHESTRATOR_STUCK_WORK_KINDS,
  startOrchestratorStuckWorkChecker,
  type OrchestratorObservability,
  type OrchestratorStuckWorkCheckerOptions,
  type OrchestratorStuckWorkKind,
  type OrchestratorStuckWorkReport,
} from "@opengeni/orchestrator";
import {
  ORCHESTRATOR_JOB_QUEUES,
  openPostgresJobsRuntime,
  OrchestratorJobs,
  openOrchestratorJobStarts,
  type OrchestratorJobStarts,
  type PostgresJobsRuntime,
} from "@opengeni/orchestrator/jobs";
import {
  databaseClockMs,
  orchestratorDbosSchema,
  runScheduledTaskTick,
  saveScheduledTaskOrchestration,
  scheduledActionWorkflowId,
  scheduleMatchingTimes,
  withScheduledTaskScope,
  readScheduledTaskOrchestration,
  type ScheduledTaskOrchestration,
} from "@opengeni/orchestrator/testing";
import { startScheduledTaskTick } from "@opengeni/orchestrator/schedules";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { jobStepDefinition } from "../src/orchestrator/jobs/definitions";
import { openPostgresWorkerJobs } from "../src/orchestrator/jobs/worker-jobs";
import { createOrchestratorWorkerRuntime } from "../src/orchestrator/runtime";

// The stuck-work checker (docs/postgres-orchestrator.md §5, "Stuck work") for
// user schedules and DBOS job runs on PostgreSQL, on the restricted runtime
// role with FORCE RLS, and where the worker starts it: only where the
// Postgres engine runs. Sessions, turns and the wake outbox are in
// test/integration/postgres-orchestrator-stuck-work.integration.ts.

const SCHEMA = "og_stuck_work";
const QUEUE = ORCHESTRATOR_JOB_QUEUES.control;
const QUEUES = Object.values(ORCHESTRATOR_JOB_QUEUES);
const MINUTE = 60_000;
const GRACE_MS = 400;
const graceMs = Object.fromEntries(
  ORCHESTRATOR_STUCK_WORK_KINDS.map((kind) => [kind, GRACE_MS]),
) as Record<OrchestratorStuckWorkKind, number>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

let shared: RestrictedRuntimeTestDatabase | null = null;
let first: DbClient | null = null;
let second: DbClient | null = null;
let apiStarts: OrchestratorJobStarts | null = null;
let apiJobs: OrchestratorJobs | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-stuck-work", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  first = createDb(shared.appUrl, { max: 8, searchPath: SCHEMA });
  second = createDb(shared.appUrl, { max: 4, searchPath: SCHEMA });
  // Another process (the API): it sends jobs, never wakes this process's lanes.
  apiStarts = await openOrchestratorJobStarts({
    settings: { databaseUrl: shared.appUrl, dbSchema: SCHEMA },
    db: second.db,
    workflows: ORCHESTRATOR_WORKFLOWS,
  });
  apiJobs = new OrchestratorJobs(apiStarts!.client, second.db, {
    dbSchema: SCHEMA,
    workflows: ORCHESTRATOR_WORKFLOWS,
  });
}, 300_000);

afterAll(async () => {
  await apiStarts?.close();
  await first?.close();
  await second?.close();
  await shared?.release();
}, 120_000);

const skip = () => !shared || !first || !second;

function recording() {
  const counters: Array<{ name: string; labels: Record<string, string>; amount: number }> = [];
  const lines: Array<{ message: string; attributes: Record<string, unknown> }> = [];
  const observability: OrchestratorObservability = {
    incrementCounter: ((input: {
      name: string;
      labels?: Record<string, string>;
      amount?: number;
    }) => {
      counters.push({ name: input.name, labels: input.labels ?? {}, amount: input.amount ?? 1 });
    }) as never,
    setGauge: (() => undefined) as never,
    warn: ((message: string, attributes?: Record<string, unknown>) => {
      lines.push({ message, attributes: attributes ?? {} });
    }) as never,
    info: ((message: string, attributes?: Record<string, unknown>) => {
      lines.push({ message, attributes: attributes ?? {} });
    }) as never,
  };
  const repairs = (kind: OrchestratorStuckWorkKind, action: string) =>
    counters
      .filter(
        (entry) =>
          entry.name === "opengeni_orchestrator_stuck_work_total" &&
          entry.labels.kind === kind &&
          entry.labels.action === action,
      )
      .reduce((sum, entry) => sum + entry.amount, 0);
  const logged = (kind: OrchestratorStuckWorkKind, id: string) =>
    lines.filter(
      (line) =>
        line.message.includes(`kind=${kind} `) &&
        line.message.includes(id) &&
        line.attributes.op === kind,
    );
  return { observability, counters, lines, repairs, logged };
}

function checkerFor(options: Partial<OrchestratorStuckWorkCheckerOptions>) {
  const recorder = recording();
  const checker = startOrchestratorStuckWorkChecker({
    db: first!.db,
    observability: recorder.observability,
    elect: false,
    checkEveryMs: 3_600_000,
    healthyBeforeExpiryMs: 0,
    graceMs,
    ...options,
  });
  return { checker, recorder };
}

const casesFor = (report: OrchestratorStuckWorkReport, id: string) =>
  report.cases.filter((entry) => Object.values(entry.ids).includes(id));

// ---------------------------------------------------------------------------
// Schedules

type Workspace = { accountId: string; workspaceId: string; subjectId: string };

async function workspace(): Promise<Workspace> {
  const access = await bootstrapWorkspace(first!.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Stuck schedules",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Stuck schedules",
    subjectId: crypto.randomUUID(),
  });
  return access.workspaceGrants[0]!;
}

async function task(scope: Workspace): Promise<ScheduledTask> {
  return await createScheduledTask(first!.db, {
    ...scope,
    name: "Stuck review",
    status: "active",
    schedule: { type: "interval", everySeconds: 60 },
    temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "allow_all",
    agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
    metadata: {},
    createdBy: { kind: "subject", subjectId: scope.subjectId },
  });
}

/** A Postgres-owned row whose schedule last processed `sinceMs` and is due from then. */
async function owned(
  of: ScheduledTask,
  sinceMs: number,
  patch: Partial<ScheduledTaskOrchestration> = {},
): Promise<void> {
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
}

async function firedKeys(of: ScheduledTask): Promise<string[]> {
  const rows = await shared!.admin.unsafe<{ key: string }[]>(
    `select attributes->>'workflowId' as key from ${orchestratorDbosSchema(SCHEMA)}.workflow_status
     where queue_name = $1 and attributes->>'workflowId' like $2 order by key, created_at`,
    [QUEUE, `${of.temporalScheduleId}-workflow-%`],
  );
  return rows.map((row) => row.key);
}

async function expectedKeys(of: ScheduledTask, sinceMs: number): Promise<string[]> {
  const row = await withScheduledTaskScope(first!.db, of, (tx) =>
    readScheduledTaskOrchestration(tx, of.id),
  );
  return scheduleMatchingTimes(of.schedule, sinceMs, row!.processedThroughMs)
    .map((time) => scheduledActionWorkflowId(of.temporalScheduleId, time))
    .sort();
}

// Runs first: no process has started the Postgres engine on this database yet.
describe("where the checker runs", () => {
  test("a default (Temporal) worker starts no checker; a Postgres engine starts one per part", async () => {
    if (skip()) return;
    const db = first!.db;
    const initialized = (recorder: ReturnType<typeof recording>) =>
      new Set(
        recorder.counters
          .filter((entry) => entry.name === "opengeni_orchestrator_stuck_work_total")
          .map((entry) => entry.labels.kind),
      );
    // Default: Temporal only, no marker. Dormant, and nothing checks.
    const temporalSettings = testSettings({
      dbSchema: SCHEMA,
      orchestrator: "temporal",
      orchestratorDrain: "auto",
    });
    const dormant = recording();
    const runtime = await createOrchestratorWorkerRuntime({
      role: "control",
      settings: temporalSettings,
      db,
      markerRecheckMs: 60_000,
      observability: dormant.observability as never,
    });
    expect(runtime!.worker.dormant).toBe(true);
    expect(
      await openPostgresWorkerJobs({
        settings: temporalSettings,
        engines: runtime!.engines,
        db,
        role: "control",
        observability: quiet as never,
      }),
    ).toBeUndefined();
    const target = runtime!.worker.runTarget({ activities: {} });
    const running = target.run();
    await sleep(500);
    target.shutdown();
    await running;
    await runtime!.close();
    expect(initialized(dormant).size).toBe(0);
    expect(dormant.lines.filter((line) => line.message.includes("stuck"))).toEqual([]);

    // The Postgres engine: the control target's session part, and the
    // worker's job lanes and tick part.
    const postgresSettings = testSettings({
      databaseUrl: shared!.appUrl,
      dbSchema: SCHEMA,
      orchestrator: "postgres",
      orchestratorDrain: "auto",
    });
    const active = recording();
    const engine = await createOrchestratorWorkerRuntime({
      role: "control",
      settings: postgresSettings,
      db,
      markerRecheckMs: 60_000,
      observability: active.observability as never,
    });
    expect(engine!.engines.primary).toBe("postgres");
    const control = engine!.worker.runTarget({ activities: {} });
    const controlRun = control.run();
    const jobs = await openPostgresWorkerJobs({
      settings: postgresSettings,
      engines: engine!.engines,
      db,
      role: "control",
      observability: active.observability as never,
      runtime: { pollMs: 100, shutdownGraceMs: 1_000 },
    });
    try {
      await jobs!.run({});
      await sleep(300);
      expect([...initialized(active)].sort()).toEqual([...ORCHESTRATOR_STUCK_WORK_KINDS].sort());
    } finally {
      control.shutdown();
      await controlRun;
      await jobs?.close();
      await engine!.close();
    }
  }, 60_000);
});

describe("stuck user schedules", () => {
  test("schedule_fire_overdue: a due fire the tick never woke for is nudged, and each nominal time starts once", async () => {
    if (skip()) return;
    // A live tick whose interval effectively never comes round: only a wake
    // (a buffered fire's end, or the checker) makes it tick.
    const loop = startScheduledTaskTick({
      db: first!.db,
      jobs: apiJobs!,
      intervalMs: 3_600_000,
      logger: quiet,
    });
    const { checker, recorder } = checkerFor({ schedules: { wakeTick: () => loop.wake() } });
    try {
      await sleep(300);
      const scope = await workspace();
      const subject = await task(scope);
      const since = (await databaseClockMs(first!.db)) - 2 * MINUTE - 1_000;
      await owned(subject, since);
      await sleep(GRACE_MS * 2);
      expect(await firedKeys(subject)).toEqual([]);
      const report = await checker.runNow();
      expect(casesFor(report, subject.id)).toMatchObject([
        { kind: "schedule_fire_overdue", action: "nudge" },
      ]);
      expect(recorder.repairs("schedule_fire_overdue", "nudge")).toBe(1);
      expect(recorder.logged("schedule_fire_overdue", subject.id)[0]?.message).toContain(
        `workspace=${scope.workspaceId}`,
      );
      const deadline = Date.now() + 10_000;
      while ((await firedKeys(subject)).length < 2 && Date.now() < deadline) await sleep(100);
      expect(await firedKeys(subject)).toEqual(await expectedKeys(subject, since));
      expect(casesFor(await checker.runNow(), subject.id)).toEqual([]);

      // Race: the checker's nudge, the tick's own wake and another process ticking.
      const raced = await task(scope);
      const racedSince = (await databaseClockMs(first!.db)) - 3 * MINUTE - 1_000;
      await owned(raced, racedSince);
      await sleep(GRACE_MS * 2);
      await Promise.all([
        checker.runNow(),
        Promise.resolve(loop.wake()),
        runScheduledTaskTick({ db: second!.db, jobs: apiJobs!, logger: quiet }),
        checker.runNow(),
      ]);
      await sleep(1_000);
      const keys = await firedKeys(raced);
      expect(new Set(keys).size).toBe(keys.length);
      expect(keys).toEqual(await expectedKeys(raced, racedSince));
      expect(keys.length).toBeGreaterThanOrEqual(3);
    } finally {
      await checker.close();
      await loop.close();
    }
  }, 60_000);

  test("schedule_fire_overdue: a claim no tick could have taken is dropped, and the tick fires once", async () => {
    if (skip()) return;
    // A healthy tick; the row's claim reaches a day ahead (no tick takes
    // more than 600 s), so no tick can claim it.
    const loop = startScheduledTaskTick({
      db: first!.db,
      jobs: apiJobs!,
      intervalMs: 100,
      logger: quiet,
    });
    const { checker, recorder } = checkerFor({ schedules: { wakeTick: () => loop.wake() } });
    const other = checkerFor({ schedules: {} });
    try {
      const scope = await workspace();
      const subjects = [await task(scope), await task(scope)];
      const nowMs = await databaseClockMs(first!.db);
      const since = nowMs - 2 * MINUTE - 1_000;
      for (const subject of subjects) {
        await owned(subject, since, { claimUntilMs: nowMs + 24 * 60 * MINUTE });
      }
      await sleep(GRACE_MS * 2);
      expect(await firedKeys(subjects[0]!)).toEqual([]);
      const report = await checker.runNow();
      expect(casesFor(report, subjects[0]!.id)).toMatchObject([
        { kind: "schedule_fire_overdue", action: "nudge" },
      ]);
      expect(recorder.repairs("schedule_fire_overdue", "nudge")).toBe(2);
      const deadline = Date.now() + 10_000;
      while ((await firedKeys(subjects[0]!)).length < 2 && Date.now() < deadline) await sleep(100);
      expect(await firedKeys(subjects[0]!)).toEqual(await expectedKeys(subjects[0]!, since));
      // The second subject was cleared by the same check; a racing second
      // checker (no tick of its own) and the tick start each time once.
      await other.checker.runNow();
      await sleep(1_000);
      const keys = await firedKeys(subjects[1]!);
      expect(new Set(keys).size).toBe(keys.length);
      expect(keys).toEqual(await expectedKeys(subjects[1]!, since));
    } finally {
      await checker.close();
      await other.checker.close();
      await loop.close();
    }
  }, 60_000);

  test("healthy schedules are never flagged: a fire a tick holds, a future fire", async () => {
    if (skip()) return;
    const { checker } = checkerFor({ schedules: {} });
    try {
      const scope = await workspace();
      const held = await task(scope);
      const future = await task(scope);
      const nowMs = await databaseClockMs(first!.db);
      // A slow tick holds this one (its claim is live); this one is not due yet.
      await owned(held, nowMs - 5 * MINUTE, { claimUntilMs: nowMs + MINUTE });
      await owned(future, nowMs + 10 * MINUTE);
      await sleep(GRACE_MS * 2);
      const report = await checker.runNow();
      expect(casesFor(report, held.id)).toEqual([]);
      expect(casesFor(report, future.id)).toEqual([]);
      console.info(
        `stuck-work schedules check cost: ${report.statements} statements, ${report.durationMs.toFixed(1)} ms`,
      );
    } finally {
      await checker.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Jobs

describe("stuck job runs", () => {
  const runtimes: PostgresJobsRuntime[] = [];
  // DBOS allows one launch per process: one runtime at a time.
  const open = async (activities: Record<string, unknown>) => {
    const opened = await openPostgresJobsRuntime({
      workflows: ORCHESTRATOR_WORKFLOWS,
      settings: { databaseUrl: shared!.appUrl, dbSchema: SCHEMA },
      db: first!.db,
      role: "control",
      definitions: jobStepDefinition,
      log: quiet,
      pollMs: 100,
      shutdownGraceMs: 1_000,
      // Recovery runs when the checker asks (no timer); a peer is dead after 3 s.
      liveness: { liveMs: 3_000, beatMs: 200, fenceMs: 2_000, recoverEveryMs: 3_600_000 },
    });
    runtimes.push(opened);
    await opened.runLanes(activities as never);
    return opened;
  };
  const jobsOf = (runtime?: PostgresJobsRuntime) => ({
    queues: QUEUES,
    ...(runtime ? { recover: () => runtime.recoverDeadExecutors() } : {}),
  });
  const dbos = () => orchestratorDbosSchema(SCHEMA);
  const clean = async () => {
    for (const runtime of runtimes.splice(0)) await runtime.close().catch(() => undefined);
    if (shared) {
      await shared.admin.unsafe(
        `delete from ${dbos()}.workflow_status;
         delete from ${SCHEMA}.orchestrator_processes where role = 'control'`,
      );
    }
  };
  afterAll(clean, 60_000);

  /** A run that `executor` dequeued and is running (as DBOS's dequeue records it). */
  const abandon = async (executor: string) => {
    const workflowId = `session-workflow-wake-dispatcher-${crypto.randomUUID()}`;
    await apiJobs!.startWorkflow({
      workflowType: "sessionWorkflowWakeDispatcherWorkflow",
      workflowId,
      input: null,
    });
    const [run] = await shared!.admin.unsafe<{ id: string }[]>(
      `update ${dbos()}.workflow_status set status = 'PENDING', executor_id = $2,
         recovery_attempts = 1, application_version = 'opengeni-jobs-1',
         started_at_epoch_ms = (extract(epoch from now() - interval '1 hour') * 1000)::bigint,
         updated_at = (extract(epoch from now() - interval '1 hour') * 1000)::bigint
       where attributes->>'workflowId' = $1 returning workflow_uuid as id`,
      [workflowId, executor],
    );
    return { workflowId, jobId: run!.id };
  };

  test("job_overdue: a run no live lane takes is reported for the operator, then runs once a lane starts", async () => {
    if (skip()) return;
    await clean();
    const calls: string[] = [];
    const activities = {
      indexDocument: async (input: { documentId: string }) => {
        calls.push(input.documentId);
        return { indexed: true };
      },
    };
    // No process runs the job lanes (DBOS polls every second where one does):
    // nothing in this process can repair it, so the case is reported.
    const { checker, recorder } = checkerFor({ jobs: jobsOf() });
    try {
      const workflowId = `document-index-${crypto.randomUUID()}`;
      await apiJobs!.startWorkflow({
        workflowType: "documentIndexWorkflow",
        workflowId,
        input: { documentId: workflowId },
      });
      await sleep(GRACE_MS * 2);
      const report = await checker.runNow();
      expect(casesFor(report, workflowId)).toMatchObject([
        {
          kind: "job_overdue",
          action: "none",
          reason: "no_local_repair",
          ids: { queue: QUEUE, workflow: workflowId },
        },
      ]);
      expect(recorder.repairs("job_overdue", "none")).toBe(1);
      expect(recorder.logged("job_overdue", workflowId).length).toBe(1);
      // A control worker starts: its lanes take the run, once.
      await open(activities);
      const deadline = Date.now() + 10_000;
      while (!calls.includes(workflowId) && Date.now() < deadline) await sleep(50);
      await sleep(1_000);
      expect(calls).toEqual([workflowId]);
      expect(casesFor(await checker.runNow(), workflowId)).toEqual([]);
    } finally {
      await checker.close();
      await clean();
    }
  }, 60_000);

  test("job_orphaned: a dead executor's running run is recovered through DBOS and re-run once", async () => {
    if (skip()) return;
    await clean();
    const calls: Array<{ workflowId: string; attempt: number }> = [];
    const lanes = await open({
      dispatchSessionWorkflowWakes: async () => {
        calls.push({
          workflowId: Context.current().info.workflowExecution.workflowId,
          attempt: Context.current().info.attempt,
        });
        return { delivered: 0 };
      },
    });
    const { checker, recorder } = checkerFor({ jobs: jobsOf(lanes) });
    const other = checkerFor({ jobs: jobsOf(lanes) });
    try {
      // A recovering process first waits out the liveness window itself.
      await sleep(3_500);
      // A checker repairs only once it has seen itself healthy.
      await checker.runNow();
      await other.checker.runNow();
      // An executor dequeued the run and died: it has no live registration.
      const stuck = await abandon("dead-executor-1");
      const report = await checker.runNow();
      expect(casesFor(report, stuck.workflowId)).toMatchObject([
        { kind: "job_orphaned", action: "recover", ids: { executor: "dead-executor-1" } },
      ]);
      expect(recorder.repairs("job_orphaned", "recover")).toBe(1);
      expect(recorder.logged("job_orphaned", stuck.jobId).length).toBe(1);
      const deadline = Date.now() + 15_000;
      while (!calls.some((call) => call.workflowId === stuck.workflowId) && Date.now() < deadline) {
        await sleep(100);
      }
      await sleep(1_000);
      // The lost attempt counts: the re-run is attempt 2.
      expect(calls.filter((call) => call.workflowId === stuck.workflowId)).toEqual([
        { workflowId: stuck.workflowId, attempt: 2 },
      ]);

      // Race: two checkers and the runtime's own recovery pass on the same run.
      const raced = await abandon("dead-executor-2");
      await Promise.all([checker.runNow(), other.checker.runNow(), lanes.recoverDeadExecutors()]);
      const until = Date.now() + 15_000;
      while (!calls.some((call) => call.workflowId === raced.workflowId) && Date.now() < until) {
        await sleep(100);
      }
      await sleep(1_500);
      expect(calls.filter((call) => call.workflowId === raced.workflowId)).toEqual([
        { workflowId: raced.workflowId, attempt: 2 },
      ]);
      const [recovered] = await shared!.admin.unsafe<{ n: number }[]>(
        `select recovery_attempts::int as n from ${dbos()}.workflow_status where workflow_uuid = $1`,
        [raced.jobId],
      );
      expect(recovered?.n).toBe(2);

      // A live executor's running run is never recovered.
      const live = await abandon("live-executor");
      await shared!.admin.unsafe(
        `insert into ${SCHEMA}.orchestrator_processes
           (process_id, role, release, drain, engine_running, moves_seen, seen_at)
         values ('live-executor', 'control', 'test', 'auto', true, '{}'::text[], now())`,
      );
      expect(casesFor(await checker.runNow(), live.workflowId)).toEqual([]);
      await lanes.recoverDeadExecutors();
      await sleep(1_000);
      expect(calls.some((call) => call.workflowId === live.workflowId)).toBe(false);
    } finally {
      await checker.close();
      await other.checker.close();
      await clean();
    }
  }, 90_000);

  test("healthy jobs are never flagged: a long job within its deadline, a delayed job, a busy lane", async () => {
    if (skip()) return;
    await clean();
    let finish: () => void = () => undefined;
    const long = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const started: string[] = [];
    const lanes = await open({
      indexDocument: async (input: { documentId: string }) => {
        started.push(input.documentId);
        await long;
        return { indexed: true };
      },
    });
    const { checker } = checkerFor({ jobs: jobsOf(lanes) });
    try {
      const running = `document-index-${crypto.randomUUID()}`;
      await apiJobs!.startWorkflow({
        workflowType: "documentIndexWorkflow",
        workflowId: running,
        input: { documentId: running },
      });
      const delayed = `document-index-${crypto.randomUUID()}`;
      await apiJobs!.startWorkflow({
        workflowType: "documentIndexWorkflow",
        workflowId: delayed,
        input: { documentId: delayed },
        startAfter: new Date(Date.now() + 10 * MINUTE),
      });
      const deadline = Date.now() + 10_000;
      while (!started.includes(running) && Date.now() < deadline) await sleep(50);
      const durations: number[] = [];
      let statements = 0;
      for (let round = 0; round < 5; round += 1) {
        await sleep(GRACE_MS);
        const report = await checker.runNow();
        expect(report.cases).toEqual([]);
        durations.push(report.durationMs);
        statements = report.statements;
      }
      durations.sort((x, y) => x - y);
      console.info(
        `stuck-work jobs check cost: ${statements} statements, median ${durations[2]!.toFixed(1)} ms, max ${durations[4]!.toFixed(1)} ms`,
      );
      // Two detection queries on DBOS's status indexes, each after a
      // catalog lookup of the workflow table; nothing else when healthy.
      expect(statements).toBeLessThanOrEqual(4);
    } finally {
      finish();
      await checker.close();
      await clean();
    }
  }, 60_000);
});
