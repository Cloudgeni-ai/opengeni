import { ORCHESTRATOR_WORKFLOWS, ORCHESTRATOR_TURN_ACTIVITY } from "@opengeni/core";
import { WorkflowNotFoundError } from "@temporalio/client";
import { sql } from "drizzle-orm";
import { createDb, type Database } from "@opengeni/db";
import {
  createOrchestratorNotificationSource,
  readOrchestratorSessionByWorkflowId,
  signalOrchestratorSession,
  type OrchestratorNotificationSource,
  type OrchestratorQuiescenceProof,
} from "@opengeni/orchestrator";
import type { OrchestratorSessionSignalKind } from "@opengeni/orchestrator/testing";
import {
  createOrchestratorPgBoss,
  createOrchestratorWorkflowFacade,
  openPostgresJobsRuntime,
  OrchestratorJobs,
} from "@opengeni/orchestrator/jobs";
import {
  orchestratorJobsSchema,
  type OrchestratorWorkflowOutcome,
} from "@opengeni/orchestrator/testing";
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import { PostgresSessionCoordinator } from "@opengeni/orchestrator";
import {
  fixedTurnAdmission,
  PostgresTurnRunner,
  type TurnAdmissionPort,
} from "@opengeni/orchestrator";
import { jobStepDefinition } from "../../../apps/worker/src/orchestrator/jobs/definitions";
import { runSessionLoop } from "../../../apps/worker/src/orchestrator/session-loop";
import { turnTaskQueue } from "../../../apps/worker/src/workflows/activities";
import type { DbosSessionEngine, DbosSignaller } from "@opengeni/orchestrator/dbos";

/**
 * Runs the session-workflow integration scenarios against the Postgres
 * orchestrator (OPENGENI_ORCHESTRATOR=postgres) with the same in-memory
 * activities the Temporal runs use: the coordinator and the turn runner run
 * in this process on a real PostgreSQL database, and a Temporal-shaped
 * client shim starts, signals and awaits session loops through the
 * orchestrator tables.
 */

export type OrchestratorTestBackend = "temporal" | "postgres";

export function orchestratorTestBackend(): OrchestratorTestBackend {
  return process.env.OPENGENI_ORCHESTRATOR?.trim() === "postgres" ? "postgres" : "temporal";
}

/**
 * Spike (docs/dbos-session-spike.md): with OPENGENI_SESSION_ENGINE=dbos the
 * Postgres backend runs session loops and turns on DBOS Transact instead of
 * the coordinator and turn runner. DBOS is a process-wide singleton: one
 * engine (control and turn roles) serves every test worker of the process,
 * and per-worker options (owner, roles, outage pools, leases) do not apply.
 */
export function sessionEngineBackend(): "ours" | "dbos" {
  return process.env.OPENGENI_SESSION_ENGINE?.trim() === "dbos" ? "dbos" : "ours";
}

let dbosTest:
  | {
      appUrl: string;
      adminUrl: string;
      engine?: DbosSessionEngine;
      launched?: Promise<DbosSessionEngine>;
      signaller?: Promise<DbosSignaller>;
    }
  | undefined;

async function dbosTestSignaller(): Promise<DbosSignaller> {
  if (!dbosTest) throw new Error("the DBOS session engine needs acquireOrchestratorTestDatabase");
  const state = dbosTest;
  state.signaller ??= (async () => {
    await dbosTestLaunched();
    const { createDbosSignaller } = await import("@opengeni/orchestrator/dbos");
    return await createDbosSignaller({ appUrl: state.appUrl });
  })();
  return await state.signaller;
}

