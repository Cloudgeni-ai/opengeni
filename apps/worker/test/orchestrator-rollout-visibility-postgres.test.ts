import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Context } from "@temporalio/activity";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import {
  ORCHESTRATOR_ENGINE_NOT_RUNNING_METRIC,
  ORCHESTRATOR_POSTGRES_OVERDUE_WORK_METRIC,
  OrchestratorWorkspaceStartsNotReadyError,
  createOrchestratorStartsInFlight,
  orchestratorPostgresOverdueWork,
  orchestratorPostgresOwnedWork,
  orchestratorRetainedRuns,
  recordOrchestratorCutoverMarker,
  trackedOrchestratorStarter,
} from "@opengeni/orchestrator";
import { requestOrchestratorWorkspaceEngine } from "@opengeni/orchestrator/operator";
import { OrchestratorJobs, PgBoss } from "@opengeni/orchestrator/jobs";
import {
  orchestratorJobsSchema,
  orchestratorPgBossOptions,
  settleOrchestratorWorkspaceEngine,
} from "@opengeni/orchestrator/testing";
import { waitFor } from "@opengeni/testing/process";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createScheduledTaskSynchronizer } from "@opengeni/orchestrator/schedules";
import {
  createOrchestratorWorkerRuntime,
  ORCHESTRATOR_POSTGRES_OWNED_WORK_METRIC,
} from "../src/orchestrator/runtime";
import { createWorkerWorkflowStarts, workspaceRoutedWorkerStarts } from "../src/workflow-starts";
import { rigProviderImageRefreshWorkflowId } from "../src/activities/rig-provider-image-refresh";

// What operators see while the Postgres orchestrator runs, or should
// (docs/postgres-orchestrator.md §3, §5), without a Temporal server:
// - the Postgres-owned drain check (sessions, turns, schedules, jobs) as a
//   gauge, the check before an image rollback;
// - overdue Postgres-owned schedule fires and queued jobs (nobody runs the
//   tick or the job lanes) as a gauge and an error log;
// - the drain-phase warning only where Temporal ran (not on a fresh
//   Postgres-only install);
// - a failing periodic marker check names its cause (SQLSTATE) in the
//   message, info first and a warning only while it persists.

const SCHEMA = "og_rollout_visibility";

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let boss: PgBoss | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-rollout-visibility", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: SCHEMA });
  boss = new PgBoss(orchestratorPgBossOptions({ db: client.db, dbSchema: SCHEMA, role: "api" }));
  await boss.start();
}, 300_000);

afterAll(async () => {
  await boss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  await client?.close();
  await shared?.release();
}, 120_000);

type Line = { level: "info" | "warn" | "error"; message: string };

function capture() {
  const lines: Line[] = [];
  const gauges = new Map<string, number>();
  const observability = {
    info: (message: string) => void lines.push({ level: "info", message }),
    warn: (message: string) => void lines.push({ level: "warn", message }),
    error: (message: string) => void lines.push({ level: "error", message }),
    setGauge: (input: { name: string; labels?: Record<string, string>; value: number }) =>
      void gauges.set(`${input.name}{${input.labels?.kind ?? ""}}`, input.value),
  };
  return { lines, gauges, observability: observability as never };
}

async function postgresOwnedSchedule(db: DbClient["db"]) {
  const scope = (
    await bootstrapWorkspace(db, {
      accountExternalSource: "test",
      accountExternalId: crypto.randomUUID(),
      accountName: "Rollout visibility",
      workspaceExternalSource: "test",
      workspaceExternalId: crypto.randomUUID(),
      workspaceName: "Rollout visibility",
      subjectId: crypto.randomUUID(),
    })
  ).workspaceGrants[0]!;
  const task = await createScheduledTask(db, {
    ...scope,
    name: "Every five minutes",
    status: "active",
    schedule: { type: "interval", everySeconds: 300 },
    temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "buffer_one",
    agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
    metadata: {},
    createdBy: { kind: "subject", subjectId: scope.subjectId },
  });
  await createScheduledTaskSynchronizer({
    engines: { primary: "postgres", temporal: false, postgres: true },
    temporalSynchronizer: {
      sync: async () => {
        throw new Error("unused");
      },
      remove: async () => undefined,
    },
    db,
    jobs: new OrchestratorJobs(boss!, db, { dbSchema: SCHEMA, workflows: ORCHESTRATOR_WORKFLOWS }),
  }).sync(task);
  return { scope, task };
}

