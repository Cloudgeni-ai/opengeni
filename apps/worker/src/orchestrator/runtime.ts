import { Client as TemporalClient, Connection } from "@temporalio/client";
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
  createOrchestratorWorkspaceRouting,
  createOrchestratorNotificationSource,
  orchestratorCutoverMarkerExists,
  describeOrchestratorError,
  orchestratorEngineActivation,
  orchestratorPostgresOverdueWork,
  orchestratorPostgresOwnedTotal,
  orchestratorPostgresOwnedWork,
  orchestratorTemporalDrainCounts,
  orchestratorTemporalHistory,
  orchestratorTemporalScheduleDrainCount,
  recordOrchestratorCutoverMarker,
  recordOrchestratorTemporalEngineSeen,
  startOrchestratorStuckWorkChecker,
  type OrchestratorBackend,
  type OrchestratorPostgresOwnedWork,
  type OrchestratorNotificationSource,
} from "@opengeni/orchestrator";
import { databaseListenConnectionFor, type Database } from "@opengeni/db";
import type {
  InspectSessionAttemptActivity,
  SignalCodexCapacityWorkflow,
  SignalSessionAttemptQuiesced,
  StartRecordingWorkflow,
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
} from "../observability-metrics";
import { createPostgresTurnTaskQueueStatsReader } from "../turn-task-queue-reader";
import { combineWorkerRunTargets, type WorkerRunTarget } from "../worker-service-lifecycle";
import { resolveWorkerShutdownTiming, type WorkerShutdownTiming } from "../worker-shutdown";
import { turnTaskQueue } from "../workflows/activities";
import { runSessionLoop } from "./session-loop";
import { ORCHESTRATOR_DEFAULTS, PostgresSessionCoordinator } from "@opengeni/orchestrator";
import {
  createTemporalSessionSignalPort,
  fenceTemporalSessionActivities,
  lazilyFencedTemporalSessionActivities,
  startOrchestratorMigrationSweep,
} from "@opengeni/orchestrator";
import type { OrchestratorObservability } from "@opengeni/orchestrator";
import { createOrchestratorSessionSignals } from "@opengeni/orchestrator";

/** Cadence of the transitional processes' liveness record and drain gauge. */
const TEMPORAL_ENGINE_SEEN_EVERY_MS = 30_000;
/**
 * How often a Temporal-primary process without the Postgres engine re-reads
 * the cutover marker (OPENGENI_ORCHESTRATOR_DRAIN=auto), or checks for work
 * Postgres still owns (OPENGENI_ORCHESTRATOR_DRAIN=false).
 */
export const ORCHESTRATOR_MARKER_RECHECK_MS = 30_000;
/** Temporal's heartbeat timeout for session turns (workflows/session.ts). */
const TEMPORAL_TURN_HEARTBEAT_TIMEOUT_MS = 2 * 60_000;
export const ORCHESTRATOR_TEMPORAL_OWNED_WORK_METRIC = "opengeni_orchestrator_temporal_owned_work";
/** The drain gauge stops counting Temporal Schedules here (it only needs to reach 0). */
const TEMPORAL_SCHEDULE_COUNT_CAP = 10_000;
export const ORCHESTRATOR_TEMPORAL_OWNED_SESSIONS_METRIC =
  "opengeni_orchestrator_temporal_owned_sessions";
/**
 * The Postgres-owned drain check, by kind (sessions, dispatches, schedules,
 * jobs): before rolling the image back below the release that added the
 * Postgres engine, set OPENGENI_ORCHESTRATOR=temporal and wait for every kind
 * to read 0.
 */
export const ORCHESTRATOR_POSTGRES_OWNED_WORK_METRIC = "opengeni_orchestrator_postgres_owned_work";
/** Postgres-owned schedules and jobs overdue by more than five minutes, by kind. */
export const ORCHESTRATOR_POSTGRES_OVERDUE_WORK_METRIC =
  "opengeni_orchestrator_postgres_overdue_work";
