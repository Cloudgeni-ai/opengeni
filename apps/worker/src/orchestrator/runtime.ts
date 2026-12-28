import {
  ORCHESTRATOR_TURN_ACTIVITY,
  ORCHESTRATOR_WAKE_DISPATCHER,
  ORCHESTRATOR_WORKFLOWS,
} from "@opengeni/core";
import { TURN_ACTIVITY_HEARTBEAT_TIMEOUT_MS } from "@opengeni/core/workflow-activity-options";
import { Client as TemporalClient, Connection, type WorkflowClient } from "@temporalio/client";
import type { NativeConnection } from "@temporalio/worker";
import type { Observability } from "@opengeni/observability";
import {
  resolveOrchestratorEngines,
  temporalConnectionOptions,
  type OrchestratorEngines,
  type Settings,
} from "@opengeni/config";
import {
  bindOrchestratorHintCounters,
  createOrchestratorNotificationSource,
  createOrchestratorSessionSignals,
  createOrchestratorWorkspaceRouting,
  createTemporalSessionSignalPort,
  deregisterOrchestratorProcess,
  describeOrchestratorError,
  fenceTemporalSessionActivities,
  fixedTurnAdmission,
  lazilyFencedTemporalSessionActivities,
  ORCHESTRATOR_ACTIVATION_RECHECK_MS,
  ORCHESTRATOR_DEFAULTS,
  orchestratorEngineActivation,
  orchestratorOwnedWorkText,
  orchestratorPostgresOwnedTotal,
  orchestratorPostgresOwnedWork,
  orchestratorProcess,
  orchestratorTemporalDrainCounts,
  orchestratorTemporalHistory,
  orchestratorTemporalScheduleDrainCount,
  PostgresSessionCoordinator,
  PostgresTurnRunner,
  recordOrchestratorCutoverMarker,
  recordOrchestratorTemporalEngineSeen,
  orchestratorProcessLeads,
  repeatOrchestratorCheck,
  reportOrchestratorOverdueWork,
  startOrchestratorActivation,
  startOrchestratorMigrationSweep,
  startOrchestratorStuckWorkChecker,
  temporalDrainConnectError,
  type OrchestratorBackend,
  type OrchestratorNotificationSource,
  type OrchestratorObservability,
  type OrchestratorPostgresOwnedWork,
  type OrchestratorProcess,
  type TurnAdmissionPort,
} from "@opengeni/orchestrator";
import {
  countUnansweredQueries,
  databaseListenConnectionFor,
  dedicatedDatabasePoolFor,
  type Database,
} from "@opengeni/db";
import type {
  InspectSessionAttemptActivity,
  SignalCodexCapacityWorkflow,
  SignalSessionAttemptQuiesced,
  StartBackgroundCommandCredentialRenewal,
  StartRecordingWorkflow,
  StartDocumentIndexRound,
  StartRigProviderImageRefresh,
  StartSandboxReaperWorkflow,
  StartSessionTitleWorkflow,
  StartVideoGenerationWorkflow,
  WakeSessionWorkflowSignal,
} from "../activities/types";
import { createTurnWorkerConcurrencyPlan } from "../concurrency";
import type {
  TurnTaskQueueIdentity,
  TurnTaskQueueReadOptions,
  TurnTaskQueueStats,
} from "../observability-metrics/turn-queue";
import { createPostgresTurnTaskQueueStatsReader } from "../turn-task-queue-reader";
import { combineWorkerRunTargets, type WorkerRunTarget } from "../worker-service-lifecycle";
import { resolveWorkerShutdownTiming, type WorkerShutdownTiming } from "../worker-shutdown";
import { turnTaskQueue } from "../workflows/activities";
import { browserDeadlineCheckpointTaskQueue } from "../browser-deadline-checkpoint-contract";
import { sandboxLifecycleTaskQueue } from "../sandbox-reaper-contract";
import { runSessionLoop } from "./session-loop";

/** Cadence of the transitional processes' liveness record and drain gauge. */
const TEMPORAL_ENGINE_SEEN_EVERY_MS = 30_000;
/**
 * Connections of the engine's own pool by role (claims, lease renewals,
 * releases, dispatch insert, pickup and completion, sweeps, hint flushes), so
 * they never queue behind activities on the shared pool. pg-boss keeps the
 * shared pool. The coordinator's loops need about 10 in the bench (500
 * sessions): with 5 its wake_to_loop p50 grows from 9 ms to 0.9 s, with 3 to
 * 1.8 s. The turn runner's dispatch_to_start is unchanged with 3. Each
 * connection counts against max_connections, so the turn role defaults to 3.
 */
export function orchestratorEnginePoolMax(
  settings: Pick<Settings, "orchestratorControlPoolMax" | "orchestratorTurnPoolMax">,
  role: OrchestratorWorkerRole,
): number {
  return role === "control"
    ? settings.orchestratorControlPoolMax
    : settings.orchestratorTurnPoolMax;
}
const ORCHESTRATOR_TEMPORAL_OWNED_WORK_METRIC = "opengeni_orchestrator_temporal_owned_work";
/** The drain gauge stops counting Temporal Schedules here (it only needs to reach 0). */
const TEMPORAL_SCHEDULE_COUNT_CAP = 10_000;
const ORCHESTRATOR_TEMPORAL_OWNED_SESSIONS_METRIC = "opengeni_orchestrator_temporal_owned_sessions";
/**
 * The Postgres-owned drain check, by kind (sessions, dispatches, schedules,
 * jobs): before rolling the image back below the release that added the
 * Postgres engine, set OPENGENI_ORCHESTRATOR=temporal and wait for every kind
 * to read 0.
 */
export const ORCHESTRATOR_POSTGRES_OWNED_WORK_METRIC = "opengeni_orchestrator_postgres_owned_work";