describe("Postgres orchestrator rollout visibility", () => {
  test("overdue Postgres-owned schedule fires and queued jobs are counted, gauged and logged", async () => {
    if (!client || !shared) return;
    const db = client.db;
    const admin = shared.admin;
    const { scope, task } = await postgresOwnedSchedule(db);
    const jobs = new OrchestratorJobs(boss!, db, {
      dbSchema: SCHEMA,
      workflows: ORCHESTRATOR_WORKFLOWS,
    });
    const workflowId = `${task.temporalScheduleId}-workflow-2026-12-07T18:00:00Z`;
    await jobs.startWorkflow({
      workflowType: "scheduledTaskFireWorkflow",
      workflowId,
      input: {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        taskId: task.id,
        triggerType: "scheduled",
      },
    });
    // Fresh: nothing is overdue yet.
    expect(await orchestratorPostgresOverdueWork(db, { graceMs: 5 * 60_000 })).toMatchObject({
      schedules: 0,
      jobs: 0,
    });
    // Nobody ticked or ran them for twenty minutes.
    await admin.unsafe(
      `update ${SCHEMA}.scheduled_task_orchestration_claims
         set next_fire_at = now() - interval '20 minutes', claim_until = null
       where task_id = $1`,
      [task.id],
    );
    await admin.unsafe(
      `update ${orchestratorJobsSchema(SCHEMA)}.job
         set start_after = now() - interval '20 minutes' where singleton_key = $1`,
      [workflowId],
    );
    const overdue = await orchestratorPostgresOverdueWork(db, { graceMs: 5 * 60_000 });
    expect(overdue.schedules).toBe(1);
    expect(overdue.jobs).toBe(1);
    expect(Math.round(overdue.oldestScheduleAgeMs! / 60_000)).toBe(20);
    // A tick holding the task's claim is working on it: not overdue.
    await admin.unsafe(
      `update ${SCHEMA}.scheduled_task_orchestration_claims
         set claim_until = now() + interval '1 minute' where task_id = $1`,
      [task.id],
    );
    expect((await orchestratorPostgresOverdueWork(db, { graceMs: 5 * 60_000 })).schedules).toBe(0);
    await admin.unsafe(
      `update ${SCHEMA}.scheduled_task_orchestration_claims set claim_until = null
       where task_id = $1`,
      [task.id],
    );

    // A Postgres-only control worker reports both, and the drain check.
    const seen = capture();
    const runtime = await createOrchestratorWorkerRuntime({
      role: "control",
      settings: testSettings({
        dbSchema: SCHEMA,
        orchestrator: "postgres",
        orchestratorDrain: "auto",
        temporalHostConfigured: false,
      }),
      db,
      observability: seen.observability,
      ownedWorkEveryMs: 60_000,
    });
    try {
      await waitFor(() => seen.gauges.has(`${ORCHESTRATOR_POSTGRES_OVERDUE_WORK_METRIC}{jobs}`), {
        timeoutMs: 10_000,
      });
      expect(seen.gauges.get(`${ORCHESTRATOR_POSTGRES_OVERDUE_WORK_METRIC}{schedules}`)).toBe(1);
      expect(seen.gauges.get(`${ORCHESTRATOR_POSTGRES_OVERDUE_WORK_METRIC}{jobs}`)).toBe(1);
      const owned = await orchestratorPostgresOwnedWork(db);
      expect(owned.schedules).toBeGreaterThanOrEqual(1);
      expect(owned.jobs).toBeGreaterThanOrEqual(1);
      expect(seen.gauges.get(`${ORCHESTRATOR_POSTGRES_OWNED_WORK_METRIC}{schedules}`)).toBe(
        owned.schedules,
      );
      expect(seen.gauges.get(`${ORCHESTRATOR_POSTGRES_OWNED_WORK_METRIC}{jobs}`)).toBe(owned.jobs);
      const error = seen.lines.find(
        (line) => line.level === "error" && line.message.includes("overdue"),
      );
      expect(error?.message).toContain("1 Postgres-owned schedule fires (oldest 20 min late)");
      expect(error?.message).toContain("1 queued jobs (oldest 20 min waiting)");
    } finally {
      await runtime!.close();
      await admin.unsafe(`delete from ${orchestratorJobsSchema(SCHEMA)}.job`);
      await admin.unsafe(
        `update ${SCHEMA}.scheduled_task_orchestration_claims set next_fire_at = now() + interval '1 hour'`,
      );
    }
  }, 60_000);

  test("the drain-phase warning appears only where Temporal ran", async () => {
    if (!client || !shared) return;
    const db = client.db;
    const admin = shared.admin;
    const settings = testSettings({
      dbSchema: SCHEMA,
      orchestrator: "postgres",
      orchestratorDrain: "auto",
      temporalHostConfigured: false,
    });
    const start = async () => {
      const seen = capture();
      const runtime = await createOrchestratorWorkerRuntime({
        role: "control",
        settings,
        db,
        observability: seen.observability,
        ownedWorkEveryMs: 60_000,
      });
      await runtime!.close();
      return seen.lines;
    };
    // A fresh Postgres-only install: no Temporal host, nothing Temporal's.
    await admin.unsafe(`delete from ${SCHEMA}.orchestrator_cutover_marker`);
    await admin.unsafe(`delete from ${SCHEMA}.orchestrator_sessions where backend = 'temporal'`);
    await admin.unsafe(
      `update ${SCHEMA}.scheduled_task_orchestration_claims set backend = 'postgres'`,
    );
    for (let restart = 0; restart < 2; restart += 1) {
      const lines = await start();
      expect(lines.some((line) => line.message.includes("without the drain phase"))).toBe(false);
      expect(
        lines.some(
          (line) => line.level === "info" && line.message.includes("Postgres-only install"),
        ),
      ).toBe(true);
    }
    // A session recorded as Temporal's: Temporal ran here.
    const sessionId = crypto.randomUUID();
    await admin.unsafe(
      `insert into ${SCHEMA}.orchestrator_sessions
         (session_id, workspace_id, workflow_id, task_queue, backend)
       values ($1, $2, $3, 'opengeni-runs-ts', 'temporal')`,
      [sessionId, crypto.randomUUID(), `session-${sessionId}`],
    );
    try {
      const lines = await start();
      const warning = lines.find(
        (line) => line.level === "warn" && line.message.includes("without the drain phase"),
      );
      expect(warning?.message).toContain("sessions recorded as Temporal's");
    } finally {
      await admin.unsafe(`delete from ${SCHEMA}.orchestrator_sessions where session_id = $1`, [
        sessionId,
      ]);
    }
    // A configured Temporal host is history too (here with the drain off,
    // so this process runs no Temporal engine itself).
    const seen = capture();
    const configured = await createOrchestratorWorkerRuntime({
      role: "control",
      settings: testSettings({
        dbSchema: SCHEMA,
        orchestrator: "postgres",
        orchestratorDrain: "false",
        temporalHostConfigured: true,
      }),
      db,
      observability: seen.observability,
      ownedWorkEveryMs: 60_000,
    });
    await configured!.close();
    expect(
      seen.lines.find((line) => line.message.includes("without the drain phase"))?.message,
    ).toContain("OPENGENI_TEMPORAL_HOST is set");
  }, 60_000);

  test("a failing marker check names its cause: info first, a warning while it persists", async () => {
    if (!client || !shared) return;
    const db = client.db;
    const admin = shared.admin;
    const role = decodeURIComponent(new URL(shared.appUrl).username);
    await admin.unsafe(`delete from ${SCHEMA}.orchestrator_cutover_marker`);
    const settings = testSettings({
      dbSchema: SCHEMA,
      orchestrator: "temporal",
      orchestratorDrain: "auto",
    });
    const revoke = () =>
      admin.unsafe(`revoke select on ${SCHEMA}.orchestrator_cutover_marker from "${role}"`);
    // The window between the migration creating the table and role
    // provisioning granting it: the runtime role cannot read the marker. At
    // startup that goes into the startup retry (never "no marker").
    await revoke();
    try {
      await expect(
        createOrchestratorWorkerRuntime({ role: "turn", settings, db, markerRecheckMs: 100 }),
      ).rejects.toThrow();
    } finally {
      await admin.unsafe(`grant select on ${SCHEMA}.orchestrator_cutover_marker to "${role}"`);
    }
    // Afterwards, in the periodic check: logged with its cause, then retried.
    const seen = capture();
    const runtime = await createOrchestratorWorkerRuntime({
      role: "turn",
      settings,
      db,
      markerRecheckMs: 100,
      observability: seen.observability,
    });
    await revoke();
    try {
      expect(runtime!.worker.dormant).toBe(true);
      await waitFor(() => seen.lines.some((line) => line.level === "warn"), { timeoutMs: 10_000 });
      const failures = seen.lines.filter((line) => line.message.includes("marker check failed"));
      expect(failures[0]!.level).toBe("info");
      expect(failures[0]!.message).toContain("SQLSTATE 42501");
      expect(failures[0]!.message).toContain("1 in a row");
      expect(failures[1]!.level).toBe("warn");
      expect(failures[1]!.message).toContain("2 in a row");
      // Readiness stays as it was (Temporal only, healthy).
      await runtime!.check();
      // Granted again: one info line once a check completes, then quiet. (A
      // check in flight at the grant may still report its failure first.)
      await admin.unsafe(`grant select on ${SCHEMA}.orchestrator_cutover_marker to "${role}"`);
      await waitFor(
        () => seen.lines.some((line) => line.message.includes("checks succeed again after")),
        { timeoutMs: 10_000 },
      );
      expect(
        seen.lines
          .filter((line) => line.message.includes("cannot read"))
          .map((line) => line.message),
      ).toEqual([]);
      const count = seen.lines.length;
      await Bun.sleep(500);
      expect(seen.lines.slice(count).filter((line) => line.level !== "info")).toEqual([]);
    } finally {
      await admin.unsafe(`grant select on ${SCHEMA}.orchestrator_cutover_marker to "${role}"`);
      await runtime!.close();
    }
  }, 60_000);

  test("a dormant worker whose in-place start fails keeps its own Temporal signaler open", async () => {
    if (!client || !shared) return;
    const db = client.db;
    await shared.admin.unsafe(`delete from ${SCHEMA}.orchestrator_cutover_marker`);
    const seen = capture();
    const runtime = await createOrchestratorWorkerRuntime({
      role: "turn",
      // Invalid TLS material: the engine's own Temporal connection fails.
      settings: testSettings({
        dbSchema: SCHEMA,
        orchestrator: "temporal",
        orchestratorDrain: "auto",
        temporalTlsClientCertificateBase64: "!not-base64!",
        temporalTlsClientPrivateKeyBase64: "!not-base64!",
      }),
      db,
      markerRecheckMs: 50,
      observability: seen.observability,
    });
    const calls: string[] = [];
    const signaler = await runtime!.createSignaler(
      async () =>
        ({
          wakeSessionWorkflow: async () => void calls.push("temporal:wake"),
          close: async () => void calls.push("temporal:close"),
        }) as never,
    );
    try {
      expect(runtime!.worker.dormant).toBe(true);
      await recordOrchestratorCutoverMarker(db);
      await waitFor(
        () =>
          seen.lines.filter((line) => line.message.includes("could not start in this process"))
            .length >= 2,
        { timeoutMs: 10_000 },
      );
      await signaler.wakeSessionWorkflow({} as never);
      expect(calls).toEqual(["temporal:wake"]);
    } finally {
      await runtime!.close();
      await signaler.close();
      await shared.admin.unsafe(`delete from ${SCHEMA}.orchestrator_cutover_marker`);
    }
    expect(calls).toEqual(["temporal:wake", "temporal:close"]);
  }, 60_000);

  // Review (PR #8574 round 9): while a dormant worker's engine could not
  // start, its starts of a workspace on Postgres went to Temporal unrouted;
  // a move still waiting for acknowledgement must keep starting on Temporal.
  test("a dormant worker whose engine cannot start refuses the starts of a workspace on Postgres, and starts a waiting move's on Temporal, tracked", async () => {
    if (!client || !shared) return;
    const db = client.db;
    const operator = createDb(shared.adminUrl, { max: 1, searchPath: SCHEMA });
    await shared.admin.unsafe(
      `delete from ${SCHEMA}.orchestrator_cutover_marker; delete from ${SCHEMA}.orchestrator_workspace_engines`,
    );
    const effective = crypto.randomUUID();
    const waiting = crypto.randomUUID();
    const back = crypto.randomUUID();
    const other = crypto.randomUUID();
    for (const workspaceId of [effective, waiting, back]) {
      await requestOrchestratorWorkspaceEngine(operator.db, { workspaceId, engine: "postgres" });
    }
    // One move already switched (every process acknowledged it earlier).
    // Another moved back: switched to Temporal, not settled yet (its
    // Postgres work may still run).
    const backMove = await requestOrchestratorWorkspaceEngine(operator.db, {
      workspaceId: back,
      engine: "temporal",
    });
    await shared.admin.unsafe(
      `update ${SCHEMA}.orchestrator_workspace_engines set effective_at = now() - interval '1 millisecond' where workspace_id = any($1::uuid[])`,
      [[effective, back]],
    );
    const seen = capture();
    const runtime = await createOrchestratorWorkerRuntime({
      role: "turn",
      // Invalid TLS material: the engine's own Temporal connection fails.
      settings: testSettings({
        dbSchema: SCHEMA,
        orchestrator: "temporal",
        orchestratorDrain: "auto",
        temporalTlsClientCertificateBase64: "!not-base64!",
        temporalTlsClientPrivateKeyBase64: "!not-base64!",
      }),
      db,
      markerRecheckMs: 50,
      observability: seen.observability,
    });
    const started: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let holding = false;
    const inFlight = createOrchestratorStartsInFlight();
    // The worker entry's Temporal client: its starts counted while in flight.
    const temporal = trackedOrchestratorStarter(
      {
        start: async (_type: string, options: { workflowId: string }) => {
          started.push(options.workflowId);
          if (holding) await held;
        },
      },
      inFlight,
    );
    // The worker entry's wiring (apps/worker/src/index.ts): no job starts
    // while the engine is not running.
    const starts = workspaceRoutedWorkerStarts(
      createWorkerWorkflowStarts({ temporalTaskQueue: "opengeni" }, temporal as never),
      () => undefined,
      (workspaceId) => runtime!.startsHeld!(workspaceId),
    );
    const title = (workspaceId: string) =>
      starts.startSessionTitleWorkflow!({
        accountId: crypto.randomUUID(),
        workspaceId,
        operationId: crypto.randomUUID(),
      });
    try {
      await waitFor(
        () =>
          seen.lines.filter((line) => line.message.includes("could not start in this process"))
            .length >= 2,
        { timeoutMs: 10_000 },
      );
      expect(runtime!.engines.postgres).toBe(false);
      expect(await title(effective).catch((error: unknown) => error)).toBeInstanceOf(
        OrchestratorWorkspaceStartsNotReadyError,
      );
      expect(await title(back).catch((error: unknown) => error)).toBeInstanceOf(
        OrchestratorWorkspaceStartsNotReadyError,
      );
      expect(started).toEqual([]);
      // The waiting move cannot switch before this process acknowledges it,
      // after the starts it tracks: its start goes to Temporal, counted.
      holding = true;
      const waitingStart = title(waiting);
      await waitFor(() => started.length === 1, { timeoutMs: 5_000 });
      expect(inFlight.count()).toBe(1);
      release();
      expect(await waitingStart).toBe("started");
      expect(inFlight.count()).toBe(0);
      expect(await title(other)).toBe("started");
      expect(started).toHaveLength(2);
      // Once the move back settles (Postgres has nothing left), its starts
      // go to Temporal from the next check.
      expect(await settleOrchestratorWorkspaceEngine(db, backMove)).toBe(true);
      await waitFor(() => !runtime!.startsHeld!(back), { timeoutMs: 10_000 });
      expect(await title(back)).toBe("started");
      expect(started).toHaveLength(3);
    } finally {
      release();
      await runtime!.close();
      await operator.close();
      await shared.admin.unsafe(`delete from ${SCHEMA}.orchestrator_workspace_engines`);
    }
  }, 60_000);

  // P3 follow-up of PR #8574: a worker with OPENGENI_ORCHESTRATOR_DRAIN=false
  // that started after a move took effect sent the workspace's new work to
  // Temporal unrouted and ran its sessions' Temporal turns unfenced, next to
  // the Postgres engine's.
  test("a DRAIN=false worker refuses a workspace on Postgres's starts, fences its sessions' Temporal peeks and names it", async () => {
    if (!client || !shared) return;
    const db = client.db;
    const operator = createDb(shared.adminUrl, { max: 1, searchPath: SCHEMA });
    await shared.admin.unsafe(
      `delete from ${SCHEMA}.orchestrator_cutover_marker; delete from ${SCHEMA}.orchestrator_workspace_engines`,
    );
    const onPostgres = crypto.randomUUID();
    const other = crypto.randomUUID();
    await requestOrchestratorWorkspaceEngine(operator.db, {
      workspaceId: onPostgres,
      engine: "postgres",
    });
    await shared.admin.unsafe(
      `update ${SCHEMA}.orchestrator_workspace_engines set effective_at = now() - interval '1 millisecond' where workspace_id = $1::uuid`,
      [onPostgres],
    );
    const sessionId = crypto.randomUUID();
    await shared.admin.unsafe(
      `insert into ${SCHEMA}.orchestrator_sessions
         (session_id, account_id, workspace_id, workflow_id, task_queue, backend)
       values ($1, $2, $3, $4, 'opengeni-runs-ts', 'postgres')`,
      [sessionId, crypto.randomUUID(), onPostgres, `session-${sessionId}`],
    );
    const seen = capture();
    const runtime = await createOrchestratorWorkerRuntime({
      role: "turn",
      settings: testSettings({
        dbSchema: SCHEMA,
        orchestrator: "temporal",
        orchestratorDrain: "false",
      }),
      db,
      markerRecheckMs: 50,
      observability: seen.observability,
    });
    const started: string[] = [];
    const starts = workspaceRoutedWorkerStarts(
      createWorkerWorkflowStarts({ temporalTaskQueue: "opengeni" }, {
        start: async (_type: string, options: { workflowId: string }) =>
          void started.push(options.workflowId),
      } as never),
      () => undefined,
      (workspaceId) => runtime!.startsHeld!(workspaceId),
    );
    const title = (workspaceId: string) =>
      starts.startSessionTitleWorkflow!({
        accountId: crypto.randomUUID(),
        workspaceId,
        operationId: crypto.randomUUID(),
      });
    let peeked = 0;
    const activities = runtime!.worker.fenceTemporalActivities({
      peekSessionWork: async () => {
        peeked += 1;
        return { kind: "work" };
      },
    });
    const context = spyOn(Context, "current").mockImplementation(
      () =>
        ({
          info: {
            workflowExecution: { workflowId: `session-${sessionId}`, runId: crypto.randomUUID() },
          },
        }) as never,
    );
    try {
      expect(runtime!.engines.postgres).toBe(false);
      expect(await title(onPostgres).catch((error: unknown) => error)).toBeInstanceOf(
        OrchestratorWorkspaceStartsNotReadyError,
      );
      expect(started).toEqual([]);
      expect(await title(other)).toBe("started");
      expect(started).toHaveLength(1);
      // The Temporal turn of a session the Postgres engine owns never runs here.
      expect(
        await activities.peekSessionWork({ sessionId, workspaceId: onPostgres } as never),
      ).toEqual({ kind: "unavailable" });
      expect(peeked).toBe(0);
      expect(
        seen.lines.some(
          (line) =>
            line.level === "error" &&
            line.message.includes("OPENGENI_ORCHESTRATOR_DRAIN=false") &&
            line.message.includes(onPostgres),
        ),
      ).toBe(true);
      expect(seen.gauges.get(`${ORCHESTRATOR_ENGINE_NOT_RUNNING_METRIC}{}`)).toBe(1);
      // The engine never starts here.
      await Bun.sleep(200);
      expect(runtime!.engines.postgres).toBe(false);
      expect(seen.lines.some((line) => line.message.includes("started the Postgres engine"))).toBe(
        false,
      );
    } finally {
      context.mockRestore();
      await runtime!.close();
      await operator.close();
      await shared.admin.unsafe(
        `delete from ${SCHEMA}.orchestrator_sessions where session_id = $1::uuid`,
        [sessionId],
      );
      await shared.admin.unsafe(`delete from ${SCHEMA}.orchestrator_workspace_engines`);
    }
  }, 60_000);

  // Review (PR #8574 round 11, r4912189789): once a move back settles, the
  // workspace is not listed and a dormant worker starts its work on Temporal
  // directly, which does not know the run the Postgres engine retains. The
  // day's failed rig image rebuild then ran again on the next turn.
  test("a rig image refresh that failed on Postgres is not started again on Temporal the same day after the move back settles", async () => {
    if (!client || !shared) return;
    const db = client.db;
    const jobs = new OrchestratorJobs(boss!, db, {
      dbSchema: SCHEMA,
      workflows: ORCHESTRATOR_WORKFLOWS,
    });
    const workspaceId = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    const contentHash = `sha256:${"a".repeat(64)}`;
    // The day's automatic rebuild ran on Postgres and failed.
    const workflowId = rigProviderImageRefreshWorkflowId({ versionId, contentHash });
    await jobs.startWorkflow({
      workflowType: "rigVerificationWorkflow",
      workflowId,
      input: { workspaceId, versionId },
    });
    await shared.admin.unsafe(
      `update ${orchestratorJobsSchema(SCHEMA)}.job
         set state = 'failed', completed_on = now() where singleton_key = $1`,
      [workflowId],
    );
    expect(await jobs.latestRun(workflowId)).toBe("FAILED");
    const started: string[] = [];
    // The worker entry's Temporal client (apps/worker/src/index.ts).
    const temporal = trackedOrchestratorStarter(
      {
        start: async (_type: string, options: { workflowId: string }) => {
          started.push(options.workflowId);
        },
      },
      createOrchestratorStartsInFlight(),
      undefined,
      orchestratorRetainedRuns(db, SCHEMA),
    );
    // The move back settled: nothing is held, the engine is not running.
    const starts = workspaceRoutedWorkerStarts(
      createWorkerWorkflowStarts({ temporalTaskQueue: "opengeni" }, temporal as never),
      () => undefined,
      () => false,
    );
    expect(
      await starts.startRigProviderImageRefresh!({ workspaceId, versionId, contentHash }),
    ).toBe("already_running");
    expect(started).toEqual([]);
    // Another version has no run on record: it starts on Temporal.
    const otherVersion = crypto.randomUUID();
    expect(
      await starts.startRigProviderImageRefresh!({
        workspaceId,
        versionId: otherVersion,
        contentHash,
      }),
    ).toBe("started");
    expect(started).toEqual([
      rigProviderImageRefreshWorkflowId({ versionId: otherVersion, contentHash }),
    ]);
    // Other reuse policies start without the lookup (a session title).
    expect(
      await starts.startSessionTitleWorkflow!({
        accountId: crypto.randomUUID(),
        workspaceId,
        operationId: crypto.randomUUID(),
      }),
    ).toBe("started");
    // A database without the job schema has no runs there.
    expect(await orchestratorRetainedRuns(db, "og_no_such_schema")(workflowId)).toBeNull();
  }, 60_000);
});