/** How late a Postgres-owned schedule fire or job start may be before it counts as overdue. */
export const ORCHESTRATOR_OVERDUE_GRACE_MS = 5 * 60_000;
import {
  fixedTurnAdmission,
  PostgresTurnRunner,
  type TurnAdmissionPort,
} from "@opengeni/orchestrator";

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
  /**
   * Dormant runtimes only: run `start` once the Postgres engine starts in
   * place (the cutover marker appeared), for the parts the worker opens
   * itself (its pg-boss job lanes, crons and the schedule tick). A failed
   * start is retried on the next marker check; what it returns is closed with
   * the runtime. Runs at once if the engine already started.
   */
  onActivated?(start: () => Promise<{ close: () => Promise<void> }>): void;
  close(): Promise<void>;
};

/**
 * Engines this process runs at startup. With the default settings that is
 * Temporal only, decided by one read of the cutover marker (rollback keeps
 * the Postgres engine draining what it owns). Only a missing table (migration
 * not applied) reads as "no marker"; any other failure is thrown into the
 * startup retry rather than settling on Temporal only.
 */
export async function resolveOrchestratorEnginesForProcess(
  settings: Settings,
  db: Database,
  _observability?: OrchestratorObservability,
): Promise<OrchestratorEngines> {
  const engines = resolveOrchestratorEngines(settings);
  if (engines.postgres || !engines.postgresDrainNeedsMarker) return engines;
  return (await orchestratorCutoverMarkerExists(db)) ? { ...engines, postgres: true } : engines;
}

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
};

/**
 * The worker process's single entry point into the Postgres orchestrator.
 *
 * - The Postgres engine runs (OPENGENI_ORCHESTRATOR=postgres, DRAIN=true, or
 *   the cutover marker exists): the full runtime.
 * - Temporal primary with DRAIN=auto and no marker yet: a dormant runtime.
 *   Everything runs exactly as Temporal-only; the only extra work is one read
 *   of `orchestrator_cutover_marker` every 30 s. When the marker appears
 *   (another process ran the Postgres engine on this database), the Postgres
 *   engine starts in place: the peek fence, ownership routing of session
 *   signals, and the coordinator or turn runner.
 * - Temporal primary with DRAIN=false: Temporal only, plus a check every
 *   30 s that Postgres owns no open work (an error and failing readiness
 *   while it does: that work would stall).
 */
export async function createOrchestratorWorkerRuntime(
  input: OrchestratorWorkerRuntimeInput,
): Promise<OrchestratorWorkerRuntime | undefined> {
  const engines = resolveOrchestratorEngines(input.settings);
  if (engines.postgres) return await createActiveOrchestratorWorkerRuntime(input, engines);
  if (!engines.postgresDrainNeedsMarker) {
    return await createDormantOrchestratorWorkerRuntime(input, engines, "drain_disabled");
  }
  // One statement, as the marker read was: the marker, or a listed workspace.
  const activation = await orchestratorEngineActivation(input.db);
  if (activation.marker) {
    return await createActiveOrchestratorWorkerRuntime(input, { ...engines, postgres: true });
  }
  return await createDormantOrchestratorWorkerRuntime(input, engines, "marker", {
    activateNow: activation.workspaces,
  });
}