/** createWorkerWorkflowSignaler's result (apps/worker/src/index.ts). */
export type WorkerWorkflowSignaler = {
  wakeSessionWorkflow: WakeSessionWorkflowSignal;
  signalSessionAttemptQuiesced: SignalSessionAttemptQuiesced;
  inspectSessionAttemptActivity: InspectSessionAttemptActivity;
  signalCodexCapacityWorkflow: SignalCodexCapacityWorkflow;
  getTurnTaskQueueStats: (
    options?: TurnTaskQueueReadOptions,
    identity?: TurnTaskQueueIdentity,
  ) => Promise<TurnTaskQueueStats>;
  startSandboxReaperWorkflow: StartSandboxReaperWorkflow;
  startVideoGenerationWorkflow: StartVideoGenerationWorkflow;
  startSessionTitleWorkflow: StartSessionTitleWorkflow;
  startRecordingWorkflow: StartRecordingWorkflow;
  startRigProviderImageRefresh: StartRigProviderImageRefresh;
  startDocumentIndexRound: StartDocumentIndexRound;
  /**
   * Temporal's start, absent without Temporal. A Postgres primary starts
   * renewals as jobs, and with a Temporal primary the worker routes them by
   * the renewal's `target.workspaceId`, so a workspace listed on Postgres
   * renews there.
   */
  startBackgroundCommandCredentialRenewal?: StartBackgroundCommandCredentialRenewal;
  /** Temporal's `client.workflow`, for starts routed by workspace (absent without Temporal). */
  temporalWorkflow?: WorkflowClient;
  check: () => Promise<void>;
  close: () => Promise<void>;
};

export type OrchestratorWorkerRole = "control" | "turn";

/** What createOpenGeniWorker needs from the Postgres engine. */
export type OrchestratorWorkerHook = {
  readonly engines: OrchestratorEngines;
  /**
   * The Postgres engine is not running yet (Temporal only): it starts in
   * place if the cutover marker appears. Run targets then follow the
   * Temporal pollers' lifetime exactly.
   */
  readonly dormant?: boolean;
  /** Temporal activities with the cutover peek fence (both engines only). */
  fenceTemporalActivities<T extends object>(activities: T): T;
  /** The Postgres engine's run target for this role, sharing turn admission. */
  runTarget(input: {
    activities: object;
    admission?: TurnAdmissionPort | null;
  }): WorkerRunTarget & {
    requestDrain(): void;
  };
  /** Turn queue identity reported when no Temporal worker runs. */
  readonly turnQueueIdentity: TurnTaskQueueIdentity;
  /** Placeholder for the bundle's Temporal connection when Temporal does not run. */
  readonly inertConnection: NativeConnection;
  /**
   * createOpenGeniWorker calls this once its Temporal worker connection is
   * up: only then does a process running both engines record that the
   * Temporal engine runs (the marker's temporal_engine_seen_at).
   */
  temporalWorkerConnected?(): void;
};

export type OrchestratorWorkerRuntime = {
  readonly engines: OrchestratorEngines;
  readonly worker: OrchestratorWorkerHook;
  /** The process's LISTEN connection while the engine runs (none through a transaction pooler). */
  readonly notifications?: OrchestratorNotificationSource | undefined;
  /**
   * The worker's workflow signaler: session signals routed by ownership and,
   * when Temporal runs, everything else from `temporal()`. Without Temporal
   * the non-session starters fail; the worker overrides them with the job
   * engine's starters (orchestrator/jobs/worker-jobs.ts).
   */
  createSignaler(temporal: () => Promise<WorkerWorkflowSignaler>): Promise<WorkerWorkflowSignaler>;
  /** Readiness: the coordinator or turn runner is running and healthy. */
  check(): Promise<void>;
  /**
   * The engine new work of a workspace starts on: the deployment's primary,
   * or Postgres for a workspace listed to run there (docs/postgres-orchestrator.md
   * §3.1). Work tied to no workspace goes to the primary.
   */
  primaryFor(workspaceId: string | null | undefined): OrchestratorBackend;
  /** Whether the workspace is listed in the routing's last view (any engine or state). */
  listed(workspaceId: string): boolean;
  /**
   * Dormant runtimes only: run `start` once the Postgres engine starts in
   * place (the cutover marker appeared), for the parts the worker opens
   * itself (its pg-boss job starter, lanes, crons and the schedule tick).
   * Starts run in the order given; a failed one is retried on the next
   * marker check, before any later one. What they return is closed, last
   * first, when the engine stops and with the runtime. Runs at once if the
   * engine already started.
   */
  onActivated?(start: () => Promise<{ close: () => Promise<void> }>): void;
  /**
   * Dormant runtimes: whether a start of the workspace's work must wait
   * while the worker's in-place job starts are not open (the engine is not
   * running, or still opening): the workspace is held in the dormant check's
   * view (on Postgres, acknowledged to switch there, or moving back).
   */
  startsHeld?(workspaceId: string): boolean;
  /**
   * A runtime started in place: the dormant runtime now routes every start
   * through it, so its routing may acknowledge moves (awaitPublish).
   */
  published?(): void;
  close(): Promise<void>;
};

function inertTemporalConnection(): NativeConnection {
  const message =
    "This Opengeni worker runs without Temporal (OPENGENI_ORCHESTRATOR=postgres); it has no Temporal connection";
  return new Proxy(
    { close: async () => undefined },
    {
      get(target, property) {
        if (property === "close") return target.close;
        if (property === "then" || typeof property === "symbol") return undefined;
        throw new Error(message);
      },
    },
  ) as unknown as NativeConnection;
}

const unavailableWithoutTemporal = (name: string) => async (): Promise<never> => {
  throw new Error(
    `${name} needs Temporal or the Postgres job engine; neither runs in this worker (OPENGENI_ORCHESTRATOR=postgres without a Temporal host)`,
  );
};

type OrchestratorWorkerRuntimeInput = {
  role: OrchestratorWorkerRole;
  settings: Settings;
  db: Database;
  observability?: OrchestratorObservability;
  shutdownTiming?: WorkerShutdownTiming;
  /** Marker re-read / owned-work check cadence (tests); defaults to 30 s. */
  markerRecheckMs?: number;
  /** Owned-work and overdue gauge cadence of a control worker (tests); defaults to 30 s. */
  ownedWorkEveryMs?: number;
  /** This process in orchestrator_processes (set by createOrchestratorWorkerRuntime). */
  process?: OrchestratorProcess;
};

