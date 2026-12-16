import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ScheduledTask } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  createSession,
  type DbClient,
} from "@opengeni/db";
import {
  clearOrchestratorCutoverMarker,
  requestOrchestratorWorkspaceEngine,
} from "@opengeni/orchestrator/operator";
import { ORCHESTRATOR_JOB_QUEUES, OrchestratorJobs, PgBoss } from "@opengeni/orchestrator/jobs";
import {
  advanceScheduledTaskFires,
  createOrchestratedScheduleSynchronizer,
  databaseClockMs,
  listOrchestratorWorkspaceEngines,
  lockScheduledTaskOrchestration,
  orchestratorEngineActivation,
  orchestratorJobsSchema,
  orchestratorPgBossOptions,
  reachOrchestratorWorkspaceMoveSwitch,
  readScheduledTaskOrchestration,
  runScheduledTaskHandoverSweep,
  saveScheduledTaskOrchestration,
  scheduledActionWorkflowId,
  scheduleMatchingTimes,
  withScheduledTaskScope,
} from "@opengeni/orchestrator/testing";
import {
  createTemporalSchedulePort,
  type ScheduledTaskTemporalPort,
} from "@opengeni/orchestrator/schedules";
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
  createOrchestratorWorkspaceRouting,
  orchestratorRetainedRuns,
  startOrchestratorMigrationSweep,
} from "@opengeni/orchestrator";
import {
  createOrchestratorApiWorkflowClient,
  type ApiWorkflowClientBundle,
} from "../../apps/api/src/orchestrator/workflow-client";
import { createOrchestratorWorkerRuntime } from "../../apps/worker/src/orchestrator/runtime";
import { openPostgresWorkerJobsInPlace } from "../../apps/worker/src/orchestrator/jobs/in-place";
import { openPostgresWorkerJobs } from "../../apps/worker/src/orchestrator/jobs/worker-jobs";
import {
  createWorkerWorkflowStarts,
  workspaceRoutedWorkerStarts,
} from "../../apps/worker/src/workflow-starts";
import { orchestratorTestBackend } from "./helpers/orchestrator";

// Per-workspace engine selection (docs/postgres-orchestrator.md §3.1) with a
// real Temporal server: the deployment's primary stays Temporal, workspaces
// listed in orchestrator_workspace_engines run on Postgres. Default processes
// start nothing until a workspace is listed and stop the Postgres side again
// once the list is empty; schedules and jobs follow their workspace's engine,
// and work tied to no workspace stays on Temporal. Session moves are in
// postgres-orchestrator-cutover.integration.ts (its two-engine harness).

const SCHEMA = "og_workspaces";
const TASK_QUEUE = `pg-workspaces-${crypto.randomUUID()}`;
const postgresShard = orchestratorTestBackend() === "postgres";
const suite = postgresShard ? describe.skip : describe;

let services: TestServices | null = null;
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
/** The operator's connection: only it may start a move. */
let operator: DbClient | null = null;
let boss: PgBoss | null = null;
let jobs: OrchestratorJobs | null = null;
let connection: Connection | null = null;
let temporal: Client | null = null;
let port: ScheduledTaskTemporalPort | null = null;
let temporalAddress = "";

beforeAll(async () => {
  if (postgresShard) return;
  const externalTemporalHost = process.env.OPENGENI_TEST_TEMPORAL_HOST?.trim();
  services = externalTemporalHost
    ? ({ temporalHost: externalTemporalHost, down: async () => undefined } as TestServices)
    : await startTestServices({ temporal: true });
  temporalAddress = services.temporalHost;
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-workspaces", SCHEMA);
  if (!shared) throw new Error("these tests need a real PostgreSQL database");
  client = createDb(shared.appUrl, { max: 8, searchPath: SCHEMA });
  operator = createDb(shared.adminUrl, { max: 2, searchPath: SCHEMA });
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
}, 300_000);

afterAll(async () => {
  await boss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  await connection?.close();
  await client?.close();
  await shared?.release();
  await services?.down();
}, 180_000);

async function workspace(name: string) {
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: name,
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: name,
    subjectId: crypto.randomUUID(),
  });
  return access.workspaceGrants[0]!;
}

const clearList = async () =>
  await shared!.admin.unsafe(`delete from ${SCHEMA}.orchestrator_workspace_engines`);
const markerRows = async () =>
  Number(
    (
      await shared!.admin.unsafe<{ n: number }[]>(
        `select count(*)::int as n from ${SCHEMA}.orchestrator_cutover_marker`,
      )
    )[0]!.n,
  );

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
    memo: {
      accountId: subject.accountId,
      workspaceId: subject.workspaceId,
      scheduledTaskId: subject.id,
      name: subject.name,
    },
  };
  try {
    await temporal!.schedule.getHandle(subject.temporalScheduleId).update(() => ({
      spec: options.spec,
      action: options.action,
      policies: options.policies!,
      state: {},
    }));
  } catch (error) {
    if (!(error instanceof ScheduleNotFoundError)) throw error;
    await temporal!.schedule.create(options);
  }
}