async function dbosTestLaunched(): Promise<DbosSessionEngine> {
  const state = dbosTest!;
  state.launched ??= (async () => {
    const { DbosSessionEngine } = await import("@opengeni/orchestrator/dbos");
    const pool = createDb(state.appUrl, { max: 10 });
    const engine = new DbosSessionEngine({
      appUrl: state.appUrl,
      adminUrl: state.adminUrl,
      db: pool.db,
      executorId: `test-${process.pid}`,
      roles: ["control", "turn"],
      queuePollMs: 50,
      recvPollMs: 1_000,
      heartbeatEveryMs: 1_000,
      executorTimeoutMs: 6_000,
      orphanSweepMs: 1_000,
      warn: (message, fields) => {
        if (process.env.OPENGENI_TEST_VERBOSE === "1") console.warn(message, fields);
      },
    });
    state.engine = engine;
    const close = engine.shutdown.bind(engine);
    engine.shutdown = async (options) => {
      await close(options);
      await pool.close();
    };
    await engine.launch();
    return engine;
  })();
  return await state.launched;
}

async function closeDbosTest(): Promise<void> {
  const state = dbosTest;
  dbosTest = undefined;
  if (!state) return;
  const signaller = await state.signaller?.catch(() => undefined);
  await signaller?.close();
  await state.launched?.catch(() => undefined);
  await state.engine?.shutdown();
}

export type OrchestratorTestDatabase = {
  db: Database;
  /** The operator's connection (superuser): only it may start a workspace move. */
  operator: Database;
  appUrl: string;
  /** A separate pool (a separate process's connections). */
  pool: () => { db: Database; close: () => Promise<void> };
  notifications: () => OrchestratorNotificationSource;
  /**
   * Refreshes planner statistics. The app role does not own the tables, so its
   * ANALYZE is skipped with a warning and a plan-sensitive test would depend on
   * when autovacuum happens to run; this runs it as the superuser.
   */
  analyze: (...tables: string[]) => Promise<void>;
  close: () => Promise<void>;
};

export async function acquireOrchestratorTestDatabase(
  label: string,
): Promise<OrchestratorTestDatabase> {
  const shared = await acquireSharedTestDatabase(label);
  if (!shared) throw new Error("the Postgres orchestrator tests need a real PostgreSQL database");
  if (sessionEngineBackend() === "dbos") {
    dbosTest = { appUrl: shared.appUrl, adminUrl: shared.adminUrl };
  }
  const client = createDb(shared.appUrl, { max: 20 });
  const operator = createDb(shared.adminUrl, { max: 2 });
  const sources: OrchestratorNotificationSource[] = [];
  return {
    db: client.db,
    operator: operator.db,
    appUrl: shared.appUrl,
    pool: () => createDb(shared.appUrl, { max: 10 }),
    analyze: async (...tables) => {
      await shared.admin.unsafe(`analyze ${tables.join(", ")}`);
    },
    notifications: () => {
      const source = createOrchestratorNotificationSource(shared.appUrl, { reconnectDelayMs: 100 });
      sources.push(source);
      return source;
    },
    close: async () => {
      await closeDbosTest();
      await Promise.allSettled(sources.map((source) => source.close()));
      await client.close();
      await operator.close();
      await shared.release();
    },
  };
}

/** Runs that ended with a workflow-level failure, newest last (any test worker). */
const failedRuns: Array<{ workflowId: string; error: unknown }> = [];

/**
 * The orchestrator view of a database a suite already owns (its own migrated
 * test database): the suite's pool plus LISTEN connections opened on demand.
 */
export function orchestratorTestDatabaseAt(
  databaseUrl: string,
  db: Database,
): OrchestratorTestDatabase {
  const sources: OrchestratorNotificationSource[] = [];
  return {
    db,
    operator: db,
    appUrl: databaseUrl,
    pool: () => createDb(databaseUrl, { max: 10 }),
    analyze: async (...tables) => {
      await db.execute(sql.raw(`analyze ${tables.join(", ")}`));
    },
    notifications: () => {
      const source = createOrchestratorNotificationSource(databaseUrl, { reconnectDelayMs: 100 });
      sources.push(source);
      return source;
    },
    close: async () => {
      await Promise.allSettled(sources.map((source) => source.close()));
    },
  };
}

/**
 * A process's view of the database that a test can cut off and restore: while
 * `outage` is set every statement fails, as during a failover or network
 * partition, and nothing is closed (unlike closing a pool, which is a crash).
 */