/**
 * The worker process's single entry point into the Postgres orchestrator.
 *
 * - The settings run the Postgres engine (OPENGENI_ORCHESTRATOR=postgres, or
 *   DRAIN=true): the full runtime.
 * - Temporal primary with DRAIN=auto: a dormant runtime. While there is no
 *   marker and no listed workspace, everything runs exactly as
 *   Temporal-only; the only extra work is one read every 30 s. When the
 *   marker exists (another process ran the Postgres engine on this database)
 *   or a workspace is listed, at startup or later, the Postgres engine starts
 *   in place: the peek fence, ownership routing of session signals, and the
 *   coordinator or turn runner. It stops again once neither holds and
 *   Postgres owns nothing.
 * - Temporal primary with DRAIN=false: Temporal only, plus the same check
 *   every 30 s, which never starts the engine: a listed workspace's new work
 *   is refused and its sessions' Temporal peeks are fenced, as while a
 *   dormant engine fails to start, and an error is logged while Postgres
 *   owns open work (failing readiness: that work would stall), the marker
 *   exists or a workspace is listed.
 */
export async function createOrchestratorWorkerRuntime(
  input: OrchestratorWorkerRuntimeInput,
): Promise<OrchestratorWorkerRuntime | undefined> {
  // Registered while it runs, so moves to Postgres wait for it (§3.1).
  const process = orchestratorProcess(input.settings, input.role);
  const runtime = await openOrchestratorWorkerRuntime({ ...input, process });
  const close = runtime.close.bind(runtime);
  runtime.close = async () => {
    await close();
    await deregisterOrchestratorProcess(input.db, process).catch(() => undefined);
  };
  return runtime;
}

async function openOrchestratorWorkerRuntime(
  input: OrchestratorWorkerRuntimeInput & { process: OrchestratorProcess },
): Promise<OrchestratorWorkerRuntime> {
  const engines = resolveOrchestratorEngines(input.settings);
  if (engines.postgres) return await createActiveOrchestratorWorkerRuntime(input, engines);
  if (!engines.postgresDrainNeedsMarker) {
    return await createDormantOrchestratorWorkerRuntime(input, engines, "drain_disabled");
  }
  // One statement, as the marker read was: registers, and reads the marker
  // and the listed workspaces. Either starts the engine at once, through the
  // one in-place activation path of a running process: it never writes the
  // marker and stops once the marker is cleared, no workspace is listed and
  // Postgres owns nothing (§3 Rollback).
  const activation = await orchestratorEngineActivation(input.db, {
    process: input.process,
    warn: (message) => input.observability?.warn?.(message, { surface: "postgres_orchestrator" }),
  });
  return await createDormantOrchestratorWorkerRuntime(input, engines, "marker", activation);
}