async function owner(subject: ScheduledTask): Promise<"postgres" | "temporal" | "split"> {
  const row = await withScheduledTaskScope(client!.db, subject, (tx) =>
    readScheduledTaskOrchestration(tx, subject.id),
  );
  const onTemporal = (await port!.describe(subject.temporalScheduleId)) !== null;
  if (row?.backend === "postgres" && !onTemporal) return "postgres";
  if (!row && onTemporal) return "temporal";
  return "split";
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

/** Which backend started each nominal time in (fromMs, toMs]. */
async function ledger(of: ScheduledTask, fromMs: number, toMs: number) {
  const fired = await shared!.admin.unsafe<{ key: string }[]>(
    `select singleton_key as key from ${orchestratorJobsSchema(SCHEMA)}.job
     where name = $1 and singleton_key like $2`,
    [ORCHESTRATOR_JOB_QUEUES.control, `${of.temporalScheduleId}-workflow-%`],
  );
  const postgres = new Set(fired.map((entry) => entry.key));
  const entries: Array<{ time: string; temporal: boolean; postgres: boolean }> = [];
  for (const time of scheduleMatchingTimes(of.schedule, fromMs, toMs)) {
    const id = scheduledActionWorkflowId(of.temporalScheduleId, time);
    entries.push({
      time: new Date(time).toISOString(),
      temporal: await workflowExists(id),
      postgres: postgres.has(id),
    });
  }
  return {
    doubles: entries.filter((entry) => entry.temporal && entry.postgres),
    misses: entries.filter((entry) => !entry.temporal && !entry.postgres),
    temporal: entries.filter((entry) => entry.temporal).length,
    postgres: entries.filter((entry) => entry.postgres).length,
  };
}

async function workflowExists(workflowId: string): Promise<boolean> {
  try {
    await temporal!.workflow.getHandle(workflowId).describe();
    return true;
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return false;
    throw error;
  }
}

async function terminate(workflowId: string) {
  await temporal!.workflow
    .getHandle(workflowId)
    .terminate("test: done")
    .catch(() => undefined);
}

suite("per-workspace engine selection", () => {
  test("a default control worker starts nothing until a workspace is listed, starts the Postgres engine in place without the marker, and stops it once the list is empty", async () => {
    const db = client!.db;
    await clearList();
    await shared!.admin.unsafe(`delete from ${SCHEMA}.orchestrator_cutover_marker`);
    const settings = testSettings({
      dbSchema: SCHEMA,
      orchestrator: "temporal",
      orchestratorDrain: "auto",
      temporalHost: temporalAddress,
    });
    const lines: string[] = [];
    const runtime = await createOrchestratorWorkerRuntime({
      role: "control",
      settings,
      db,
      markerRecheckMs: 100,
      observability: {
        info: (message: string) => void lines.push(`info ${message}`),
        warn: (message: string) => void lines.push(`warn ${message}`),
        error: (message: string) => void lines.push(`error ${message}`),
      },
    });
    let starts = 0;
    let closes = 0;
    runtime!.onActivated!(async () => {
      starts += 1;
      return { close: async () => void (closes += 1) };
    });
    const target = runtime!.worker.runTarget({ activities: {} });
    const running = target.run();
    const listed = crypto.randomUUID();
    try {
      // Default mode: Temporal only, nothing of the Postgres engine runs.
      expect(runtime!.worker.dormant).toBe(true);
      expect(runtime!.engines.postgres).toBe(false);
      expect(runtime!.primaryFor(listed)).toBe("temporal");
      await Bun.sleep(500);
      expect(starts).toBe(0);
      await runtime!.check();

      for (let round = 1; round <= 2; round += 1) {
        await requestOrchestratorWorkspaceEngine(operator!.db, {
          workspaceId: listed,
          engine: "postgres",
        });
        // Routing waits until every live process (here: this one) runs its
        // engine and read the move.
        expect(runtime!.primaryFor(listed)).toBe("temporal");
        await waitFor(() => runtime!.engines.postgres, { timeoutMs: 15_000 });
        await waitFor(() => starts === round, { timeoutMs: 15_000 });
        await waitFor(
          async () => {
            try {
              await runtime!.check();
              return true;
            } catch {
              return false;
            }
          },
          { timeoutMs: 15_000 },
        );
        await waitFor(() => runtime!.primaryFor(listed) === "postgres", { timeoutMs: 15_000 });
        expect(runtime!.primaryFor(crypto.randomUUID())).toBe("temporal");
        expect(runtime!.primaryFor(null)).toBe("temporal");
        // Started for the list only: no marker, so other processes start
        // nothing for good.
        expect(await markerRows()).toBe(0);
        // The list empties (a settled move back is forgotten): it stops.
        await clearList();
        await waitFor(() => !runtime!.engines.postgres, { timeoutMs: 15_000 });
        expect(closes).toBe(round);
        expect(runtime!.primaryFor(listed)).toBe("temporal");
        await runtime!.check();
        expect(await orchestratorEngineActivation(db)).toEqual({
          marker: false,
          workspaceIds: [],
          heldWorkspaceIds: [],
        });
      }
      expect(lines.filter((line) => line.includes("stopping it in this process"))).toHaveLength(2);
      expect(lines.filter((line) => line.startsWith("error"))).toEqual([]);
    } finally {
      target.shutdown();
      await running;
      await runtime!.close();
    }
  }, 120_000);

  // Review (PR #8574 round 8): the dormant (DRAIN=auto) worker acknowledged a
  // move when its engine started in place, before its job lanes opened, while
  // its workspace starts still went to Temporal.
  test("a dormant worker started in place acknowledges a move only once its job starts are open", async () => {
    const db = client!.db;
    await clearList();
    await shared!.admin.unsafe(
      `delete from ${SCHEMA}.orchestrator_cutover_marker; delete from ${SCHEMA}.orchestrator_processes`,
    );
    const runtime = await createOrchestratorWorkerRuntime({
      role: "control",
      settings: testSettings({
        dbSchema: SCHEMA,
        orchestrator: "temporal",
        orchestratorDrain: "auto",
        temporalHost: temporalAddress,
      }),
      db,
      markerRecheckMs: 100,
      process: {
        processId: crypto.randomUUID(),
        role: "control",
        release: "test",
        drain: "auto",
      },
    });
    // The worker entry's in-place job starts (lanes, crons, schedule tick),
    // held open.
    let openLanes!: () => void;
    const lanesHeld = new Promise<void>((resolve) => (openLanes = resolve));
    let lanesOpen = false;
    runtime!.onActivated!(async () => {
      await lanesHeld;
      lanesOpen = true;
      return { close: async () => undefined };
    });
    const target = runtime!.worker.runTarget({ activities: {} });
    const running = target.run();
    const listed = crypto.randomUUID();
    const effectiveAtMs = async () =>
      (await listOrchestratorWorkspaceEngines(db)).rows.find((row) => row.workspaceId === listed)
        ?.effectiveAtMs ?? Infinity;
    try {
      expect(runtime!.worker.dormant).toBe(true);
      await requestOrchestratorWorkspaceEngine(operator!.db, {
        workspaceId: listed,
        engine: "postgres",
      });
      await waitFor(() => runtime!.engines.postgres, { timeoutMs: 15_000 });
      // The engine runs and sees the move, but its job starts are not open:
      // no acknowledgement, so the move does not switch.
      await waitFor(() => runtime!.listed(listed), { timeoutMs: 15_000 });
      await Bun.sleep(1_000);
      expect(lanesOpen).toBe(false);
      expect(await effectiveAtMs()).toBe(Infinity);
      // Open: the worker acknowledges, and the move switches later.
      openLanes();
      await waitFor(async () => Number.isFinite(await effectiveAtMs()), { timeoutMs: 15_000 });
      expect(lanesOpen).toBe(true);
    } finally {
      openLanes();
      target.shutdown();
      await running;
      await runtime!.close();
      await clearList();
    }
  }, 60_000);

  // P3 follow-up of PR #8574: a worker whose engine started in place kept
  // refusing a workspace on Postgres's starts while its job lanes, schedule
  // tick or internal schedules failed to start, though its job starter was
  // open. It still acknowledges a move only once they have started.
  test("a dormant worker whose job lanes fail to start still routes a workspace on Postgres's starts there", async () => {
    const db = client!.db;
    await clearList();
    await shared!.admin.unsafe(
      `delete from ${SCHEMA}.orchestrator_cutover_marker; delete from ${SCHEMA}.orchestrator_processes`,
    );
    const settings = testSettings({
      dbSchema: SCHEMA,
      orchestrator: "temporal",
      orchestratorDrain: "auto",
      temporalHost: temporalAddress,
    });
    const observability = {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      setGauge: () => undefined,
      incrementCounter: () => undefined,
      observeHistogram: () => undefined,
    };
    const runtime = await createOrchestratorWorkerRuntime({
      role: "control",
      settings,
      db,
      markerRecheckMs: 100,
    });
    // The worker entry's wiring (apps/worker/src/index.ts), with a job
    // starter that fails to open once and lanes that keep failing to start.
    let routed: ReturnType<typeof createWorkerWorkflowStarts> | undefined;
    let opens = 0;
    let runs = 0;
    let lanesUp = false;
    openPostgresWorkerJobsInPlace({
      onActivated: (start) => runtime!.onActivated!(start),
      open: async () => {
        opens += 1;
        if (opens === 1) throw new Error("job starter not reachable");
        return await openPostgresWorkerJobs({
          settings,
          engines: runtime!.engines,
          db,
          role: "control",
          observability: observability as never,
          routing: {
            temporalWorkflow: temporal!.workflow as never,
            primaryFor: (workspaceId) => runtime!.primaryFor(workspaceId),
            listed: (workspaceId) => runtime!.listed(workspaceId),
          },
          runtime: { idlePollMs: 100, shutdownGraceMs: 1_000 },
        });
      },
      routed: (starts) => {
        routed = starts;
      },
      run: async () => {
        runs += 1;
        if (!lanesUp) throw new Error("job lanes not reachable");
        return { close: async () => undefined };
      },
    });
    const starts = workspaceRoutedWorkerStarts(
      createWorkerWorkflowStarts(settings, temporal!.workflow),
      () => routed,
      (workspaceId) => runtime!.startsHeld!(workspaceId),
    );
    const target = runtime!.worker.runTarget({ activities: {} });
    const running = target.run();
    const listed = crypto.randomUUID();
    const acknowledged = async (workspaceId: string) => {
      const [row] = await shared!.admin.unsafe<Array<{ acknowledged: boolean }>>(
        `select effective_at <> 'infinity' as acknowledged
           from ${SCHEMA}.orchestrator_workspace_engines where workspace_id = $1::uuid`,
        [workspaceId],
      );
      return row?.acknowledged ?? false;
    };
    try {
      await requestOrchestratorWorkspaceEngine(operator!.db, {
        workspaceId: listed,
        engine: "postgres",
      });
      // The only live process opens its starter but not its lanes: it does
      // not acknowledge the move.
      await waitFor(() => runtime!.engines.postgres && runs >= 2, { timeoutMs: 15_000 });
      expect(routed).toBeDefined();
      expect(await acknowledged(listed)).toBe(false);
      // Switched anyway (as if acknowledged before the lanes failed): held
      // here. The update skips the switch delay, which normally lets the
      // routing read the switch before it happens, so wait for its read too.
      await shared!.admin.unsafe(
        `update ${SCHEMA}.orchestrator_workspace_engines set effective_at = now() - interval '1 millisecond' where workspace_id = $1::uuid`,
        [listed],
      );
      await waitFor(
        () => runtime!.startsHeld!(listed) && runtime!.primaryFor(listed) === "postgres",
        { timeoutMs: 15_000 },
      );
      const operationId = crypto.randomUUID();
      expect(
        await starts.startSessionTitleWorkflow!({
          accountId: crypto.randomUUID(),
          workspaceId: listed,
          operationId,
        }),
      ).toBe("started");
      // On the job engine, not Temporal.
      expect(
        await orchestratorRetainedRuns(db, SCHEMA)(`session-title:${operationId}`),
      ).not.toBeNull();
      const onTemporal = await temporal!.workflow
        .getHandle(`session-title:${operationId}`)
        .describe()
        .catch((error: unknown) => error);
      expect(onTemporal).toBeInstanceOf(WorkflowNotFoundError);
      // Once the lanes start, the next move is acknowledged.
      lanesUp = true;
      const next = crypto.randomUUID();
      await requestOrchestratorWorkspaceEngine(operator!.db, {
        workspaceId: next,
        engine: "postgres",
      });
      await waitFor(() => acknowledged(next), { timeoutMs: 15_000 });
    } finally {
      target.shutdown();
      await running;
      await runtime!.close();
      await clearList();
    }
  }, 60_000);

  test("a default worker and API that start while the cutover marker exists run the Postgres engine without writing the marker, and stop it after marker clear", async () => {
    const db = client!.db;
    await clearList();
    await shared!.admin.unsafe(
      `delete from ${SCHEMA}.orchestrator_cutover_marker;
       delete from ${orchestratorJobsSchema(SCHEMA)}.job;
       insert into ${SCHEMA}.orchestrator_cutover_marker (singleton) values (true)`,
    );
    const settings = testSettings({
      dbSchema: SCHEMA,
      orchestrator: "temporal",
      orchestratorDrain: "auto",
      temporalHost: temporalAddress,
      temporalTaskQueue: TASK_QUEUE,
    });
    const lines: string[] = [];
    const log = {
      info: (message: string) => void lines.push(`info ${message}`),
      warn: (message: string) => void lines.push(`warn ${message}`),
      error: (message: string) => void lines.push(`error ${message}`),
    };
    const runtime = await createOrchestratorWorkerRuntime({
      role: "control",
      settings,
      db,
      markerRecheckMs: 100,
      observability: log,
    });
    let starts = 0;
    let closes = 0;
    runtime!.onActivated?.(async () => {
      starts += 1;
      return { close: async () => void (closes += 1) };
    });
    // Both Temporal connections are up: a transitional process records that
    // the Temporal engine runs, which used to recreate the marker.
    runtime!.worker.temporalWorkerConnected?.();
    const target = runtime!.worker.runTarget({ activities: {} });
    const running = target.run();
    const noop = async () => undefined;
    const api = await createOrchestratorApiWorkflowClient({
      settings,
      db,
      temporal: async () =>
        ({
          client: {} as never,
          documentIndexer: {} as never,
          startScheduledTaskEventRun: noop,
          startOrgAgentPublishMove: noop,
          temporalSchedules: {
            synchronizer: { sync: noop, remove: noop },
            schedule: {} as never,
            withDeadline: (_deadline, work) => work(),
            upsert: noop,
            remove: noop,
          },
          close: noop,
        }) as ApiWorkflowClientBundle,
      handoverSweepIntervalMs: 0,
      recheckMs: 100,
      logger: log,
    });
    try {
      // Started at once from the startup read: the normal state of a
      // restart while the marker exists, logged at info, not as a warning
      // that the marker appeared.
      expect(runtime!.engines.postgres).toBe(true);
      for (const where of ["this process", "this API"])
        expect(lines).toContain(
          `info Postgres orchestrator cutover marker present: started the Postgres engine in ${where}`,
        );
      expect(lines.filter((line) => line.includes("cutover marker appeared"))).toEqual([]);
      await runtime!.check();
      expect(await clearOrchestratorCutoverMarker(operator!.db)).toEqual({ cleared: true });
      // Each stops at its next check, and nothing writes the marker again.
      await waitFor(() => !runtime!.engines.postgres, {
        timeoutMs: 15_000,
        describe: () => lines.join("\n"),
      });
      // Its job lanes started and stopped with it.
      expect([starts, closes]).toEqual([1, 1]);
      await waitFor(() => lines.some((line) => line.includes("stopping it in this API")), {
        timeoutMs: 15_000,
        describe: () => lines.join("\n"),
      });
      await Bun.sleep(1_000);
      expect(await markerRows()).toBe(0);
      expect(runtime!.engines.postgres).toBe(false);
      expect(lines.filter((line) => line.startsWith("error"))).toEqual([]);
    } finally {
      target.shutdown();
      await running;
      await api.close();
      await runtime!.close();
      await shared!.admin.unsafe(`delete from ${SCHEMA}.orchestrator_cutover_marker`);
    }
  }, 120_000);

  test("a default API routes jobs of a listed workspace to Postgres and everything else to Temporal, and stops routing once the list is empty", async () => {
    const db = client!.db;
    await clearList();
    await shared!.admin.unsafe(`delete from ${orchestratorJobsSchema(SCHEMA)}.job`);
    const calls: string[] = [];
    const warnings: string[] = [];
    const record =
      (name: string) =>
      async (..._args: unknown[]) =>
        void calls.push(name);
    const fake: ApiWorkflowClientBundle = {
      client: {
        scheduleTransientObjectDeletion: record("temporal:scheduleTransientObjectDeletion"),
      } as never,
      documentIndexer: { indexDocument: record("temporal:indexDocument") } as never,
      startScheduledTaskEventRun: record("temporal:startScheduledTaskEventRun"),
      startOrgAgentPublishMove: record("temporal:startOrgAgentPublishMove"),
      temporalSchedules: {
        synchronizer: { sync: record("temporal:sync"), remove: record("temporal:remove") },
        schedule: {} as never,
        withDeadline: (_deadline, work) => work(),
        upsert: record("temporal:upsert"),
        remove: record("temporal:remove"),
      },
      close: record("temporal:close"),
    };
    const composed = await createOrchestratorApiWorkflowClient({
      settings: testSettings({
        dbSchema: SCHEMA,
        orchestrator: "temporal",
        orchestratorDrain: "auto",
        temporalHost: temporalAddress,
        temporalTaskQueue: TASK_QUEUE,
      }),
      db,
      temporal: async () => fake,
      handoverSweepIntervalMs: 0,
      recheckMs: 100,
      logger: {
        warn: (message) => void warnings.push(message),
        info: (message) => void warnings.push(`info: ${message}`),
      },
    });
    const listed = crypto.randomUUID();
    const other = crypto.randomUUID();
    const deletion = (workspaceId: string, key: string) =>
      composed.client.scheduleTransientObjectDeletion!({
        workspaceId,
        objectKeys: [key],
        deleteAfter: new Date(Date.now() + 60_000),
      });
    const jobWorkspaces = async () =>
      (
        await shared!.admin.unsafe<{ workspace: string | null; type: string }[]>(
          `select data->'input'->>'workspaceId' as workspace, data->>'workflowType' as type
           from ${orchestratorJobsSchema(SCHEMA)}.job order by created_on`,
        )
      ).map((row) => [row.type, row.workspace]);
    const temporalIds: string[] = [];
    try {
      // Nothing listed: exactly the Temporal client.
      await deletion(listed, "a");
      expect(calls).toEqual(["temporal:scheduleTransientObjectDeletion"]);
      await requestOrchestratorWorkspaceEngine(operator!.db, {
        workspaceId: listed,
        engine: "postgres",
      });
      await waitFor(() => warnings.some((line) => line.startsWith("Workspaces are listed")), {
        timeoutMs: 15_000,
        describe: () => warnings.join("\n"),
      });
      // This API (the only live process) acknowledges it; the move switches
      // a fixed delay later on the database clock, in every process at once.
      let effectiveAtMs = Infinity;
      await waitFor(
        async () =>
          Number.isFinite(
            (effectiveAtMs =
              (await listOrchestratorWorkspaceEngines(db)).rows[0]?.effectiveAtMs ?? Infinity),
          ),
        { timeoutMs: 15_000 },
      );
      expect(effectiveAtMs - (await databaseClockMs(db))).toBeGreaterThan(5_000);
      await Bun.sleep(Math.max(0, effectiveAtMs - (await databaseClockMs(db))) + 300);
      await deletion(listed, "b");
      await deletion(other, "c");
      const operationId = crypto.randomUUID();
      await composed.startOrgAgentPublishMove({
        accountId: crypto.randomUUID(),
        agentId: crypto.randomUUID(),
        operationId,
      });
      // The listed workspace's job is a pg-boss job; the other workspace's
      // and the workspace-less publish move start on Temporal.
      expect(await jobWorkspaces()).toEqual([["transientObjectDeletionWorkflow", listed]]);
      const otherDeletion = `transient-object-deletion-${other}-${createHash("sha256")
        .update(JSON.stringify(["c"]))
        .digest("hex")}`;
      temporalIds.push(otherDeletion);
      expect(await workflowExists(otherDeletion)).toBe(true);
      const publishMove = `org-agent-publish-move-${operationId}`;
      temporalIds.push(publishMove);
      expect(await workflowExists(publishMove)).toBe(true);
      // The fake bundle saw only the first start: the routed starts use this
      // API's own Temporal connection.
      expect(calls).toEqual(["temporal:scheduleTransientObjectDeletion"]);

      await clearList();
      // Postgres still owns the listed workspace's queued job: it keeps
      // running through several checks until that job is gone.
      await Bun.sleep(500);
      expect(warnings.some((line) => line.includes("stopping it in this API"))).toBe(false);
      await shared!.admin.unsafe(`delete from ${orchestratorJobsSchema(SCHEMA)}.job`);
      await waitFor(() => warnings.some((line) => line.includes("stopping it in this API")), {
        timeoutMs: 15_000,
        describe: () => warnings.join("\n"),
      });
      await deletion(listed, "d");
      expect(calls).toEqual([
        "temporal:scheduleTransientObjectDeletion",
        "temporal:scheduleTransientObjectDeletion",
      ]);
      // The lent Temporal bundle stays open for this API.
      expect(calls).not.toContain("temporal:close");
    } finally {
      await composed.close();
      for (const id of temporalIds) await terminate(id);
    }
    expect(calls.filter((call) => call === "temporal:close")).toHaveLength(1);
  }, 90_000);

  test("schedules: the Temporal-primary sweep moves a listed workspace's schedule to Postgres and back, each nominal time once, and leaves other workspaces on Temporal", async () => {
    const db = client!.db;
    await clearList();
    const inScope = await workspace("Listed workspace");
    const outScope = await workspace("Unlisted workspace");
    const task = async (scope: typeof inScope) =>
      await createScheduledTask(db, {
        ...scope,
        name: "Per-workspace schedule",
        status: "active",
        schedule: { type: "interval", everySeconds: 2 },
        temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
        runMode: "new_session_per_run",
        overlapPolicy: "allow_concurrent",
        agentConfig: { prompt: "Per-workspace", resources: [], tools: [], metadata: {} },
        metadata: {},
        createdBy: { kind: "subject", subjectId: scope.subjectId },
      });
    const moved = await task(inScope);
    const stays = await task(outScope);
    await upsertSchedule(moved);
    await upsertSchedule(stays);
    const startMs = (await port!.describe(moved.temporalScheduleId))!.createdAtMs;
    const stayStartMs = (await port!.describe(stays.temporalScheduleId))!.createdAtMs;
    await Bun.sleep(3_000);
    let onPostgres = [inScope.workspaceId];
    const workspaces = { postgresWorkspaces: () => onPostgres };
    // No Postgres-primary API runs: precedence does not hold back the move back.
    const context = { db, jobs: jobs!, temporal: port!, postgresPrecedenceMs: 0 };
    const swept = await runScheduledTaskHandoverSweep({
      ...context,
      primary: "temporal",
      workspaces,
    });
    expect(swept.failed).toBe(0);
    expect(await owner(moved)).toBe("postgres");
    expect(await owner(stays)).toBe("temporal");
    // An edit through the routed synchronizer keeps each task with its engine.
    const sync = createOrchestratedScheduleSynchronizer({
      db,
      jobs: jobs!,
      primary: "temporal",
      primaryFor: (workspaceId) => (onPostgres.includes(workspaceId) ? "postgres" : "temporal"),
      temporal: port!,
    });
    await sync.sync(moved);
    await sync.sync(stays);
    expect(await owner(moved)).toBe("postgres");
    expect(await owner(stays)).toBe("temporal");
    const until = Date.now() + 4_000;
    while (Date.now() < until) {
      await tick(moved);
      await Bun.sleep(200);
    }
    // The workspace moves back: the same sweep returns its schedule.
    onPostgres = [];
    const back = await runScheduledTaskHandoverSweep({
      ...context,
      primary: "temporal",
      workspaces,
    });
    expect(back.failed).toBe(0);
    expect(await owner(moved)).toBe("temporal");
    await Bun.sleep(4_500);
    const endMs = (await port!.describe(moved.temporalScheduleId))!.lastActionScheduledMs!;
    const result = await ledger(moved, startMs, endMs);
    expect(result.doubles).toEqual([]);
    expect(result.misses).toEqual([]);
    expect(result.postgres).toBeGreaterThanOrEqual(1);
    expect(result.temporal).toBeGreaterThanOrEqual(2);
    const stayEndMs = (await port!.describe(stays.temporalScheduleId))!.lastActionScheduledMs!;
    const other = await ledger(stays, stayStartMs, stayEndMs);
    expect(other.postgres).toBe(0);
    expect(other.misses).toEqual([]);
    for (const subject of [moved, stays]) {
      await port!.remove(subject.temporalScheduleId);
      for (const time of scheduleMatchingTimes(subject.schedule, startMs - 1_000, Date.now())) {
        await terminate(scheduledActionWorkflowId(subject.temporalScheduleId, time));
      }
    }
  }, 120_000);

  test("a move back to Temporal hands a delayed job start to Temporal with its remaining delay and settles", async () => {
    const db = client!.db;
    await clearList();
    await shared!.admin.unsafe(`delete from ${orchestratorJobsSchema(SCHEMA)}.job`);
    const { workspaceId } = await workspace("Delayed job");
    const workflowId = `transient-object-deletion-${workspaceId}-${crypto.randomUUID()}`;
    const startAfter = new Date(Date.now() + 6 * 3_600_000);
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" });
    // A browser recording's deletion, queued while the workspace ran on Postgres.
    await jobs!.startWorkflow({
      workflowType: "transientObjectDeletionWorkflow",
      workflowId,
      input: { workspaceId, objectKeys: ["recording.webm"] },
      startAfter,
    });
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "temporal" });
    const routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: "temporal",
      refreshMs: 100,
    });
    const sweep = startOrchestratorMigrationSweep({
      db,
      primary: "temporal",
      temporal: temporal!,
      port: {} as never,
      taskQueue: TASK_QUEUE,
      everyMs: 3_600_000,
      workspaces: routing,
      delayedStarts: { workflows: ORCHESTRATOR_WORKFLOWS, taskQueue: () => TASK_QUEUE },
    });
    try {
      const report = await sweep.runOnce();
      expect(report.failures).toBeUndefined();
      expect(report.delayedStartsToTemporal).toBe(1);
      expect(report.workspacesSettled).toBe(1);
      const [job] = await shared!.admin.unsafe<{ state: string }[]>(
        `select state from ${orchestratorJobsSchema(SCHEMA)}.job where data->>'workflowId' = $1`,
        [workflowId],
      );
      expect(job?.state).toBe("cancelled");
      const described = await temporal!.workflow.getHandle(workflowId).describe();
      expect(described.status.name).toBe("RUNNING");
      expect(described.taskQueue).toBe(TASK_QUEUE);
      // It starts when the job would have: the remaining delay, not a new 6 hours.
      expect(Math.abs(described.executionTime!.getTime() - startAfter.getTime())).toBeLessThan(
        60_000,
      );
      const row = (await listOrchestratorWorkspaceEngines(db)).rows.find(
        (entry) => entry.workspaceId === workspaceId,
      );
      expect(row?.state).not.toBe("moving");
    } finally {
      await sweep.close();
      routing.close();
      await terminate(workflowId);
      await clearList();
    }
  }, 60_000);

  test("a failed Temporal start leaves its job parked and re-driven while other jobs and workspaces settle", async () => {
    const db = client!.db;
    await clearList();
    await shared!.admin.unsafe(`delete from ${orchestratorJobsSchema(SCHEMA)}.job`);
    const failing = await workspace("Delayed job, failing start");
    const other = await workspace("No delayed jobs");
    const startAfter = new Date(Date.now() + 6 * 3_600_000);
    const ids = [0, 1].map(
      (index) => `transient-object-deletion-${failing.workspaceId}-${index}-${crypto.randomUUID()}`,
    );
    for (const subject of [failing, other]) {
      await requestOrchestratorWorkspaceEngine(operator!.db, {
        workspaceId: subject.workspaceId,
        engine: "postgres",
      });
    }
    for (const workflowId of ids) {
      await jobs!.startWorkflow({
        workflowType: "transientObjectDeletionWorkflow",
        workflowId,
        input: { workspaceId: failing.workspaceId, objectKeys: ["recording.webm"] },
        startAfter,
      });
    }
    for (const subject of [failing, other]) {
      await requestOrchestratorWorkspaceEngine(operator!.db, {
        workspaceId: subject.workspaceId,
        engine: "temporal",
      });
    }
    const jobRow = async (workflowId: string) =>
      (
        await shared!.admin.unsafe<{ state: string; parked: boolean }[]>(
          `select state, start_after = 'infinity' as parked
            from ${orchestratorJobsSchema(SCHEMA)}.job where data->>'workflowId' = $1`,
          [workflowId],
        )
      )[0];
    const routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: "temporal",
      refreshMs: 100,
    });
    // The first start of ids[1] fails (as an unreachable Temporal would).
    let failNext = true;
    const started: number[] = [];
    const sweep = startOrchestratorMigrationSweep({
      db,
      primary: "temporal",
      temporal: temporal!,
      port: {} as never,
      taskQueue: TASK_QUEUE,
      everyMs: 3_600_000,
      workspaces: routing,
      delayedStarts: {
        workflows: ORCHESTRATOR_WORKFLOWS,
        taskQueue: () => {
          if (failNext && started.length === 1) {
            failNext = false;
            throw new Error("Temporal unreachable");
          }
          started.push(1);
          return TASK_QUEUE;
        },
      },
    });
    const settled = async (workspaceId: string) =>
      (await listOrchestratorWorkspaceEngines(db)).rows.find(
        (row) => row.workspaceId === workspaceId,
      )?.state !== "moving";
    try {
      const first = await sweep.runOnce();
      expect(first.delayedStartsToTemporal).toBe(1);
      expect(first.failures?.join("\n")).toContain("Temporal unreachable");
      // The other workspace still settled in the same pass.
      expect(await settled(other.workspaceId)).toBe(true);
      expect(await settled(failing.workspaceId)).toBe(false);
      const states = await Promise.all(ids.map(jobRow));
      const handed = states.findIndex((row) => row?.state === "cancelled");
      const parked = states[1 - handed]!;
      // Parked, not lost: still created (the move stays open) and never fetched.
      expect(parked).toEqual({ state: "created", parked: true });
      const second = await sweep.runOnce();
      expect(second.failures).toBeUndefined();
      expect(second.delayedStartsToTemporal).toBe(1);
      expect(await jobRow(ids[1 - handed]!)).toEqual({ state: "cancelled", parked: true });
      expect(await settled(failing.workspaceId)).toBe(true);
      for (const workflowId of ids) {
        const described = await temporal!.workflow.getHandle(workflowId).describe();
        expect(described.status.name).toBe("RUNNING");
        // Each keeps its remaining delay, the re-driven one too.
        expect(Math.abs(described.executionTime!.getTime() - startAfter.getTime())).toBeLessThan(
          60_000,
        );
      }
    } finally {
      await sweep.close();
      routing.close();
      for (const workflowId of ids) await terminate(workflowId);
      await clearList();
    }
  }, 60_000);
  test("a handed-over job keeps its starter's queue and reuse policy, survives an earlier closed run of its id, and a re-drive never starts it twice", async () => {
    const db = client!.db;
    await clearList();
    await shared!.admin.unsafe(`delete from ${orchestratorJobsSchema(SCHEMA)}.job`);
    const { workspaceId } = await workspace("Delayed job re-drive");
    const input = { workspaceId, objectKeys: ["recording.webm"] };
    const reused = `transient-object-deletion-${workspaceId}-reused-${crypto.randomUUID()}`;
    const lost = `transient-object-deletion-${workspaceId}-lost-${crypto.randomUUID()}`;
    // An earlier Temporal run of the same id, closed before the job is handed over.
    await temporal!.workflow.start("transientObjectDeletionWorkflow", {
      taskQueue: TASK_QUEUE,
      workflowId: reused,
      args: [input],
      startDelay: 3_600_000,
    });
    await terminate(reused);
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" });
    for (const workflowId of [reused, lost]) {
      // As the starters name them: the base queue, Temporal's default policy.
      await jobs!.startWorkflow({
        workflowType: "transientObjectDeletionWorkflow",
        workflowId,
        input,
        startAfter: new Date(Date.now() + 6 * 3_600_000),
        taskQueue: TASK_QUEUE,
      });
    }
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "temporal" });
    // The start of `lost` reaches Temporal but its reply is lost.
    let loseReply = true;
    const real = temporal!.workflow;
    const workflow = new Proxy(real, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property === "start") {
          return async (...args: Parameters<typeof real.start>) => {
            const result = await real.start(...args);
            if (args[1].workflowId === lost && loseReply) {
              loseReply = false;
              throw new Error("reply lost");
            }
            return result;
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const lossy = new Proxy(temporal!, {
      get(target, property) {
        if (property === "workflow") return workflow;
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: "temporal",
      refreshMs: 100,
    });
    const sweep = startOrchestratorMigrationSweep({
      db,
      primary: "temporal",
      temporal: lossy,
      port: {} as never,
      taskQueue: TASK_QUEUE,
      everyMs: 3_600_000,
      workspaces: routing,
      // Recorded queues win over the lane's.
      delayedStarts: { workflows: ORCHESTRATOR_WORKFLOWS, taskQueue: () => "not-this-queue" },
    });
    const jobId = async (workflowId: string) =>
      (
        await shared!.admin.unsafe<{ id: string }[]>(
          `select id::text as id from ${orchestratorJobsSchema(SCHEMA)}.job where data->>'workflowId' = $1`,
          [workflowId],
        )
      )[0]!.id;
    try {
      const first = await sweep.runOnce();
      expect(first.failures?.join("\n")).toContain("reply lost");
      expect(first.delayedStartsToTemporal).toBe(1);
      // Not dropped as "already started" by the closed run: a new run, with the job's memo.
      const handed = await temporal!.workflow.getHandle(reused).describe();
      expect(handed.status.name).toBe("RUNNING");
      expect(handed.taskQueue).toBe(TASK_QUEUE);
      expect(handed.memo?.opengeniOrchestratorJob).toBe(await jobId(reused));
      // The lost-reply run closes before the re-drive: starting again would run it twice.
      const before = await temporal!.workflow.getHandle(lost).describe();
      await terminate(lost);
      const second = await sweep.runOnce();
      expect(second.failures).toBeUndefined();
      expect(second.delayedStartsToTemporal).toBe(1);
      const after = await temporal!.workflow.getHandle(lost).describe();
      expect(after.runId).toBe(before.runId);
      expect(after.status.name).toBe("TERMINATED");
      const row = (await listOrchestratorWorkspaceEngines(db)).rows.find(
        (entry) => entry.workspaceId === workspaceId,
      );
      expect(row?.state).not.toBe("moving");
    } finally {
      await sweep.close();
      routing.close();
      for (const workflowId of [reused, lost]) await terminate(workflowId);
      await clearList();
    }
  }, 60_000);

  test("a move of a 1,000-session workspace to Postgres settles within a few sweep beats, and not while a long-parked Temporal run is open", async () => {
    const db = client!.db;
    await clearList();
    const grant = await workspace("Settle 1,000 sessions");
    const { workspaceId } = grant;
    const first = await createSession(db, {
      accountId: grant.accountId,
      workspaceId,
      initialMessage: "settle",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    // 999 more, older one second each; all idle for two days and known to the
    // fence, so every one is a candidate the move has to check on Temporal.
    // Copies of a stored row (its triggers already ran), then backdated.
    await shared!.admin.begin(async (tx) => {
      await tx.unsafe("set local session_replication_role = replica");
      await tx.unsafe(
        `insert into ${SCHEMA}.sessions
        select (jsonb_populate_record(s, jsonb_build_object('id', gen_random_uuid(),
          'temporal_workflow_id', null, 'created_at', s.created_at - make_interval(secs => g)))).*
        from ${SCHEMA}.sessions s, generate_series(1, 999) g where s.id = $1`,
        [first.id],
      );
      await tx.unsafe(
        `update ${SCHEMA}.sessions set status = 'idle', updated_at = now() - interval '2 days'
          where workspace_id = $1`,
        [workspaceId],
      );
    });
    await shared!.admin.unsafe(
      `insert into ${SCHEMA}.orchestrator_sessions
        (session_id, account_id, workspace_id, workflow_id, task_queue, backend)
        select id, account_id, workspace_id, 'session-' || id::text, $2, 'temporal'
        from ${SCHEMA}.sessions where workspace_id = $1`,
      [workspaceId, TASK_QUEUE],
    );
    const [oldest] = await shared!.admin.unsafe<{ id: string }[]>(
      `select id::text as id from ${SCHEMA}.sessions where workspace_id = $1
        order by created_at limit 1`,
      [workspaceId],
    );
    // The oldest session's loop is parked on Temporal (no worker runs it), so
    // only the last page of a pass finds it.
    const parkedWorkflowId = `session-${oldest!.id}`;
    await temporal!.workflow.start("sessionWorkflow", {
      taskQueue: TASK_QUEUE,
      workflowId: parkedWorkflowId,
      args: [],
    });
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" });
    // Every process acknowledged it, past the settle threshold.
    await shared!.admin.unsafe(
      `update ${SCHEMA}.orchestrator_workspace_engines
        set effective_at = now() - interval '11 seconds' where workspace_id = $1`,
      [workspaceId],
    );
    const routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: "temporal",
      refreshMs: 100,
    });
    await waitFor(async () => routing.postgresWorkspaces().includes(workspaceId), {
      timeoutMs: 5_000,
    });
    let describes = 0;
    const counted = Object.create(temporal!, {
      workflow: {
        value: {
          getHandle: (workflowId: string) => ({
            describe: async () => {
              describes += 1;
              return await temporal!.workflow.getHandle(workflowId).describe();
            },
          }),
        },
      },
    }) as Client;
    const signals: string[] = [];
    const sweep = startOrchestratorMigrationSweep({
      db,
      primary: "temporal",
      temporal: counted,
      port: {
        signal: async (target) => void signals.push(target.workflowId),
        signalWithStart: async () => undefined,
      },
      taskQueue: TASK_QUEUE,
      everyMs: 3_600_000,
      workspaces: routing,
    });
    const settled = async () =>
      (await listOrchestratorWorkspaceEngines(db)).rows.find(
        (row) => row.workspaceId === workspaceId,
      )?.state !== "moving";
    const beats: { describes: number; handovers: number; settled: boolean; ms: number }[] = [];
    try {
      while (beats.length < 60 && !(await settled())) {
        const before = describes;
        const startedAt = performance.now();
        const report = await sweep.runOnce();
        expect(report.failures).toBeUndefined();
        beats.push({
          describes: describes - before,
          handovers: report.handoversRequested,
          settled: await settled(),
          ms: Math.round(performance.now() - startedAt),
        });
        // The parked run ends once asked (as its peek would end it).
        if (report.handoversRequested > 0) await terminate(parkedWorkflowId);
      }
      console.log(`settle of 1,000 sessions: ${JSON.stringify(beats)}`);
      // The first beat checks the whole workspace (and the run it asked) and finds the parked run.
      expect(beats[0]).toMatchObject({ describes: 1_001, handovers: 1, settled: false });
      expect(signals).toEqual([parkedWorkflowId]);
      // Then it flips, and a pass that skips the runs it already saw closed settles.
      expect(beats.length).toBeLessThanOrEqual(3);
      expect(beats.at(-1)).toMatchObject({ settled: true });
      expect(beats.at(-1)!.describes).toBeLessThanOrEqual(1);
    } finally {
      await sweep.close();
      routing.close();
      await terminate(parkedWorkflowId);
      await clearList();
    }
  }, 120_000);

  test("a move of a 1,000-session workspace out of Postgres settles within a few sweep beats", async () => {
    const db = client!.db;
    await clearList();
    const { accountId, workspaceId } = await workspace("Move out 1,000 sessions");
    // 1,000 idle Postgres-owned session rows (the rollback reads only this table).
    await shared!.admin.unsafe(
      `insert into ${SCHEMA}.orchestrator_sessions
        (session_id, account_id, workspace_id, workflow_id, task_queue, backend)
        select id, $2, $1, 'session-' || id::text, $3, 'postgres'
        from (select gen_random_uuid() as id from generate_series(1, 1000)) g`,
      [workspaceId, accountId, TASK_QUEUE],
    );
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" });
    await shared!.admin.unsafe(
      `update ${SCHEMA}.orchestrator_workspace_engines
        set effective_at = now() - interval '1 minute' where workspace_id = $1`,
      [workspaceId],
    );
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "temporal" });
    // The move back switches a fixed delay after it is requested.
    await reachOrchestratorWorkspaceMoveSwitch(db, workspaceId);
    const routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: "temporal",
      refreshMs: 100,
    });
    const started: string[] = [];
    const sweep = startOrchestratorMigrationSweep({
      db,
      primary: "temporal",
      temporal: temporal!,
      port: {
        signal: async () => "delivered",
        signalWithStart: async (target) => void started.push(target.sessionId),
      },
      taskQueue: TASK_QUEUE,
      everyMs: 3_600_000,
      workspaces: routing,
    });
    const settled = async () =>
      (await listOrchestratorWorkspaceEngines(db)).rows.find(
        (row) => row.workspaceId === workspaceId,
      )?.state !== "moving";
    const beats: { flipped: number; settled: boolean; ms: number }[] = [];
    try {
      while (beats.length < 40 && !(await settled())) {
        const startedAt = performance.now();
        const report = await sweep.runOnce();
        expect(report.failures).toBeUndefined();
        beats.push({
          flipped: report.flipped,
          settled: await settled(),
          ms: Math.round(performance.now() - startedAt),
        });
      }
      console.log(`move out of 1,000 sessions: ${JSON.stringify(beats)}`);
      // Every session of the workspace flips and gets its Temporal run once,
      // within the first beat (other tests' leftovers may flip too).
      const ids = (
        await shared!.admin.unsafe<{ id: string; backend: string }[]>(
          `select session_id::text as id, backend from ${SCHEMA}.orchestrator_sessions
            where workspace_id = $1`,
          [workspaceId],
        )
      ).map((row) => {
        expect(row.backend).toBe("temporal");
        return row.id;
      });
      expect(ids).toHaveLength(1_000);
      const mine = started.filter((id) => ids.includes(id));
      expect(mine).toHaveLength(1_000);
      expect(new Set(mine).size).toBe(1_000);
      expect(beats[0]!.flipped).toBeGreaterThanOrEqual(1_000);
      expect(beats.length).toBeLessThanOrEqual(2);
      expect(beats.at(-1)).toMatchObject({ settled: true });
    } finally {
      await sweep.close();
      routing.close();
      await shared!.admin.unsafe(
        `delete from ${SCHEMA}.orchestrator_sessions where workspace_id = $1`,
        [workspaceId],
      );
      await clearList();
    }
  }, 120_000);
});
