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
  createOrchestratorNotificationSource,
  databaseListenConnectionFor,
  orchestratorCutoverMarkerExists,
  orchestratorTemporalDrainCounts,
  recordOrchestratorCutoverMarker,
  recordOrchestratorTemporalEngineSeen,
  type Database,
  type OrchestratorNotificationSource,
} from "@opengeni/db";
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
import { PostgresSessionCoordinator } from "./coordinator";
import {
  createTemporalSessionSignalPort,
  fenceTemporalSessionActivities,
  startOrchestratorMigrationSweep,
} from "./cutover";
import type { OrchestratorObservability } from "./metrics";
import { createOrchestratorSessionSignals } from "./signaler";

/** Cadence of the transitional processes' liveness record and drain gauge. */
const TEMPORAL_ENGINE_SEEN_EVERY_MS = 30_000;
/** Temporal's heartbeat timeout for session turns (workflows/session.ts). */
const TEMPORAL_TURN_HEARTBEAT_TIMEOUT_MS = 2 * 60_000;
export const ORCHESTRATOR_TEMPORAL_OWNED_SESSIONS_METRIC =
  "opengeni_orchestrator_temporal_owned_sessions";
import { fixedTurnAdmission, PostgresTurnRunner, type TurnAdmissionPort } from "./turn-runner";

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
  close(): Promise<void>;
};

/**
 * Engines this process runs. With the default settings that is Temporal
 * only, decided after at most one read of the cutover marker (rollback keeps
 * the Postgres engine draining what it owns). A failed read keeps Temporal
 * only, so the default path never fails on the new table.
 */
export async function resolveOrchestratorEnginesForProcess(
  settings: Settings,
  db: Database,
  observability?: OrchestratorObservability,
): Promise<OrchestratorEngines> {
  const engines = resolveOrchestratorEngines(settings);
  if (engines.postgres || !engines.postgresDrainNeedsMarker) return engines;
  try {
    return (await orchestratorCutoverMarkerExists(db)) ? { ...engines, postgres: true } : engines;
  } catch (error) {
    observability?.warn?.("Postgres orchestrator cutover marker could not be read", {
      surface: "postgres_orchestrator",
      error: error instanceof Error ? error.message : String(error),
    });
    return engines;
  }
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

/**
 * The worker process's single entry point into the Postgres orchestrator.
 * Returns undefined when this process runs only Temporal, in which case the
 * caller keeps its exact pre-orchestrator code path.
 */
export async function createOrchestratorWorkerRuntime(input: {
  role: OrchestratorWorkerRole;
  settings: Settings;
  db: Database;
  observability?: OrchestratorObservability;
  shutdownTiming?: WorkerShutdownTiming;
}): Promise<OrchestratorWorkerRuntime | undefined> {
  const { role, settings, db, observability } = input;
  const engines = await resolveOrchestratorEnginesForProcess(settings, db, observability);
  if (!engines.postgres) return undefined;
  const transitional = engines.temporal;
  if (role === "control") {
    const marker = await recordOrchestratorCutoverMarker(db);
    if (engines.primary === "postgres" && (!marker.existed || !marker.temporalEngineSeen)) {
      // The drain phase (OPENGENI_ORCHESTRATOR_DRAIN=true with Temporal still
      // primary) did not run on this database first. Temporal-primary
      // processes started before the marker existed do not fence, so while
      // any of them still runs it can keep Temporal session runs going next
      // to this engine. That cannot be detected from here.
      observability?.warn?.(
        "Postgres orchestrator became primary without the drain phase: roll out OPENGENI_ORCHESTRATOR_DRAIN=true with Temporal primary everywhere before OPENGENI_ORCHESTRATOR=postgres (docs/postgres-orchestrator.md §3). Until every older Temporal-primary process is gone, a session can run on both engines.",
        {
          surface: "postgres_orchestrator",
          markerExisted: marker.existed,
          temporalEngineSeen: marker.temporalEngineSeen,
        },
      );
    }
  }
  // Transitional processes record that the Temporal engine still runs, so
  // Postgres-only processes know when no Temporal turn can be running.
  const background: Array<ReturnType<typeof setInterval>> = [];
  if (transitional) {
    const seen = () =>
      void recordOrchestratorTemporalEngineSeen(db).catch((error: unknown) => {
        observability?.warn?.("Postgres orchestrator could not record the Temporal engine", {
          surface: "postgres_orchestrator",
          error: error instanceof Error ? error.message : String(error),
        });
      });
    await recordOrchestratorTemporalEngineSeen(db).catch(() => undefined);
    const timer = setInterval(seen, TEMPORAL_ENGINE_SEEN_EVERY_MS);
    timer.unref?.();
    background.push(timer);
  }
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
      await notifications?.close();
      throw error;
    }
  }
  const port = temporalClient ? createTemporalSessionSignalPort(temporalClient) : undefined;

  // The drain check's gauge (docs/postgres-orchestrator.md §3): Temporal is
  // removable once every state reads 0.
  if (role === "control" && temporalClient && observability?.setGauge) {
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
      } catch (error) {
        observability.warn?.("Postgres orchestrator drain check failed", {
          surface: "postgres_orchestrator",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    void drainGauge();
    const timer = setInterval(() => void drainGauge(), TEMPORAL_ENGINE_SEEN_EVERY_MS);
    timer.unref?.();
    background.push(timer);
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
          taskQueue: baseQueue,
          turnTaskQueue: turnQueue,
          activities,
          ...(notifications ? { notifications } : {}),
          ...(observability ? { observability } : {}),
          turnLeaseMs: settings.orchestratorTurnLeaseMs,
          // The Temporal dispatcher workflow delivers the outbox while
          // Temporal is primary.
          wakeOutboxPump: engines.primary === "postgres",
        });
        health = () => coordinator.health();
        return {
          run: async () => {
            coordinator.start();
            const sweep =
              temporalClient && port
                ? startOrchestratorMigrationSweep({
                    db,
                    primary: engines.primary,
                    temporal: temporalClient,
                    port,
                    taskQueue: baseQueue,
                    ...(observability ? { observability } : {}),
                  })
                : undefined;
            await stopped;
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
    close: async () => {
      for (const timer of background) clearInterval(timer);
      await Promise.allSettled([notifications?.close(), temporalConnection?.close()]);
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
  const temporal = runtime.engines.temporal ? temporalCheck(connection) : undefined;
  return async () => {
    await temporal?.();
    await runtime.check();
  };
}