async function createActiveOrchestratorWorkerRuntime(
  input: OrchestratorWorkerRuntimeInput & {
    /** The Temporal worker connection is already up (an engine started in place). */
    temporalWorkerConnected?: boolean;
    /**
     * Started in place by the dormant check (the marker or listed
     * workspaces): the process never writes the cutover marker, so a cleared
     * marker stays cleared (§3).
     */
    inPlace?: boolean;
    /** Started only because workspaces are listed to run on Postgres (§3.1). */
    workspacesOnly?: boolean;
  },
  engines: OrchestratorEngines,
): Promise<OrchestratorWorkerRuntime> {
  const { role, settings, db, observability } = input;
  const transitional = engines.temporal;
  const workspacesOnly = input.workspacesOnly === true;
  if (role === "control" && !input.inPlace) {
    const marker = await recordOrchestratorCutoverMarker(db);
    if (engines.primary === "postgres" && (!marker.existed || !marker.temporalEngineSeen)) {
      await reportMissingDrainPhase({ settings, db, marker, observability });
    }
  }
  const background: Array<() => void> = [];
  const unbindHintCounters = observability
    ? bindOrchestratorHintCounters(observability)
    : () => undefined;
  // Transitional processes record that the Temporal engine still runs, so
  // Postgres-only processes know when no Temporal turn can be running. Only
  // once both this process's Temporal client and its Temporal worker are
  // connected: a process that never reached Temporal ran no Temporal turn.
  let temporalClientConnected = false;
  let temporalWorkerConnected = input.temporalWorkerConnected === true;
  let seenTimer: ReturnType<typeof setInterval> | undefined;
  let runtimeClosed = false;
  const startRecordingTemporalEngine = () => {
    if (!transitional || seenTimer || runtimeClosed) return;
    if (!temporalClientConnected || !temporalWorkerConnected) return;
    const seen = () =>
      void recordOrchestratorTemporalEngineSeen(db, { createMarker: !input.inPlace }).catch(
        (error: unknown) => {
          observability?.warn?.(
            `Postgres orchestrator could not record that the Temporal engine runs: ${describeOrchestratorError(error)}`,
            { surface: "postgres_orchestrator" },
          );
        },
      );
    seen();
    seenTimer = setInterval(seen, TEMPORAL_ENGINE_SEEN_EVERY_MS);
    seenTimer.unref?.();
  };
  const baseQueue = settings.temporalTaskQueue;
  const turnQueue = turnTaskQueue(baseQueue);
  // Opens its connections only when the coordinator or turn runner runs.
  const controlPool = dedicatedDatabasePoolFor(
    db,
    orchestratorEnginePoolMax(settings, role),
    countUnansweredQueries(settings, observability, "worker-orchestrator"),
  );
  const controlDb = controlPool?.db ?? db;

  // One LISTEN connection per process. Through a transaction pooler LISTEN
  // does not work: then only the polls run (NOTIFY only shortens waits).
  let notifications: OrchestratorNotificationSource | undefined;
  const listenUrl = settings.databaseNotificationUrl?.trim() || undefined;
  const listen =
    listenUrl || settings.databasePreparedStatements !== false
      ? databaseListenConnectionFor(db, listenUrl)
      : undefined;
  if (listen) {
    notifications = createOrchestratorNotificationSource(listen.databaseUrl, {
      serviceName: listen.serviceName,
      ...(listen.searchPath ? { searchPath: listen.searchPath } : {}),
      ...(listen.credential ? { credential: listen.credential } : {}),
    });
  } else {
    observability?.warn?.("Postgres orchestrator runs without LISTEN; wakes rely on polling", {
      surface: "postgres_orchestrator",
    });
  }

  // Transitional processes reach Temporal for routing, inspection and the
  // migration sweep through their own client connection.
  let temporalConnection: Connection | undefined;
  let temporalClient: TemporalClient | undefined;
  if (transitional) {
    try {
      temporalConnection = await Connection.connect(temporalConnectionOptions(settings));
      temporalClient = new TemporalClient({
        connection: temporalConnection,
        namespace: settings.temporalNamespace,
      });
    } catch (error) {
      for (const stop of background) stop();
      unbindHintCounters();
      await Promise.allSettled([notifications?.close(), controlPool?.close()]);
      throw temporalDrainConnectError(settings, error);
    }
    temporalClientConnected = true;
    startRecordingTemporalEngine();
  }
  const port = temporalClient ? createTemporalSessionSignalPort(temporalClient) : undefined;
  // Which engine each workspace's new work goes to (§3.1): with a Temporal
  // primary, re-read from orchestrator_workspace_engines every few seconds.
  const routing = await createOrchestratorWorkspaceRouting({
    db,
    primary: engines.primary,
    ...(input.process ? { process: input.process } : {}),
    ...(observability ? { observability } : {}),
    // Started in place: until the dormant runtime delegates to this one, the
    // process's starts go to Temporal without seeing a move.
    ...(input.inPlace ? { awaitPublish: true } : {}),
  });

  // The drain check's gauge (docs/postgres-orchestrator.md §3): Temporal is
  // removable once every state reads 0. Not while only listed workspaces run
  // on Postgres: Temporal stays the primary. One control worker reports it
  // (the oldest live one; its two visibility counts and schedule listing
  // would otherwise repeat in every control worker).
  if (role === "control" && temporalClient && observability?.setGauge && !workspacesOnly) {
    const client = temporalClient;
    const setGauge = observability.setGauge.bind(observability);
    const emit = (state: string, value: number) =>
      setGauge({
        name: ORCHESTRATOR_TEMPORAL_OWNED_SESSIONS_METRIC,
        help: "Sessions the Temporal engine still owns or runs (the drain check: remove Temporal only when every state is 0).",
        labels: { state },
        value,
      });
    const work = (kind: string, value: number) =>
      setGauge({
        name: ORCHESTRATOR_TEMPORAL_OWNED_WORK_METRIC,
        help: "Work Temporal still owns besides session loops (the drain check: remove Temporal only when every kind is 0): scheduled-task Temporal Schedules, schedule rows recorded as Temporal's or mid-handover, and running Temporal workflows of any type.",
        labels: { kind },
        value,
      });
    let leading = false;
    const drainGauge = async () => {
      try {
        if (input.process && !(await orchestratorProcessLeads(db, input.process))) {
          // No longer the leader: leave no stale values behind (the
          // dashboard takes the max per state, which skips NaN).
          if (leading) {
            for (const state of ["start_owed", "handover_pending", "running"]) emit(state, NaN);
            for (const kind of ["schedule_rows", "schedules", "workflows"]) work(kind, NaN);
          }
          leading = false;
          return;
        }
        leading = true;
        const counts = await orchestratorTemporalDrainCounts(db, { taskQueue: baseQueue });
        emit("start_owed", counts.startOwed);
        emit("handover_pending", counts.handoverPending);
        const running = await client.workflow.count(
          `WorkflowType='sessionWorkflow' AND ExecutionStatus='Running' AND TaskQueue='${baseQueue.replaceAll("'", "''")}'`,
        );
        emit("running", running.count);
        // Schedules and every other Temporal workflow (scheduled runs,
        // background jobs): removing Temporal needs these at 0 too.
        work("schedule_rows", await orchestratorTemporalScheduleDrainCount(db));
        let schedules = 0;
        for await (const summary of client.schedule.list({ pageSize: 100 })) {
          if (summary.scheduleId.startsWith("scheduled-task-")) schedules += 1;
          if (schedules >= TEMPORAL_SCHEDULE_COUNT_CAP) break;
        }
        work("schedules", schedules);
        const workflows = await client.workflow.count(`ExecutionStatus='Running'`);
        work("workflows", workflows.count);
      } catch (error) {
        observability.warn?.(
          `Postgres orchestrator Temporal drain check failed: ${describeOrchestratorError(error)}`,
          { surface: "postgres_orchestrator" },
        );
      }
    };
    background.push(repeatOrchestratorCheck(drainGauge, TEMPORAL_ENGINE_SEEN_EVERY_MS));
  }
  // The Postgres-owned drain check (`opengeni_orchestrator_postgres_owned_work`)
  // and overdue schedules and jobs (any primary).
  if (role === "control" && observability) {
    background.push(
      repeatOrchestratorCheck(async () => {
        try {
          emitPostgresOwnedWork(observability, await orchestratorPostgresOwnedWork(db));
          await reportOrchestratorOverdueWork(db, observability);
        } catch (error) {
          observability.warn?.(
            `Postgres orchestrator owned-work check failed: ${describeOrchestratorError(error)}`,
            { surface: "postgres_orchestrator" },
          );
        }
      }, input.ownedWorkEveryMs ?? TEMPORAL_ENGINE_SEEN_EVERY_MS),
    );
  }

  let health: () => { ok: boolean; lastError?: string } = () => ({
    ok: false,
    lastError: "the Postgres orchestrator has not started",
  });
  const turnStats = createPostgresTurnTaskQueueStatsReader(db);

  const worker: OrchestratorWorkerHook = {
    engines,
    turnQueueIdentity: { temporalNamespace: settings.temporalNamespace, taskQueue: turnQueue },
    inertConnection: inertTemporalConnection(),
    temporalWorkerConnected: () => {
      temporalWorkerConnected = true;
      startRecordingTemporalEngine();
    },
    // Started for listed workspaces only: only their sessions (or all, once
    // the cutover marker appears) go through the fence; the rest peek
    // without a database read.
    fenceTemporalActivities: (activities) =>
      transitional
        ? fenceTemporalSessionActivities(activities, {
            db,
            taskQueue: baseQueue,
            ...(workspacesOnly ? { fences: routing.fences } : {}),
          })
        : activities,
    runTarget: ({ activities, admission }) => {
      let release: () => void = () => undefined;
      const stopped = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (role === "control") {
        const coordinator = new PostgresSessionCoordinator({
          db: controlDb,
          workflow: runSessionLoop,
          taskQueue: baseQueue,
          turnTaskQueue: turnQueue,
          activities,
          ...(notifications ? { notifications } : {}),
          ...(observability ? { observability } : {}),
          turnLeaseMs: settings.orchestratorTurnLeaseMs,
          maxConcurrentLoops: settings.orchestratorMaxSessionLoops,
          // The Temporal dispatcher workflow delivers the outbox while
          // Temporal is primary.
          ...(engines.primary === "postgres" ? { wakeOutbox: ORCHESTRATOR_WAKE_DISPATCHER } : {}),
        });
        health = () => coordinator.health();
        return {
          run: async () => {
            coordinator.start();
            // The stuck-work safety net for this engine's sessions and turns
            // (docs/postgres-orchestrator.md §5): only where the coordinator runs.
            const stuck = startOrchestratorStuckWorkChecker({
              db,
              ...(observability ? { observability } : {}),
              sessions: { taskQueue: baseQueue, turnTaskQueue: turnQueue, coordinator },
              healthyBeforeExpiryMs: Math.max(
                ORCHESTRATOR_DEFAULTS.leaseMs,
                settings.orchestratorTurnLeaseMs,
              ),
            });
            const sweep =
              temporalClient && port
                ? startOrchestratorMigrationSweep({
                    db,
                    primary: engines.primary,
                    temporal: temporalClient,
                    port,
                    taskQueue: baseQueue,
                    workspaces: routing,
                    ...(input.process
                      ? { leads: () => orchestratorProcessLeads(db, input.process!) }
                      : {}),
                    delayedStarts: {
                      workflows: ORCHESTRATOR_WORKFLOWS,
                      // For jobs that did not record their starter's queue: the
                      // Temporal starters run control and turn workflows on the
                      // base queue (turn workflows send activities to the turn queue).
                      taskQueue: (lane) =>
                        ({
                          control: baseQueue,
                          turn: baseQueue,
                          lifecycle: sandboxLifecycleTaskQueue(baseQueue),
                          browser: browserDeadlineCheckpointTaskQueue(baseQueue),
                        })[lane],
                    },
                    ...(observability ? { observability } : {}),
                  })
                : undefined;
            await stopped;
            await stuck.close();
            await sweep?.close();
            await coordinator.shutdown();
          },
          shutdown: () => release(),
          requestDrain: () => release(),
        };
      }
      const timing = input.shutdownTiming;
      const runner = new PostgresTurnRunner({
        turn: ORCHESTRATOR_TURN_ACTIVITY,
        db: controlDb,
        taskQueue: turnQueue,
        activities,
        admission: admission ?? fixedTurnAdmission(settings.turnWorkerMaxConcurrentTurns),
        leaseMs: settings.orchestratorTurnLeaseMs,
        ...(notifications ? { notifications } : {}),
        ...(observability ? { observability } : {}),
        ...(timing
          ? {
              shutdownGraceMs: timing.graceMs,
              shutdownForceMs: Math.max(0, timing.forceMs - timing.graceMs),
            }
          : {}),
      });
      health = () => runner.health();
      return {
        run: async () => {
          runner.start();
          await stopped;
          await runner.shutdown();
        },
        shutdown: () => release(),
        requestDrain: () => release(),
        inFlightActivities: () => runner.runningTurns + (runner.pendingPickup ? 1 : 0),
      };
    },
  };

  return {
    engines,
    worker,
    notifications,
    createSignaler: async (temporalFactory) => {
      const temporal = engines.temporal ? await temporalFactory() : undefined;
      const sessions = createOrchestratorSessionSignals({
        db,
        taskQueue: baseQueue,
        engines,
        primaryFor: routing.primaryFor,
        temporalQuietMs:
          Math.max(
            TURN_ACTIVITY_HEARTBEAT_TIMEOUT_MS,
            resolveWorkerShutdownTiming("turn", settings).processExitDeadlineMs,
          ) + 60_000,
        ...(observability ? { observability } : {}),
        ...(temporal && port
          ? {
              temporal: {
                port,
                inspectSessionAttemptActivity: temporal.inspectSessionAttemptActivity,
              },
            }
          : {}),
      });
      const getTurnTaskQueueStats: WorkerWorkflowSignaler["getTurnTaskQueueStats"] = async (
        readOptions = { signal: new AbortController().signal, deadline: Date.now() + 5_000 },
        identity = worker.turnQueueIdentity,
      ) => {
        const postgres = await turnStats(readOptions, identity);
        if (!temporal) return postgres;
        const fromTemporal = await temporal.getTurnTaskQueueStats(readOptions, identity);
        return {
          eligibleBacklog: fromTemporal.eligibleBacklog + postgres.eligibleBacklog,
          oldestBacklogAgeSeconds: Math.max(
            fromTemporal.oldestBacklogAgeSeconds,
            postgres.oldestBacklogAgeSeconds,
          ),
          tasksAddRate: fromTemporal.tasksAddRate,
          tasksDispatchRate: fromTemporal.tasksDispatchRate,
        };
      };
      return {
        wakeSessionWorkflow: sessions.wakeSessionWorkflow,
        signalSessionAttemptQuiesced: sessions.signalSessionAttemptQuiesced,
        inspectSessionAttemptActivity: sessions.inspectSessionAttemptActivity,
        signalCodexCapacityWorkflow: sessions.signalCodexCapacityWorkflow,
        getTurnTaskQueueStats,
        startSandboxReaperWorkflow:
          temporal?.startSandboxReaperWorkflow ??
          unavailableWithoutTemporal("startSandboxReaperWorkflow"),
        startVideoGenerationWorkflow:
          temporal?.startVideoGenerationWorkflow ??
          unavailableWithoutTemporal("startVideoGenerationWorkflow"),
        startSessionTitleWorkflow:
          temporal?.startSessionTitleWorkflow ??
          unavailableWithoutTemporal("startSessionTitleWorkflow"),
        startRecordingWorkflow:
          temporal?.startRecordingWorkflow ?? unavailableWithoutTemporal("startRecordingWorkflow"),
        startRigProviderImageRefresh:
          temporal?.startRigProviderImageRefresh ??
          unavailableWithoutTemporal("startRigProviderImageRefresh"),
        startDocumentIndexRound:
          temporal?.startDocumentIndexRound ??
          unavailableWithoutTemporal("startDocumentIndexRound"),
        ...(temporal?.temporalWorkflow ? { temporalWorkflow: temporal.temporalWorkflow } : {}),
        ...(temporal
          ? {
              startBackgroundCommandCredentialRenewal:
                temporal.startBackgroundCommandCredentialRenewal,
            }
          : {}),
        check: async () => {
          await temporal?.check();
        },
        close: async () => {
          await temporal?.close();
        },
      };
    },
    check: async () => {
      const state = health();
      if (!state.ok) throw new Error(state.lastError ?? "the Postgres orchestrator is not running");
    },
    primaryFor: routing.primaryFor,
    listed: routing.listed,
    published: () => void routing.publish?.(),
    close: async () => {
      runtimeClosed = true;
      for (const stop of background) stop();
      if (seenTimer) clearInterval(seenTimer);
      routing.close();
      unbindHintCounters();
      await Promise.allSettled([
        notifications?.close(),
        temporalConnection?.close(),
        controlPool?.close(),
      ]);
    },
  };
}