export function outageDatabase(db: Database): { db: Database; outage: boolean } {
  const state = { outage: false, db: undefined as unknown as Database };
  state.db = new Proxy(db, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if ((property === "execute" || property === "transaction") && typeof value === "function") {
        return (...args: unknown[]) => {
          if (state.outage) return Promise.reject(new Error("simulated database outage"));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return typeof value === "function" ? (value as Function).bind(target) : value;
    },
  });
  return state;
}

export type PostgresTestWorkerOptions = {
  capacityWakeJitterMaxMs?: number;
  admission?: TurnAdmissionPort;
  /** Skip LISTEN (polls only), to prove a lost NOTIFY delays but never loses a wake. */
  withoutNotifications?: boolean;
  leaseMs?: number;
  /** Turn lease TTL (runner lease and the sweeper's healthy-for gate); defaults to leaseMs. */
  turnLeaseMs?: number;
  renewEveryMs?: number;
  renewRetryMs?: number;
  parkAfterMs?: number;
  /** Park a loop whose turn runs after this long (coordinator default: 2 s; 0 never). */
  parkTurnAfterMs?: number;
  retentionIdleMs?: number;
  statusEveryMs?: number;
  claimPollMs?: number;
  dispatchPollMs?: number;
  sweepEveryMs?: number;
  heartbeatTimeoutMs?: number;
  turnShutdownGraceMs?: number;
  turnShutdownForceMs?: number;
  owner?: string;
  maxConcurrentLoops?: number;
  /** Random delay bounds before acting on a hint (coordinator and runner defaults: 8 ms). */
  hintClaimJitterMs?: number;
  hintPickupJitterMs?: number;
  /** Another process's pool, so a test can cut it off like a crashed process. */
  db?: Database;
  /** Run only one half (a control-only or turn-only process). */
  roles?: Array<"control" | "turn">;
  observability?: ConstructorParameters<typeof PostgresSessionCoordinator>[0]["observability"];
};

export type PostgresTestWorker = {
  run: () => Promise<void>;
  shutdown: () => void;
  coordinator?: PostgresSessionCoordinator | undefined;
  runner?: PostgresTurnRunner | undefined;
};

