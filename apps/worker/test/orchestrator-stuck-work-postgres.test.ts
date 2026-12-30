// opengeni:test-bounds-tolerate-load: the one bound counts statements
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
  PgBoss,
  type PostgresJobsRuntime,
} from "@opengeni/orchestrator/jobs";
import {
  databaseClockMs,
  orchestratorJobsSchema,
  orchestratorPgBossOptions,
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
// user schedules and pg-boss jobs on PostgreSQL, on the restricted runtime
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
let apiBoss: PgBoss | null = null;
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
  apiBoss = new PgBoss(orchestratorPgBossOptions({ db: second.db, dbSchema: SCHEMA, role: "api" }));
  await apiBoss.start();
  apiJobs = new OrchestratorJobs(apiBoss, second.db, {
    dbSchema: SCHEMA,
    workflows: ORCHESTRATOR_WORKFLOWS,
  });
}, 300_000);

afterAll(async () => {
  await apiBoss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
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
    appliedClockRevision: 0,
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
    `select singleton_key as key from ${orchestratorJobsSchema(SCHEMA)}.job
     where name = $1 and singleton_key like $2 order by singleton_key`,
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
      runtime: { idlePollMs: 100, shutdownGraceMs: 1_000 },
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

describe("stuck pg-boss jobs", () => {
  const runtimes: PostgresJobsRuntime[] = [];
  const open = async (
    activities: Record<string, unknown>,
    idlePollMs: number,
    idlePollStartMs?: number,
  ) => {
    const opened = await openPostgresJobsRuntime({
      workflows: ORCHESTRATOR_WORKFLOWS,
      settings: { dbSchema: SCHEMA },
      db: first!.db,
      role: "control",
      definitions: jobStepDefinition,
      log: quiet,
      idlePollMs,
      ...(idlePollStartMs ? { idlePollStartMs } : {}),
      shutdownGraceMs: 1_000,
    });
    opened.runLanes(activities as never);
    runtimes.push(opened);
    return opened;
  };
  const jobsOf = (runtime: PostgresJobsRuntime) => ({
    queues: QUEUES,
    localQueues: runtime.laneQueues,
    supervise: (queue: string) => runtime.boss.supervise(queue),
    wakeLanes: () => runtime.wakeLanes(),
  });
  const clean = async () => {
    await Promise.allSettled(runtimes.splice(0).map((runtime) => runtime.close()));
    if (shared) await shared.admin.unsafe(`delete from ${orchestratorJobsSchema(SCHEMA)}.job`);
  };
  afterAll(clean, 60_000);

  test("job_overdue: a job no lane picked up is woken for, and runs once", async () => {
    if (skip()) return;
    await clean();
    const calls: string[] = [];
    const activities = {
      indexDocument: async (input: { documentId: string }) => {
        calls.push(input.documentId);
        return { indexed: true };
      },
    };
    // A live control process whose lanes idle for an hour: only a local wake
    // makes them fetch (the API's sends cannot wake them). Their first idle
    // poll is already an hour away (no 1 s, 2 s, 4 s... backoff to wait out).
    const lanes = await open(activities, 3_600_000, 3_600_000);
    const { checker, recorder } = checkerFor({ jobs: jobsOf(lanes) });
    try {
      // The lanes' first fetch is done and they sleep.
      await sleep(500);
      const workflowId = `document-index-${crypto.randomUUID()}`;
      await apiJobs!.startWorkflow({
        workflowType: "documentIndexWorkflow",
        workflowId,
        input: { documentId: workflowId },
      });
      await sleep(GRACE_MS * 2);
      expect(calls).toEqual([]);
      const report = await checker.runNow();
      expect(casesFor(report, workflowId)).toMatchObject([
        { kind: "job_overdue", action: "wake", ids: { queue: QUEUE, workflow: workflowId } },
      ]);
      expect(recorder.repairs("job_overdue", "wake")).toBe(1);
      expect(recorder.logged("job_overdue", workflowId).length).toBe(1);
      const deadline = Date.now() + 10_000;
      while (!calls.includes(workflowId) && Date.now() < deadline) await sleep(50);
      expect(calls).toEqual([workflowId]);

      // Race: the checker's wake, the lanes' own wake and a second process's
      // lanes starting (their first fetch).
      const raced = `document-index-${crypto.randomUUID()}`;
      await apiJobs!.startWorkflow({
        workflowType: "documentIndexWorkflow",
        workflowId: raced,
        input: { documentId: raced },
      });
      await sleep(GRACE_MS * 2);
      await Promise.all([
        checker.runNow(),
        Promise.resolve(lanes.wakeLanes()),
        open(activities, 100),
        checker.runNow(),
      ]);
      const until = Date.now() + 10_000;
      while (!calls.includes(raced) && Date.now() < until) await sleep(50);
      await sleep(1_000);
      expect(calls.filter((id) => id === raced)).toEqual([raced]);
    } finally {
      await checker.close();
      await clean();
    }
  }, 60_000);

  test("job_unknown_step: a job only workers without its step keep putting back is reported, not repaired", async () => {
    if (skip()) return;
    await clean();
    // Only an older release runs: it has no step for document indexing, so
    // it puts the job back (each put-back moves start_after, so job_overdue
    // never sees it). A long put-back delay keeps the job waiting, not
    // briefly active in a refetch, when the checker looks.
    const older = await openPostgresJobsRuntime({
      workflows: ORCHESTRATOR_WORKFLOWS,
      settings: { dbSchema: SCHEMA },
      db: first!.db,
      role: "control",
      definitions: (data) =>
        data.workflowType === "documentIndexWorkflow" ? undefined : jobStepDefinition(data),
      log: quiet,
      idlePollMs: 100,
      unknownStepRetryMs: 60_000,
      shutdownGraceMs: 1_000,
    });
    older.runLanes({} as never);
    runtimes.push(older);
    const { checker, recorder } = checkerFor({ jobs: jobsOf(older) });
    try {
      const workflowId = `document-index-${crypto.randomUUID()}`;
      await apiJobs!.startWorkflow({
        workflowType: "documentIndexWorkflow",
        workflowId,
        input: { documentId: workflowId },
      });
      await sleep(GRACE_MS * 3);
      const report = await checker.runNow();
      const cases = casesFor(report, workflowId);
      expect(cases).toMatchObject([
        {
          kind: "job_unknown_step",
          action: "none",
          reason: "no_local_repair",
          ids: { queue: QUEUE, workflow: workflowId, workflow_type: "documentIndexWorkflow" },
        },
      ]);
      expect(cases[0]!.overdueMs).toBeGreaterThanOrEqual(GRACE_MS);
      expect(recorder.repairs("job_unknown_step", "none")).toBe(1);
      expect(recorder.logged("job_unknown_step", workflowId).length).toBe(1);
    } finally {
      await checker.close();
      await clean();
    }
  }, 60_000);

  test("job_active_expired: a job left active by a dead worker is expired through pg-boss and retried once", async () => {
    if (skip()) return;
    await clean();
    const calls: Array<{ workflowId: string; attempt: number }> = [];
    const lanes = await open(
      {
        dispatchSessionWorkflowWakes: async () => {
          calls.push({
            workflowId: Context.current().info.workflowExecution.workflowId,
            attempt: Context.current().info.attempt,
          });
          return { delivered: 0 };
        },
      },
      100,
    );
    const { checker, recorder } = checkerFor({ jobs: jobsOf(lanes) });
    const other = checkerFor({ jobs: jobsOf(lanes) });
    const jobTable = `${orchestratorJobsSchema(SCHEMA)}.job`;
    // A worker fetched the job and died; its deadline passed long ago, and the
    // supervisors' last expiry pass on the queue was long ago too (in
    // production the grace exceeds pg-boss's 600 s monitor interval).
    const abandon = async () => {
      lanes.drain();
      const workflowId = `session-workflow-wake-dispatcher-${crypto.randomUUID()}`;
      await apiJobs!.startWorkflow({
        workflowType: "sessionWorkflowWakeDispatcherWorkflow",
        workflowId,
        input: null,
      });
      const [job] = (await apiBoss!.fetch(QUEUE)) ?? [];
      expect((job?.data as { workflowId?: string })?.workflowId).toBe(workflowId);
      await shared!.admin.unsafe(
        `update ${jobTable} set started_on = now() - interval '1 day',
          heartbeat_on = now() - interval '1 day' where id = $1`,
        [job!.id],
      );
      await shared!.admin.unsafe(
        `update ${orchestratorJobsSchema(SCHEMA)}.queue set monitor_claim_on = now() - interval '1 hour'`,
      );
      return { workflowId, jobId: job!.id };
    };
    let racing: PostgresJobsRuntime | undefined;
    try {
      await checker.runNow();
      await other.checker.runNow();
      const stuck = await abandon();
      const report = await checker.runNow();
      expect(casesFor(report, stuck.workflowId)).toMatchObject([
        { kind: "job_active_expired", action: "supervise" },
      ]);
      expect(recorder.repairs("job_active_expired", "supervise")).toBe(1);
      expect(recorder.logged("job_active_expired", stuck.jobId).length).toBe(1);
      const [state] = await shared!.admin.unsafe<{ state: string }[]>(
        `select state::text as state from ${jobTable} where id = $1`,
        [stuck.jobId],
      );
      expect(state?.state).not.toBe("active");
      // The dead worker cannot complete the expired attempt.
      await apiBoss!.complete(QUEUE, stuck.jobId).catch(() => undefined);
      // A live lane retries it.
      racing = await open(
        {
          dispatchSessionWorkflowWakes: async () => {
            calls.push({
              workflowId: Context.current().info.workflowExecution.workflowId,
              attempt: Context.current().info.attempt,
            });
            return { delivered: 0 };
          },
        },
        100,
      );
      const deadline = Date.now() + 15_000;
      while (!calls.some((call) => call.workflowId === stuck.workflowId) && Date.now() < deadline) {
        await sleep(100);
      }
      await sleep(1_000);
      expect(calls.filter((call) => call.workflowId === stuck.workflowId)).toEqual([
        { workflowId: stuck.workflowId, attempt: 2 },
      ]);

      // Race: two checkers and pg-boss's own supervise pass on the same job.
      const raced = await abandon();
      await Promise.all([checker.runNow(), other.checker.runNow(), racing.boss.supervise(QUEUE)]);
      const until = Date.now() + 15_000;
      while (!calls.some((call) => call.workflowId === raced.workflowId) && Date.now() < until) {
        await sleep(100);
      }
      await sleep(1_500);
      expect(calls.filter((call) => call.workflowId === raced.workflowId)).toEqual([
        { workflowId: raced.workflowId, attempt: 2 },
      ]);
      const [retries] = await shared!.admin.unsafe<{ n: number }[]>(
        `select count(*)::int as n from ${jobTable} where id = $1 and retry_count = 1`,
        [raced.jobId],
      );
      expect(retries?.n).toBe(1);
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
    const lanes = await open(
      {
        indexDocument: async (input: { documentId: string }) => {
          started.push(input.documentId);
          await long;
          return { indexed: true };
        },
      },
      100,
    );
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
      // Three detection queries on pg-boss's job_i14 index, each after a
      // catalog lookup of the job table; nothing else when healthy.
      expect(statements).toBeLessThanOrEqual(6);
    } finally {
      finish();
      await checker.close();
      await clean();
    }
  }, 60_000);
});