/**
 * A control worker became the Postgres primary on a database where the drain
 * phase (OPENGENI_ORCHESTRATOR_DRAIN=true with Temporal still primary) never
 * ran. That matters only if Temporal ran here: then Temporal-primary
 * processes started before the marker existed do not fence, and while any of
 * them still runs a session can run on both engines. Without any Temporal
 * history (no Temporal host configured, no session or schedule recorded as
 * Temporal's) this is a Postgres-only install and nothing needs draining.
 */
async function reportMissingDrainPhase(input: {
  settings: Settings;
  db: Database;
  marker: { existed: boolean; temporalEngineSeen: boolean };
  observability: OrchestratorObservability | undefined;
}): Promise<void> {
  const { observability } = input;
  let history: { sessions: boolean; schedules: boolean };
  try {
    history = await orchestratorTemporalHistory(input.db);
  } catch (error) {
    // Unknown: warn as if Temporal ran here.
    observability?.warn?.(
      `Postgres orchestrator could not check this database for Temporal history: ${describeOrchestratorError(error)}`,
      { surface: "postgres_orchestrator" },
    );
    history = { sessions: true, schedules: true };
  }
  const evidence = [
    ...(input.settings.temporalHostConfigured ? ["OPENGENI_TEMPORAL_HOST is set"] : []),
    ...(history.sessions ? ["sessions recorded as Temporal's"] : []),
    ...(history.schedules ? ["schedules recorded as Temporal's"] : []),
  ];
  if (evidence.length === 0) {
    observability?.info?.(
      "Postgres orchestrator is primary on a Postgres-only install: no Temporal host is configured and no session or schedule is recorded as Temporal's, so no drain phase is needed",
      { surface: "postgres_orchestrator" },
    );
    return;
  }
  observability?.warn?.(
    `Postgres orchestrator became primary without the drain phase while this install shows Temporal history (${evidence.join(", ")}): roll out OPENGENI_ORCHESTRATOR_DRAIN=true with Temporal primary everywhere before OPENGENI_ORCHESTRATOR=postgres (docs/postgres-orchestrator.md §3). Until every older Temporal-primary process is gone, a session can run on both engines.`,
    { surface: "postgres_orchestrator" },
  );
}