/** The Postgres counterpart of the suites' `testWorker`: same defaults, same activities. */
export function postgresTestWorker(
  database: OrchestratorTestDatabase,
  taskQueue: string,
  activities: Record<string, (...args: any[]) => Promise<unknown>>,
  options: PostgresTestWorkerOptions = {},
): PostgresTestWorker {
  const defaults: Record<string, (...args: any[]) => Promise<unknown>> = {
    enqueueGoalRetryWake: async () => undefined,
    maybeContinueGoal: async () => ({ action: "none" }),
    getCodexCapacityWait: async () => null,
    reconcileCodexCapacityWait: async () => ({ action: "stale" }),
    reconcileSessionAttemptQuiescence: async () => ({ action: "stale" }),
    reserveScheduledTaskStartSlot: async () => ({ delayMs: 0 }),
    ...activities,
  };
  const { runAgentTurn, ...controlActivities } = defaults;
  const roles = options.roles ?? ["control", "turn"];
  if (sessionEngineBackend() === "dbos") {
    let release: () => void = () => undefined;
    const stopped = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running: Promise<void> | undefined;
    return {
      run: () => {
        running ??= (async () => {
          const engine = await dbosTestLaunched();
          await engine.register({
            taskQueue,
            workflow: runSessionLoop as never,
            activities: controlActivities as never,
            ...(runAgentTurn ? { turn: runAgentTurn as never } : {}),
            turnSlots: 8,
            capacityWakeJitterMaxMs: options.capacityWakeJitterMaxMs ?? 0,
            onRunFailed: ({ workflowId, error }) => failedRuns.push({ workflowId, error }),
          });
          await stopped;
        })();
        return running;
      },
      shutdown: () => release(),
    };
  }
  const notifications = options.withoutNotifications ? undefined : database.notifications();
  const coordinator = roles.includes("control")
    ? new PostgresSessionCoordinator({
        db: options.db ?? database.db,
        workflow: runSessionLoop,
        ...(options.maxConcurrentLoops ? { maxConcurrentLoops: options.maxConcurrentLoops } : {}),
        taskQueue,
        activities: controlActivities,
        ...(notifications ? { notifications } : {}),
        ...(options.observability ? { observability: options.observability } : {}),
        ...(options.owner ? { owner: `${options.owner}:control` } : {}),
        capacityWakeJitterMaxMs: options.capacityWakeJitterMaxMs ?? 0,
        leaseMs: options.leaseMs ?? 6_000,
        turnLeaseMs: options.turnLeaseMs ?? options.leaseMs ?? 6_000,
        renewEveryMs: options.renewEveryMs ?? 1_000,
        ...(options.renewRetryMs ? { renewRetryMs: options.renewRetryMs } : {}),
        claimPollMs: options.claimPollMs ?? 250,
        dispatchPollMs: options.dispatchPollMs ?? 250,
        parkAfterMs: options.parkAfterMs ?? 60_000,
        ...(options.parkTurnAfterMs !== undefined
          ? { parkTurnAfterMs: options.parkTurnAfterMs }
          : {}),
        ...(options.retentionIdleMs !== undefined
          ? { retentionIdleMs: options.retentionIdleMs }
          : {}),
        ...(options.statusEveryMs !== undefined ? { statusEveryMs: options.statusEveryMs } : {}),
        sweepEveryMs: options.sweepEveryMs ?? 500,
        ...(options.hintClaimJitterMs !== undefined
          ? { hintClaimJitterMs: options.hintClaimJitterMs }
          : {}),
        onRunFailed: ({ workflowId, error }) => failedRuns.push({ workflowId, error }),
      })
    : undefined;
  const runner =
    roles.includes("turn") && runAgentTurn
      ? new PostgresTurnRunner({
          turn: ORCHESTRATOR_TURN_ACTIVITY,
          db: options.db ?? database.db,
          taskQueue: turnTaskQueue(taskQueue),
          activities: { runAgentTurn },
          admission: options.admission ?? fixedTurnAdmission(8),
          ...(notifications ? { notifications } : {}),
          ...(options.observability ? { observability: options.observability } : {}),
          ...(options.owner ? { owner: `${options.owner}:turn` } : {}),
          leaseMs: options.turnLeaseMs ?? options.leaseMs ?? 6_000,
          renewEveryMs: options.renewEveryMs ?? 1_000,
          ...(options.renewRetryMs ? { renewRetryMs: options.renewRetryMs } : {}),
          pollMs: 250,
          heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? 120_000,
          shutdownGraceMs: options.turnShutdownGraceMs ?? 2_000,
          shutdownForceMs: options.turnShutdownForceMs ?? 2_000,
          ...(options.hintPickupJitterMs !== undefined
            ? { hintPickupJitterMs: options.hintPickupJitterMs }
            : {}),
        })
      : undefined;
  let release: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    release = resolve;
  });
  let running: Promise<void> | undefined;
  return {
    coordinator,
    runner,
    run: () => {
      running ??= (async () => {
        coordinator?.start();
        runner?.start();
        await stopped;
        await Promise.all([coordinator?.shutdown(), runner?.shutdown()]);
        await notifications?.close();
      })();
      return running;
    },
    shutdown: () => release(),
  };
}

type StartOptions = {
  taskQueue: string;
  workflowId: string;
  args?: unknown[];
  signal?: string;
  signalArgs?: unknown[];
  [key: string]: unknown;
};

function signalKind(name: string): OrchestratorSessionSignalKind {
  switch (name) {
    case "userMessage":
    case "queueChanged":
    case "approvalDecision":
    case "sessionControl":
    case "codexCapacityChanged":
    case "sessionAttemptQuiesced":
      return name;
    default:
      throw new Error(`the Postgres orchestrator has no session signal ${name}`);
  }
}

/**
 * Closed: no live lease and no durable timer (or the row was removed). A loop
 * parked until its next signal keeps `next_wake_at = 'infinity'`, so it is
 * still open, as its Temporal workflow would be.
 */