async function createActiveOrchestratorWorkerRuntime(
  input: OrchestratorWorkerRuntimeInput & {
    /** The Temporal worker connection is already up (an engine started in place). */
    temporalWorkerConnected?: boolean;
    /**
     * Started only because workspaces are listed to run on Postgres (§3.1):
     * the process never writes the cutover marker, which would start the
     * engine in every process for good.
     */
    workspacesOnly?: boolean;
  },
  engines: OrchestratorEngines,
): Promise<OrchestratorWorkerRuntime> {
  const { role, settings, db, observability } = input;
  const transitional = engines.temporal;
  const workspacesOnly = input.workspacesOnly === true;
  if (role === "control" && !workspacesOnly) {
    const marker = await recordOrchestratorCutoverMarker(db);
    if (engines.primary === "postgres" && (!marker.existed || !marker.temporalEngineSeen)) {
      await reportMissingDrainPhase({ settings, db, marker, observability });
    }
  }
  const background: Array<ReturnType<typeof setInterval>> = [];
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
      void recordOrchestratorTemporalEngineSeen(db, { createMarker: !workspacesOnly }).catch(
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
      for (const timer of background) clearInterval(timer);
      unbindHintCounters();
      await notifications?.close();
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
    ...(observability ? { observability } : {}),
  });

  // The drain check's gauge (docs/postgres-orchestrator.md §3): Temporal is
  // removable once every state reads 0. Not while only listed workspaces run
  // on Postgres: Temporal stays the primary.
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
    const drainGauge = async () => {
      try {
        const counts = await orchestratorTemporalDrainCounts(db, { taskQueue: baseQueue });
        emit("start_owed", counts.startOwed);
        emit("handover_pending", counts.handoverPending);
        const running = await client.workflow.count(
          `WorkflowType='sessionWorkflow' AND ExecutionStatus='Running' AND TaskQueue='${baseQueue.replaceAll("'", "''")}'`,
        );
        emit("running", running.count);
        // Schedules and every other Temporal workflow (scheduled runs,
        // background jobs): removing Temporal needs these at 0 too.
        const work = (kind: string, value: number) =>
          setGauge({
            name: ORCHESTRATOR_TEMPORAL_OWNED_WORK_METRIC,
            help: "Work Temporal still owns besides session loops (the drain check: remove Temporal only when every kind is 0): scheduled-task Temporal Schedules, schedule rows recorded as Temporal's or mid-handover, and running Temporal workflows of any type.",
            labels: { kind },
            value,
          });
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
    void drainGauge();
    const timer = setInterval(() => void drainGauge(), TEMPORAL_ENGINE_SEEN_EVERY_MS);
    timer.unref?.();
    background.push(timer);
  }
  // The Postgres-owned drain check and overdue schedules/jobs (any primary).
  if (role === "control" && observability) {
    background.push(
      startPostgresOwnedWorkReport({
        db,
        observability,
        everyMs: input.ownedWorkEveryMs ?? TEMPORAL_ENGINE_SEEN_EVERY_MS,
      }),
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
    fenceTemporalActivities: (activities) =>
      transitional
        ? fenceTemporalSessionActivities(activities, { db, taskQueue: baseQueue })
        : activities,
    runTarget: ({ activities, admission }) => {
      let release: () => void = () => undefined;
      const stopped = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (role === "control") {
        const coordinator = new PostgresSessionCoordinator({
          db,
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
          wakeOutboxPump: engines.primary === "postgres",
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
        db,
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
        inFlightActivities: () => runner.runningTurns,
      };
    },
  };

  return {
    engines,
    worker,
    createSignaler: async (temporalFactory) => {
      const temporal = engines.temporal ? await temporalFactory() : undefined;
      const sessions = createOrchestratorSessionSignals({
        db,
        taskQueue: baseQueue,
        engines,
        primaryFor: routing.primaryFor,
        temporalQuietMs:
          Math.max(
            TEMPORAL_TURN_HEARTBEAT_TIMEOUT_MS,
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
    close: async () => {
      runtimeClosed = true;
      for (const timer of background) clearInterval(timer);
      if (seenTimer) clearInterval(seenTimer);
      routing.close();
      unbindHintCounters();
      await Promise.allSettled([notifications?.close(), temporalConnection?.close()]);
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
    {
      surface: "postgres_orchestrator",
      markerExisted: input.marker.existed,
      temporalEngineSeen: input.marker.temporalEngineSeen,
    },
  );
}

/**
 * A control worker's report of the Postgres-owned drain check
 * (`opengeni_orchestrator_postgres_owned_work{kind}`) and of overdue
 * Postgres-owned schedules and jobs
 * (`opengeni_orchestrator_postgres_overdue_work{kind}`, with an error log
 * while nonzero). Overdue work is not a readiness failure: every replica
 * would fail together, and restarting them does not make jobs run.
 */
export function startPostgresOwnedWorkReport(input: {
  db: Database;
  observability: OrchestratorObservability;
  everyMs: number;
}): ReturnType<typeof setInterval> {
  const { db, observability } = input;
  let running = false;
  const report = async () => {
    if (running) return;
    running = true;
    try {
      const owned = await orchestratorPostgresOwnedWork(db);
      emitPostgresOwnedWork(observability, owned);
      const overdue = await orchestratorPostgresOverdueWork(db, {
        graceMs: ORCHESTRATOR_OVERDUE_GRACE_MS,
      });
      for (const [kind, value] of [
        ["schedules", overdue.schedules],
        ["jobs", overdue.jobs],
      ] as const) {
        observability.setGauge?.({
          name: ORCHESTRATOR_POSTGRES_OVERDUE_WORK_METRIC,
          help: "Postgres-owned user schedules past their fire time and pg-boss jobs waiting to start, both by more than five minutes (nonzero: no process runs the Postgres engine's schedule tick or job lanes, or they are far behind).",
          labels: { kind },
          value,
        });
      }
      if (overdue.schedules + overdue.jobs > 0) {
        const log = observability.error ?? observability.warn;
        log?.call(
          observability,
          `Postgres orchestrator work is overdue: ${overdueText(overdue)}. Check that control workers run the Postgres engine (its schedule tick and job lanes) and are not saturated.`,
          { surface: "postgres_orchestrator" },
        );
      }
    } catch (error) {
      observability.warn?.(
        `Postgres orchestrator owned-work check failed: ${describeOrchestratorError(error)}`,
        { surface: "postgres_orchestrator" },
      );
    } finally {
      running = false;
    }
  };
  void report();
  const timer = setInterval(() => void report(), input.everyMs);
  timer.unref?.();
  return timer;
}

export function emitPostgresOwnedWork(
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

/** "3 schedules (oldest 12 min late), 5 jobs (oldest 7 min waiting)". */
export function overdueText(overdue: {
  schedules: number;
  oldestScheduleAgeMs: number | null;
  jobs: number;
  oldestJobAgeMs: number | null;
}): string {
  const minutes = (ms: number | null) => Math.round((ms ?? 0) / 60_000);
  const parts = [
    ...(overdue.schedules > 0
      ? [
          `${overdue.schedules} Postgres-owned schedule fires (oldest ${minutes(overdue.oldestScheduleAgeMs)} min late)`,
        ]
      : []),
    ...(overdue.jobs > 0
      ? [`${overdue.jobs} queued jobs (oldest ${minutes(overdue.oldestJobAgeMs)} min waiting)`]
      : []),
  ];
  return parts.join(", ");
}

/** "2 sessions, 1 unprocessed turns, 3 schedules, 4 jobs" (nonzero kinds only). */
export function ownedWorkText(owned: OrchestratorPostgresOwnedWork): string {
  return [
    owned.sessions > 0 ? `${owned.sessions} sessions` : "",
    owned.dispatches > 0 ? `${owned.dispatches} unprocessed turns` : "",
    owned.schedules > 0 ? `${owned.schedules} schedules` : "",
    owned.jobs > 0 ? `${owned.jobs} unfinished jobs` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * Temporal only for now. Every hook passes the Temporal path through
 * unchanged until the cutover marker appears or a workspace is listed to run
 * on Postgres (mode `marker`, one statement every 30 s), then delegates to a
 * full runtime started in place. Started for listed workspaces only, it stops
 * again once the list is empty and Postgres owns nothing (§3.1). Mode
 * `drain_disabled` never starts the engine and reports Postgres-owned work
 * instead.
 */
async function createDormantOrchestratorWorkerRuntime(
  input: OrchestratorWorkerRuntimeInput,
  engines: OrchestratorEngines,
  mode: "marker" | "drain_disabled",
  options: { activateNow?: boolean } = {},
): Promise<OrchestratorWorkerRuntime> {
  const { settings, db, observability } = input;
  const recheckMs = input.markerRecheckMs ?? ORCHESTRATOR_MARKER_RECHECK_MS;
  let active: OrchestratorWorkerRuntime | undefined;
  // Why the engine runs: the marker (for good), or listed workspaces only.
  let activatedBy: "marker" | "workspaces" | undefined;
  let activating: Promise<void> | null = null;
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
  const runTargets = new Set<{ stopInner(): Promise<void> }>();
  let ownedWork: OrchestratorPostgresOwnedWork | null = null;
  // What the worker opens itself once the engine starts in place (its job
  // lanes, crons and schedule tick); retried on the next check until it starts.
  const activationStarts: Array<{
    start: () => Promise<{ close: () => Promise<void> }>;
    started?: { close: () => Promise<void> };
  }> = [];
  let consecutiveFailures = 0;
  // The first failure of a periodic check is expected in one window: right
  // after the migration created the orchestrator tables and before role
  // provisioning granted them to this role (SQLSTATE 42501), or a transient
  // connection error. It is logged at info and retried; a failure that
  // persists to the next check is a warning.
  const reportFailure = (what: string, error: unknown) => {
    consecutiveFailures += 1;
    const message = `Postgres orchestrator ${what} failed (${consecutiveFailures} in a row; retrying every ${Math.round(recheckMs / 1000)} s): ${describeOrchestratorError(error)}`;
    const fields = { surface: "postgres_orchestrator", role: input.role };
    if (consecutiveFailures === 1) observability?.info?.(message, fields);
    else observability?.warn?.(message, fields);
  };

  const runActivationStarts = async () => {
    for (const entry of activationStarts) {
      if (entry.started || closed) continue;
      try {
        entry.started = await entry.start();
        if (closed) await entry.started.close();
      } catch (error) {
        observability?.warn?.(
          `Postgres orchestrator could not start its job lanes and schedules in place; retrying on the next check (every ${Math.round(recheckMs / 1000)} s): ${describeOrchestratorError(error)}`,
          { surface: "postgres_orchestrator", role: input.role },
        );
      }
    }
  };

  const activate = (by: "marker" | "workspaces") => {
    activating ??= (async () => {
      try {
        observability?.warn?.(
          by === "marker"
            ? "Postgres orchestrator cutover marker appeared: starting it in this process (peek fence, signal routing, session loops or turns, and its job lanes and schedules)"
            : "Workspaces are listed to run on the Postgres orchestrator: starting it in this process (peek fence, signal routing, session loops or turns, and its job lanes and schedules)",
          { surface: "postgres_orchestrator", role: input.role },
        );
        const runtime = await createActiveOrchestratorWorkerRuntime(
          { ...input, temporalWorkerConnected, workspacesOnly: by === "workspaces" },
          { ...engines, postgres: true },
        );
        if (closed) {
          await runtime.close();
          return;
        }
        active = runtime;
        activatedBy = by;
        consecutiveFailures = 0;
        resolveActivated(runtime);
        await runActivationStarts();
      } catch (error) {
        observability?.warn?.(
          `Postgres orchestrator could not start in place; retrying on the next check (every ${Math.round(recheckMs / 1000)} s): ${describeOrchestratorError(error)}`,
          { surface: "postgres_orchestrator", role: input.role },
        );
      } finally {
        activating = null;
      }
    })();
    return activating;
  };

  // Started for listed workspaces only, and the list is empty with nothing
  // left on Postgres: stop the engine again (run targets wait for the next start).
  const deactivate = async () => {
    const runtime = active;
    if (!runtime) return;
    observability?.warn?.(
      "No workspace is listed to run on the Postgres orchestrator and it owns no work: stopping it in this process",
      { surface: "postgres_orchestrator", role: input.role },
    );
    resetActivated();
    for (const target of runTargets) await target.stopInner();
    for (const entry of activationStarts) {
      const started = entry.started;
      delete entry.started;
      await started
        ?.close()
        .catch((error: unknown) =>
          observability?.warn?.(
            `Postgres orchestrator job lanes did not close cleanly: ${describeOrchestratorError(error)}`,
            { surface: "postgres_orchestrator", role: input.role },
          ),
        );
    }
    active = undefined;
    activatedBy = undefined;
    await runtime.close();
  };

  const checkOwnedWork = async () => {
    const owned = await orchestratorPostgresOwnedWork(db);
    ownedWork = owned;
    emitPostgresOwnedWork(observability, owned);
    if (orchestratorPostgresOwnedTotal(owned) > 0) {
      const report = observability?.error
        ? observability.error.bind(observability)
        : observability?.warn?.bind(observability);
      report?.(
        `OPENGENI_ORCHESTRATOR_DRAIN=false but the Postgres orchestrator still owns open work (${ownedWorkText(owned)}); it will not run until a process drains it (set OPENGENI_ORCHESTRATOR_DRAIN=auto)`,
        {
          surface: "postgres_orchestrator",
          sessions: String(owned.sessions),
          dispatches: String(owned.dispatches),
          schedules: String(owned.schedules),
          jobs: String(owned.jobs),
        },
      );
    }
  };

  const recheck = async () => {
    if (closed || activating) return;
    if (active) {
      if (activatedBy === "workspaces") {
        activating = (async () => {
          try {
            const activation = await orchestratorEngineActivation(db);
            consecutiveFailures = 0;
            if (activation.marker) activatedBy = "marker";
            else if (
              !activation.workspaces &&
              orchestratorPostgresOwnedTotal(await orchestratorPostgresOwnedWork(db)) === 0
            ) {
              await deactivate();
            }
          } catch (error) {
            reportFailure("workspace list check", error);
          }
        })().finally(() => {
          activating = null;
        });
        await activating;
        if (!active) return;
      }
      if (activationStarts.some((entry) => !entry.started)) {
        activating = runActivationStarts().finally(() => {
          activating = null;
        });
        await activating;
      }
      return;
    }
    let activation = { marker: false, workspaces: false };
    try {
      if (mode === "marker") {
        activation = await orchestratorEngineActivation(db);
      } else {
        await checkOwnedWork();
      }
      consecutiveFailures = 0;
    } catch (error) {
      reportFailure(
        mode === "marker" ? "cutover marker check" : "Postgres-owned work check",
        error,
      );
      return;
    }
    if (activation.marker) await activate("marker");
    else if (activation.workspaces) await activate("workspaces");
  };
  if (mode === "drain_disabled") await recheck();
  else if (options.activateNow) await activate("workspaces");
  const timer = setInterval(() => void recheck(), recheckMs);
  timer.unref?.();

  const turnQueue = turnTaskQueue(settings.temporalTaskQueue);
  const worker: OrchestratorWorkerHook = {
    get engines() {
      return active?.engines ?? engines;
    },
    dormant: true,
    turnQueueIdentity: { temporalNamespace: settings.temporalNamespace, taskQueue: turnQueue },
    inertConnection: inertTemporalConnection(),
    temporalWorkerConnected: () => {
      temporalWorkerConnected = true;
      active?.worker.temporalWorkerConnected?.();
    },
    fenceTemporalActivities: (activities) => {
      if (mode !== "marker") return activities;
      // Fenced by the engine running now (it can stop and start again).
      const fenced = new WeakMap<OrchestratorWorkerRuntime, typeof activities>();
      return lazilyFencedTemporalSessionActivities(activities, () => {
        const runtime = active;
        if (!runtime) return undefined;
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
              inner = undefined;
              innerRun = undefined;
            }
          } finally {
            runTargets.delete(target);
          }
        },
        shutdown: stop,
        requestDrain: stop,
        inFlightActivities: () => inner?.inFlightActivities?.() ?? 0,
      };
    },
  };

  return {
    get engines() {
      return active?.engines ?? engines;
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
        const runtime = active;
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
      if (active) return await active.check();
      if (mode === "drain_disabled" && ownedWork && orchestratorPostgresOwnedTotal(ownedWork) > 0) {
        throw new Error(
          `OPENGENI_ORCHESTRATOR_DRAIN=false but the Postgres orchestrator owns open work (${ownedWorkText(ownedWork)})`,
        );
      }
    },
    primaryFor: (workspaceId) => active?.primaryFor(workspaceId) ?? engines.primary,
    ...(mode === "marker"
      ? {
          onActivated: (start: () => Promise<{ close: () => Promise<void> }>) => {
            if (closed) return;
            activationStarts.push({ start });
            if (active && !activating) {
              activating = runActivationStarts().finally(() => {
                activating = null;
              });
            }
          },
        }
      : {}),
    close: async () => {
      closed = true;
      clearInterval(timer);
      await activating?.catch(() => undefined);
      // The worker's job lanes and schedules first, then the engine.
      for (const entry of activationStarts.splice(0).reverse()) {
        await entry.started
          ?.close()
          .catch((error: unknown) =>
            observability?.warn?.(
              `Postgres orchestrator job lanes did not close cleanly: ${describeOrchestratorError(error)}`,
              { surface: "postgres_orchestrator", role: input.role },
            ),
          );
      }
      await active?.close();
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
 * The worker's "temporal" readiness entry: unchanged without the Postgres
 * engine; with it, the coordinator or runner must be healthy too, and the
 * Temporal check runs only when Temporal does.
 */
export function withOrchestratorReadiness<C>(
  runtime: OrchestratorWorkerRuntime | undefined,
  connection: C,
  temporalCheck: (connection: C) => () => Promise<void>,
): () => Promise<void> {
  if (!runtime) return temporalCheck(connection);
  if (runtime.worker.dormant) {
    // Exactly the Temporal check, plus the engine's once it started in place
    // (or the DRAIN=false owned-work check).
    const temporal = temporalCheck(connection);
    return async () => {
      await temporal();
      await runtime.check();
    };
  }
  const temporal = runtime.engines.temporal ? temporalCheck(connection) : undefined;
  return async () => {
    await temporal?.();
    await runtime.check();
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
  if (!runtime || runtime.worker.dormant) {
    return { temporal: withOrchestratorReadiness(runtime, connection, temporalCheck) };
  }
  return {
    ...(runtime.engines.temporal ? { temporal: temporalCheck(connection) } : {}),
    orchestrator: async () => await runtime.check(),
  };
}

/**
 * A transitional process could not reach Temporal: name the drain, so an
 * operator who set OPENGENI_ORCHESTRATOR=postgres sees why Temporal is needed.
 */
export function temporalDrainConnectError(
  settings: Pick<Settings, "temporalHost" | "temporalHostConfigured" | "orchestrator">,
  error: unknown,
): Error {
  const detail = error instanceof Error ? error.message : String(error);
  const host = settings.temporalHostConfigured
    ? `OPENGENI_TEMPORAL_HOST=${settings.temporalHost}`
    : `the built-in Temporal address ${settings.temporalHost} (OPENGENI_TEMPORAL_HOST is not set)`;
  const why =
    settings.orchestrator === "postgres"
      ? "the Temporal drain (OPENGENI_ORCHESTRATOR=postgres with OPENGENI_ORCHESTRATOR_DRAIN=true or auto with a host) needs it to finish the work Temporal still owns; once the drain check is 0, unset OPENGENI_TEMPORAL_HOST"
      : "the Postgres drain needs it while Temporal is primary";
  return new Error(`Cannot reach Temporal at ${host}: ${why}. ${detail}`, { cause: error });
}