function emitPostgresOwnedWork(
  observability: OrchestratorObservability | undefined,
  owned: OrchestratorPostgresOwnedWork,
): void {
  for (const kind of ["sessions", "dispatches", "schedules", "jobs"] as const) {
    observability?.setGauge?.({
      name: ORCHESTRATOR_POSTGRES_OWNED_WORK_METRIC,
      help: "Work the Postgres orchestrator still owns: sessions with a lease or timer, turn dispatches whose outcome is unprocessed, schedules it owns or is handing over, and unfinished pg-boss jobs (the drain check before an image rollback: every kind must be 0).",
      labels: { kind },
      value: owned[kind],
    });
  }
}

/**
 * Temporal only for now (startOrchestratorActivation): every hook passes the
 * Temporal path through unchanged until the engine starts in place, then
 * delegates to the full runtime, which can stop and start again (listed
 * workspaces only, §3.1). Mode `drain_disabled` never starts it: it keeps
 * the not-running rules (held starts refused, listed sessions' peeks
 * fenced), reports Postgres-owned work and fails readiness while there is any.
 */
async function createDormantOrchestratorWorkerRuntime(
  input: OrchestratorWorkerRuntimeInput,
  engines: OrchestratorEngines,
  mode: "marker" | "drain_disabled",
  found: {
    marker: boolean;
    workspaceIds: readonly string[];
    heldWorkspaceIds?: readonly string[];
  } = { marker: false, workspaceIds: [] },
): Promise<OrchestratorWorkerRuntime> {
  const { settings, observability } = input;
  let closed = false;
  let temporalWorkerConnected = false;
  let resolveActivated: (runtime: OrchestratorWorkerRuntime) => void = () => undefined;
  let activated!: Promise<OrchestratorWorkerRuntime>;
  const resetActivated = () => {
    activated = new Promise<OrchestratorWorkerRuntime>((resolve) => {
      resolveActivated = resolve;
    });
  };
  resetActivated();
  // Run targets started by the worker: stopped and restarted with the engine.
  const runTargets = new Set<{ stopInner(): Promise<void>; inFlightActivities(): number }>();
  let ownedWork: OrchestratorPostgresOwnedWork | null = null;
  // What the worker opens itself once the engine starts in place (its job
  // lanes, crons and schedule tick); retried on the next check until it starts.
  const activationStarts: Array<{
    start: () => Promise<{ close: () => Promise<void> }>;
    started?: { close: () => Promise<void> };
  }> = [];
  const closeStarted = async (entry: (typeof activationStarts)[number]) => {
    const started = entry.started;
    delete entry.started;
    await started
      ?.close()
      .catch((error: unknown) =>
        observability?.warn?.(
          `Postgres orchestrator job lanes did not close cleanly: ${describeOrchestratorError(error)}`,
          { surface: "postgres_orchestrator" },
        ),
      );
  };
  const activation = await startOrchestratorActivation<OrchestratorWorkerRuntime>({
    db: input.db,
    mode,
    recheckMs: input.markerRecheckMs ?? ORCHESTRATOR_ACTIVATION_RECHECK_MS,
    ...(input.process ? { process: input.process } : {}),
    listed: found.workspaceIds,
    held: found.heldWorkspaceIds ?? [],
    marker: found.marker,
    where: "this process",
    ...(observability ? { observability } : {}),
    open: async (by) =>
      await createActiveOrchestratorWorkerRuntime(
        { ...input, temporalWorkerConnected, inPlace: true, workspacesOnly: by === "workspaces" },
        { ...engines, postgres: true },
      ),
    started: (runtime) => resolveActivated(runtime),
    whileActive: async () => {
      // In order; a later one may use an earlier one's, so a failure ends
      // this check's starts.
      for (const entry of activationStarts) {
        if (entry.started || closed) continue;
        try {
          entry.started = await entry.start();
          if (closed) await entry.started.close();
        } catch (error) {
          observability?.warn?.(
            `Postgres orchestrator could not start its job lanes and schedules in place; retrying on the next check: ${describeOrchestratorError(error)}`,
            { surface: "postgres_orchestrator" },
          );
          break;
        }
      }
      // The worker's workspace starts go through the engine only once its
      // in-place job starts (onActivated) are open: only then may its
      // routing acknowledge a move. A failed one retries at the next check.
      if (activationStarts.length > 0 && activationStarts.every((entry) => entry.started)) {
        activation.active?.published?.();
      }
    },
    hasLocalWork: () => [...runTargets].some((target) => target.inFlightActivities() !== 0),
    beforeStop: async () => {
      resetActivated();
      await Promise.all([...runTargets].map((target) => target.stopInner()));
      for (const entry of [...activationStarts].reverse()) await closeStarted(entry);
    },
    ownedWork: (owned) => {
      ownedWork = owned;
      emitPostgresOwnedWork(observability, owned);
    },
  });
  const active = () => activation.active;

  const turnQueue = turnTaskQueue(settings.temporalTaskQueue);
  const worker: OrchestratorWorkerHook = {
    get engines() {
      return active()?.engines ?? engines;
    },
    dormant: true,
    turnQueueIdentity: { temporalNamespace: settings.temporalNamespace, taskQueue: turnQueue },
    inertConnection: inertTemporalConnection(),
    temporalWorkerConnected: () => {
      temporalWorkerConnected = true;
      active()?.worker.temporalWorkerConnected?.();
    },
    fenceTemporalActivities: (activities) => {
      // Fenced by the engine running now (it can stop and start again).
      // While it is not running but the marker exists or workspaces are
      // listed (it failed to start), their sessions (every session under
      // the marker) still go through the database-only fence. A
      // stale check is re-read first; every session is fenced only while
      // that read fails.
      const fenced = new WeakMap<OrchestratorWorkerRuntime, typeof activities>();
      const listedOnly = fenceTemporalSessionActivities(activities, {
        db: input.db,
        taskQueue: settings.temporalTaskQueue,
        fences: (workspaceId) => activation.fences(workspaceId),
      });
      return lazilyFencedTemporalSessionActivities(activities, () => {
        const runtime = active();
        if (!runtime) {
          return activation.marker() || activation.listed().size > 0 || activation.stale()
            ? listedOnly
            : undefined;
        }
        let current = fenced.get(runtime);
        if (!current) {
          current = runtime.worker.fenceTemporalActivities(activities);
          fenced.set(runtime, current);
        }
        return current;
      });
    },
    runTarget: (targetInput) => {
      let stopping = false;
      let release: () => void = () => undefined;
      const stopped = new Promise<void>((resolve) => {
        release = resolve;
      });
      let inner: ReturnType<OrchestratorWorkerHook["runTarget"]> | undefined;
      let innerRun: Promise<void> | undefined;
      const target = {
        inFlightActivities: () => inner?.inFlightActivities?.() ?? 0,
        stopInner: async () => {
          inner?.shutdown();
          await innerRun?.catch(() => undefined);
        },
      };
      const stop = () => {
        stopping = true;
        release();
        inner?.shutdown();
      };
      return {
        run: async () => {
          runTargets.add(target);
          try {
            // Runs the engine's run target while the engine runs; waits for
            // the next start when it stops (listed workspaces only, §3.1).
            for (;;) {
              const runtime = await Promise.race([activated, stopped.then(() => undefined)]);
              if (!runtime || stopping) return;
              inner = runtime.worker.runTarget(targetInput);
              innerRun = inner.run();
              await innerRun;
              // At host shutdown the bounded poller may return with a live
              // checkpoint. Keep its counter reachable by the host lifecycle.
              if (stopping) return;
              inner = undefined;
              innerRun = undefined;
            }
          } finally {
            // While the host drains, marker removal must not close the
            // engine underneath the outstanding checkpoint either.
            if (!target.inFlightActivities()) runTargets.delete(target);
          }
        },
        shutdown: stop,
        requestDrain: stop,
        inFlightActivities: target.inFlightActivities,
      };
    },
  };

  return {
    get engines() {
      return active()?.engines ?? engines;
    },
    get notifications() {
      return active()?.notifications;
    },
    worker,
    createSignaler: async (temporalFactory) => {
      const temporal = await temporalFactory();
      if (mode !== "marker") return temporal;
      // The routed signaler of the engine running now (it can stop and start again).
      let routed:
        | { runtime: OrchestratorWorkerRuntime; signaler: Promise<WorkerWorkflowSignaler> }
        | undefined;
      // `temporal` stays this signaler's: the routed one borrows it and never
      // closes it, and a failed start is retried on the next signal.
      const lent: WorkerWorkflowSignaler = { ...temporal, close: async () => undefined };
      const current = async () => {
        const runtime = active();
        if (!runtime) return temporal;
        if (routed?.runtime !== runtime) {
          routed = { runtime, signaler: runtime.createSignaler(async () => lent) };
        }
        const attempt = routed;
        try {
          return await attempt.signaler;
        } catch (error) {
          if (routed === attempt) routed = undefined;
          throw error;
        }
      };
      // Session signals follow ownership once the engine runs; until then
      // they go straight to Temporal, as before.
      return {
        ...temporal,
        wakeSessionWorkflow: async (...args) =>
          await (await current()).wakeSessionWorkflow(...args),
        signalSessionAttemptQuiesced: async (...args) =>
          await (await current()).signalSessionAttemptQuiesced(...args),
        inspectSessionAttemptActivity: async (...args) =>
          await (await current()).inspectSessionAttemptActivity(...args),
        signalCodexCapacityWorkflow: async (...args) =>
          await (await current()).signalCodexCapacityWorkflow(...args),
        getTurnTaskQueueStats: async (...args) =>
          await (await current()).getTurnTaskQueueStats(...args),
      };
    },
    check: async () => {
      const runtime = active();
      if (runtime) return await runtime.check();
      if (mode === "drain_disabled" && ownedWork && orchestratorPostgresOwnedTotal(ownedWork) > 0) {
        throw new Error(
          `OPENGENI_ORCHESTRATOR_DRAIN=false but the Postgres orchestrator owns open work (${orchestratorOwnedWorkText(ownedWork)})`,
        );
      }
    },
    primaryFor: (workspaceId) => active()?.primaryFor(workspaceId) ?? engines.primary,
    listed: (workspaceId) => active()?.listed(workspaceId) ?? false,
    startsHeld: (workspaceId) => activation.held().has(workspaceId),
    ...(mode === "marker"
      ? {
          onActivated: (start: () => Promise<{ close: () => Promise<void> }>) => {
            if (closed) return;
            activationStarts.push({ start });
            activation.kick();
          },
        }
      : {}),
    close: async () => {
      closed = true;
      await activation.close();
      // The worker's job lanes and schedules first, then the engine.
      for (const entry of activationStarts.splice(0).reverse()) await closeStarted(entry);
      await active()?.close();
    },
  };
}