export async function postgresSessionClosed(db: Database, workflowId: string): Promise<boolean> {
  const row = await readOrchestratorSessionByWorkflowId(db, workflowId);
  return row === null || (row.leaseOwner === null && row.nextWakeAtMs === null);
}

/**
 * Wait for every handle's result, and on timeout fail with the orchestrator
 * rows of the sessions still open, so a hang names its stuck state.
 */
export async function orchestratorResultsWithin(
  db: Database,
  handles: Array<{ workflowId: string; result: () => Promise<unknown> }>,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const outcome = await Promise.race([
      Promise.all(handles.map((handle) => handle.result())),
      timedOut,
    ]);
    if (outcome !== "timeout") return;
  } finally {
    clearTimeout(timer);
  }
  const open: unknown[] = [];
  for (const handle of handles) {
    if (await postgresSessionClosed(db, handle.workflowId)) continue;
    const row = await readOrchestratorSessionByWorkflowId(db, handle.workflowId);
    const dispatches = row
      ? await db.execute(
          sql`select id, state, coordinator_epoch::float8 as epoch, worker_lease_owner, outcome_processed_at is not null as processed,
            cancel_requested_at is not null as cancel_requested from orchestrator_turn_dispatches
            where session_id = ${row.sessionId}::uuid order by queued_at`,
        )
      : [];
    open.push({ session: row, dispatches });
  }
  const activity = await db.execute(
    sql`select state, wait_event_type, wait_event, left(query, 120) as query from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid() and state <> 'idle'`,
  );
  throw new Error(
    `${open.length} of ${handles.length} sessions still open after ${timeoutMs} ms: ${JSON.stringify({ open, activity }, null, 2)}`,
  );
}

/**
 * The slice of `@temporalio/client`'s `Client` the session scenarios use,
 * backed by the orchestrator tables. `result()` resolves when the session's
 * loop closed (Temporal: the workflow completed); a loop failure rejects it.
 */
export function postgresSessionClient(db: Database, options: { resultPollMs?: number } = {}) {
  const identities = new Map<
    string,
    { accountId: string; workspaceId: string; sessionId: string; taskQueue: string }
  >();
  const send = async (
    workflowId: string,
    name: string,
    args: unknown[],
    start: boolean,
  ): Promise<boolean> => {
    const identity = identities.get(workflowId);
    if (!identity) throw new WorkflowNotFoundError("workflow not found", workflowId, undefined);
    const kind = signalKind(name);
    const signalInput = {
      ...identity,
      workflowId,
      kind,
      ...(kind === "sessionAttemptQuiesced"
        ? { proof: args[0] as OrchestratorQuiescenceProof }
        : {}),
      start,
    };
    if (sessionEngineBackend() === "dbos") {
      return (await (await dbosTestSignaller()).signal(db, signalInput)).delivered;
    }
    const delivered = await signalOrchestratorSession(db, signalInput);
    return delivered.delivered;
  };
  // Temporal's run id of a started handle: the live run, or the run the
  // signal makes due (the next claim bumps the epoch).
  const runIdAfter = async (workflowId: string): Promise<string> => {
    const row = await readOrchestratorSessionByWorkflowId(db, workflowId);
    if (!row) return "pg:none";
    return `pg-epoch:${row.leaseLive ? row.epoch : row.epoch + 1}`;
  };
  const failuresOf = (workflowId: string) =>
    failedRuns.filter((run) => run.workflowId === workflowId);
  const handle = (
    workflowId: string,
    firstExecutionRunId?: string,
    failuresBefore = failuresOf(workflowId).length,
  ) => {
    return {
      workflowId,
      firstExecutionRunId,
      signal: async (name: string, ...args: unknown[]) => {
        if (!(await send(workflowId, name, args, false))) {
          throw new WorkflowNotFoundError("workflow not found", workflowId, undefined);
        }
      },
      result: async () => {
        for (;;) {
          const failures = failuresOf(workflowId);
          if (failures.length > failuresBefore) {
            throw new Error("Workflow execution failed", { cause: failures.at(-1)?.error });
          }
          if (await postgresSessionClosed(db, workflowId)) return undefined;
          await new Promise((resolve) => setTimeout(resolve, options.resultPollMs ?? 100));
        }
      },
    };
  };
  const register = (start: StartOptions) => {
    const input = (start.args?.[0] ?? {}) as {
      accountId?: string;
      workspaceId?: string;
      sessionId?: string;
    };
    if (!input.accountId || !input.workspaceId || !input.sessionId) {
      throw new Error("sessionWorkflow input needs accountId, workspaceId and sessionId");
    }
    identities.set(start.workflowId, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      taskQueue: start.taskQueue,
    });
  };
  return {
    workflow: {
      start: async (type: string, start: StartOptions) => {
        if (type !== "sessionWorkflow") throw new Error(`${type} is not a session workflow`);
        register(start);
        const before = failuresOf(start.workflowId).length;
        await send(start.workflowId, "queueChanged", [], true);
        return handle(start.workflowId, await runIdAfter(start.workflowId), before);
      },
      signalWithStart: async (type: string, start: StartOptions) => {
        if (type !== "sessionWorkflow") throw new Error(`${type} is not a session workflow`);
        register(start);
        const before = failuresOf(start.workflowId).length;
        await send(start.workflowId, start.signal ?? "queueChanged", start.signalArgs ?? [], true);
        return handle(start.workflowId, await runIdAfter(start.workflowId), before);
      },
      getHandle: (workflowId: string, runId?: string) => {
        if (runId !== undefined)
          throw new Error("the Postgres orchestrator keeps no per-run handles");
        return handle(workflowId);
      },
    },
  };
}