/** Turn admission for a turn worker without Temporal: the same plan the Temporal tuner uses. */
export function postgresOnlyTurnAdmission(
  settings: Settings,
  options: Parameters<typeof createTurnWorkerConcurrencyPlan>[1] = {},
): TurnAdmissionPort {
  const plan = createTurnWorkerConcurrencyPlan(settings, options);
  if (plan.admission) {
    plan.admission.finalizeStartupBaseline();
    return plan.admission;
  }
  return fixedTurnAdmission(settings.turnWorkerMaxConcurrentTurns);
}

/**
 * Both engines: run the Postgres engine next to the Temporal pollers as one
 * lifecycle. Without a hook the bundle is returned unchanged.
 */
export function withOrchestratorRunTarget<B extends { worker: WorkerRunTarget }>(
  hook: OrchestratorWorkerHook | undefined,
  bundle: B,
  input: { activities: object; admission?: TurnAdmissionPort | null },
): B {
  if (!hook) return bundle;
  const temporal = bundle.worker;
  const postgres = hook.runTarget(input);
  if (hook.dormant) {
    // The Temporal pollers decide the lifetime, exactly as without the hook;
    // an engine started in place stops with them (and a failure of it stops
    // them, as in the combined target).
    let running: Promise<void> | undefined;
    const worker: WorkerRunTarget = {
      run: () => {
        running ??= (async () => {
          const engine = postgres.run().catch((error: unknown) => {
            try {
              temporal.shutdown();
            } catch {
              // The engine failure is the one to report.
            }
            throw error;
          });
          engine.catch(() => undefined);
          try {
            await temporal.run();
          } catch (error) {
            postgres.shutdown();
            await engine.catch(() => undefined);
            throw error;
          }
          postgres.shutdown();
          await engine;
        })();
        return running;
      },
      shutdown: () => {
        try {
          temporal.shutdown();
        } finally {
          postgres.shutdown();
        }
      },
      ...(temporal.inFlightActivities
        ? {
            inFlightActivities: () =>
              (temporal.inFlightActivities?.() ?? 0) + (postgres.inFlightActivities?.() ?? 0),
          }
        : {}),
    };
    return { ...bundle, worker };
  }
  const combined = combineWorkerRunTargets([temporal, postgres]);
  return {
    ...bundle,
    worker: {
      ...combined,
      ...(temporal.inFlightActivities || postgres.inFlightActivities
        ? {
            inFlightActivities: () =>
              (temporal.inFlightActivities?.() ?? 0) + (postgres.inFlightActivities?.() ?? 0),
          }
        : {}),
    },
  };
}

/**
 * Postgres only: the worker bundle without any Temporal connection. Mirrors
 * createOpenGeniWorker's activity construction; the turn role keeps its
 * memory-aware admission.
 */
export async function createPostgresOnlyWorkerBundle<D extends object>(
  hook: OrchestratorWorkerHook,
  input: {
    role: OrchestratorWorkerRole;
    settings: Settings;
    observability: Observability;
    shutdownTiming: WorkerShutdownTiming;
    activities?: object;
    activityDependencies: D & { requestWorkerDrain?: () => unknown };
    createActivities: (dependencies: D) => Promise<object>;
  },
): Promise<{
  worker: WorkerRunTarget;
  connection: NativeConnection;
  turnQueueIdentity?: TurnTaskQueueIdentity;
  shutdownTiming: WorkerShutdownTiming;
}> {
  let target: ReturnType<OrchestratorWorkerHook["runTarget"]> | undefined;
  const dependencies = {
    ...input.activityDependencies,
    settings: input.settings,
    observability: input.observability,
    requestWorkerDrain:
      input.activityDependencies.requestWorkerDrain ??
      (() => {
        if (!target) throw new Error("turn worker lifecycle is not initialized");
        target.requestDrain();
      }),
  };
  const activities = input.activities ?? (await input.createActivities(dependencies));
  target = hook.runTarget({
    activities,
    admission:
      input.role === "turn"
        ? postgresOnlyTurnAdmission(input.settings, { observability: input.observability })
        : null,
  });
  return {
    worker: target,
    connection: hook.inertConnection,
    ...(input.role === "turn" ? { turnQueueIdentity: hook.turnQueueIdentity } : {}),
    shutdownTiming: input.shutdownTiming,
  };
}

/**
 * The worker's `/readyz` entries for the workflow engines. Without the
 * Postgres engine (including a dormant runtime) exactly one `temporal`
 * entry, as before; with it, `orchestrator` reports the Postgres engine and
 * `temporal` appears only when this process runs Temporal.
 */
export function orchestratorReadinessChecks<C>(
  runtime: OrchestratorWorkerRuntime | undefined,
  connection: C,
  temporalCheck: (connection: C) => () => Promise<void>,
): { temporal?: () => Promise<void>; orchestrator?: () => Promise<void> } {
  if (!runtime) return { temporal: temporalCheck(connection) };
  if (runtime.worker.dormant) {
    // Exactly the Temporal check, plus the engine's once it started in place
    // (or the DRAIN=false owned-work check).
    const temporal = temporalCheck(connection);
    return {
      temporal: async () => {
        await temporal();
        await runtime.check();
      },
    };
  }
  return {
    ...(runtime.engines.temporal ? { temporal: temporalCheck(connection) } : {}),
    orchestrator: async () => await runtime.check(),
  };
}