const jobTestLog = {
  info: () => undefined,
  warn: (message: string, attributes?: Record<string, unknown>) => {
    if (process.env.OPENGENI_TEST_VERBOSE === "1") console.warn(message, attributes);
  },
};

/**
 * The Postgres counterpart of a Temporal worker for the non-session workflows
 * (docs/postgres-orchestrator.md §2.3): a control process's pg-boss job lanes
 * on the test database, taking jobs with `activities` once `run()` is called.
 */
export async function postgresJobWorker(
  database: OrchestratorTestDatabase,
  activities: Record<string, (...args: any[]) => Promise<unknown>>,
): Promise<PostgresTestWorker> {
  const runtime = await openPostgresJobsRuntime({
    workflows: ORCHESTRATOR_WORKFLOWS,
    settings: { dbSchema: "" },
    db: database.db,
    role: "control",
    definitions: jobStepDefinition,
    log: jobTestLog,
    idlePollMs: 100,
    shutdownGraceMs: 2_000,
  });
  let release: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    release = resolve;
  });
  let running: Promise<void> | undefined;
  return {
    run: () => {
      running ??= (async () => {
        runtime.runLanes(activities);
        await stopped;
        await runtime.close();
      })();
      return running;
    },
    shutdown: () => release(),
  };
}

const unfinishedJobStates = new Set(["created", "retry", "active"]);

type JobHandle = {
  workflowId: string;
  firstExecutionRunId?: string | undefined;
  describe: () => Promise<{ workflowId: string; status: { name: string } }>;
  signal: (name: string, ...args: unknown[]) => Promise<void>;
  result: () => Promise<unknown>;
};

export type PostgresJobClient = {
  workflow: {
    start: (type: string, start: StartOptions) => Promise<JobHandle>;
    getHandle: (workflowId: string, runId?: string) => JobHandle;
  };
  /** Whether this client started `workflowId` (a job workflow, not a session). */
  started: (workflowId: string) => boolean;
  /** How many runs of `workflowId` were queued (a run is one or more step jobs). */
  runs: (workflowId: string) => Promise<number>;
  close: () => Promise<void>;
};

/**
 * The slice of `@temporalio/client`'s `Client` the job workflow scenarios
 * use, backed by pg-boss (an API process's send-only pg-boss). `result()`
 * resolves when every run of the workflow id has finished, with the last
 * finished run's result (Temporal: the handle follows the run chain to its
 * end); a failed run rejects it as Temporal's WorkflowFailedError does.
 * `signal()` is the wake dispatcher's request (OrchestratorJobs.signalWithStart).
 */
export async function openPostgresJobClient(
  database: OrchestratorTestDatabase,
  options: { resultPollMs?: number } = {},
): Promise<PostgresJobClient> {
  const boss = createOrchestratorPgBoss({ db: database.db, dbSchema: "", role: "api" });
  await boss.start();
  const jobs = new OrchestratorJobs(boss, database.db, {
    dbSchema: "",
    workflows: ORCHESTRATOR_WORKFLOWS,
  });
  const facade = createOrchestratorWorkflowFacade(jobs);
  const schema = orchestratorJobsSchema("");
  const workflowTypes = new Map<string, string>();
  const jobsOf = async (workflowId: string) => {
    const result = await database.db.execute(sql`
      select state::text as state, output
      from ${sql.identifier(schema)}.job_common
      where data->>'workflowId' = ${workflowId}
      order by coalesce(completed_on, created_on), created_on
    `);
    return (
      Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])
    ) as Array<{
      state: string;
      output: OrchestratorWorkflowOutcome | null;
    }>;
  };
  const handle = (workflowId: string, firstExecutionRunId?: string): JobHandle => ({
    workflowId,
    firstExecutionRunId,
    describe: async () => await facade.getHandle(workflowId).describe(),
    signal: async () => {
      const workflowType = workflowTypes.get(workflowId);
      if (!workflowType)
        throw new WorkflowNotFoundError("workflow not found", workflowId, undefined);
      await jobs.signalWithStart({ workflowType, workflowId, input: null });
    },
    result: async () => {
      for (;;) {
        const rows = await jobsOf(workflowId);
        if (rows.length > 0 && rows.every((row) => !unfinishedJobStates.has(row.state))) {
          const last = rows.at(-1)!;
          if (last.state === "completed" && last.output?.workflowStatus === "completed") {
            return last.output.result;
          }
          throw new Error("Workflow execution failed", {
            cause: new Error(last.output?.error ?? `job ${last.state}`),
          });
        }
        await new Promise((resolve) => setTimeout(resolve, options.resultPollMs ?? 100));
      }
    },
  });
  return {
    workflow: {
      start: async (type, start) => {
        workflowTypes.set(start.workflowId, type);
        const started = await facade.start(type, {
          workflowId: start.workflowId,
          args: start.args ?? [],
          ...(typeof start.workflowIdReusePolicy === "string"
            ? { workflowIdReusePolicy: start.workflowIdReusePolicy }
            : {}),
        });
        return handle(started.workflowId, started.firstExecutionRunId);
      },
      getHandle: (workflowId, runId) => {
        if (runId !== undefined)
          throw new Error("the Postgres orchestrator keeps no per-run handles");
        return handle(workflowId);
      },
    },
    started: (workflowId) => workflowTypes.has(workflowId),
    runs: async (workflowId) => {
      const result = await database.db.execute(sql`
        select count(distinct data->>'runId')::int as runs
        from ${sql.identifier(schema)}.job_common
        where data->>'workflowId' = ${workflowId}
      `);
      const rows = (
        Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])
      ) as Array<{ runs: number }>;
      return rows[0]?.runs ?? 0;
    },
    close: async () => {
      await boss.stop({ graceful: false, close: false } as never).catch(() => undefined);
    },
  };
}

/**
 * One Temporal-shaped client over both halves of the Postgres orchestrator:
 * session workflows go to the coordinator's tables, every other workflow type
 * to the job engine.
 */
export function postgresWorkflowClient(db: Database, jobs: PostgresJobClient) {
  const sessions = postgresSessionClient(db);
  return {
    workflow: {
      start: async (type: string, start: StartOptions) =>
        type === "sessionWorkflow"
          ? await sessions.workflow.start(type, start)
          : await jobs.workflow.start(type, start),
      signalWithStart: sessions.workflow.signalWithStart,
      getHandle: (workflowId: string, runId?: string) =>
        jobs.started(workflowId)
          ? jobs.workflow.getHandle(workflowId, runId)
          : sessions.workflow.getHandle(workflowId, runId),
    },
  };
}
