import { Client as TemporalClient, Connection } from "@temporalio/client";
import {
  resolveOrchestratorEngines,
  temporalConnectionOptions,
  type OrchestratorEngines,
  type Settings,
} from "@opengeni/config";
import type { ScheduledTask } from "@opengeni/contracts";
import {
  ScheduledTaskScheduleRejectedError,
  ScheduledTaskScheduleUnavailableError,
  type DocumentIndexClient,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  bindOrchestratorHintCounters,
  createOrchestratorSessionRouter,
  createOrchestratorWorkspaceRouting,
  createTemporalSessionSignalPort,
  deregisterOrchestratorProcess,
  describeOrchestratorError,
  notifyOrchestratorWakeOutbox,
  ORCHESTRATOR_ACTIVATION_RECHECK_MS,
  orchestratorCoordinatorStatus,
  orchestratorLogMessage,
  orchestratorDatabaseNowMs,
  orchestratorEngineActivation,
  orchestratorProcess,
  orchestratorStartFence,
  readOrchestratorSessionByWorkflowId,
  recordOrchestratorCutoverMarker,
  repeatOrchestratorCheck,
  reportOrchestratorOverdueWork,
  signalOrchestratorSession,
  startOrchestratorActivation,
  temporalDrainConnectError,
  workspaceRoutedWorkflowStart,
  type OrchestratorObservability,
  type OrchestratorProcess,
  type OrchestratorRoutedStarter,
  type OrchestratorSessionIdentity,
  type OrchestratorWorkspaceRouting,
  type TemporalSessionSignalPort,
} from "@opengeni/orchestrator";
import { markSessionWorkflowWakeDelivered, type Database } from "@opengeni/db";
import type { OrchestratorJobs } from "@opengeni/orchestrator/jobs";
import type { ScheduleClient } from "@temporalio/client";
import type { ScheduledTaskSynchronizer } from "@opengeni/orchestrator/schedules";
import { scheduledTaskRemovalOf } from "../temporal-schedule-cleanup";
import { temporalScheduleWriteFailure } from "../temporal-schedule-sync";
import { createApiNonSessionWorkflowStarts, type ApiWorkflowStarter } from "./workflow-starts";

/**
 * The API's session workflow client when the Postgres orchestrator runs
 * (docs/postgres-orchestrator.md §2.1, §2.3, §2.4, §3). Session signals bump
 * the session's row and wake its coordinator; with both engines they are
 * routed by recorded ownership. Non-session workflows start as pg-boss jobs
 * when Postgres is the primary (Temporal keeps what it already runs), and user
 * schedules go through the orchestrated synchronizer and handover sweep.
 */

/** The Temporal client's schedule writers, for the Postgres orchestrator's schedule handover. */
export type TemporalScheduleWriters = {
  /** Today's Temporal Schedule synchronizer. */
  synchronizer: ScheduledTaskSynchronizer;
  schedule: Pick<ScheduleClient, "getHandle" | "list">;
  withDeadline<T>(deadline: number, work: () => Promise<T>): Promise<T>;
  upsert(task: ScheduledTask, clockRevision: number): Promise<void>;
  remove(temporalScheduleId: string): Promise<void>;
};

/** The shape createTemporalWorkflowClient returns (apps/api/src/index.ts). */
export type ApiWorkflowClientBundle = {
  client: SessionWorkflowClient;
  documentIndexer: DocumentIndexClient;
  startScheduledTaskEventRun: (occurrence: never) => Promise<void>;
  startOrgAgentPublishMove: (input: {
    accountId: string;
    agentId: string;
    operationId: string;
  }) => Promise<void>;
  /** Set by the Temporal client; the Postgres orchestrator's schedule handover uses it. */
  temporalSchedules?: TemporalScheduleWriters;
  /**
   * Set by the Temporal client: its non-session starts of a workspace `held`
   * names are refused (OrchestratorWorkspaceStartsNotReadyError).
   */
  holdWorkspaceStarts?: (held: (workspaceId: string) => boolean) => void;
  close: () => Promise<void>;
};

type LogFields = Record<string, string>;
type Logger = {
  info?: (message: string, fields?: LogFields) => void;
  warn?: (message: string, fields?: LogFields) => void;
  error?: (message: string, fields?: LogFields) => void;
  setGauge?: (input: {
    name: string;
    help?: string;
    labels?: Record<string, string>;
    value: number;
  }) => void;
  incrementCounter?: (input: {
    name: string;
    help?: string;
    labels?: Record<string, string>;
    amount?: number;
  }) => void;
};

/** Seconds since a control process with the Postgres engine last registered (-1: none registered). */
const ORCHESTRATOR_COORDINATOR_SEEN_METRIC = "opengeni_orchestrator_coordinator_seen_seconds";

/** Set by an in-place start: lets its routing acknowledge moves once it serves. */
type OrchestratedApiHandoff = { publish?: () => void };
/** Sessions due for over a minute while no coordinator is alive (alert OpenGeniOrchestratorCoordinatorMissing). */
const ORCHESTRATOR_UNATTENDED_DUE_METRIC = "opengeni_orchestrator_unattended_due_sessions";

/**
 * Temporal only for now: exactly `temporal()`, plus one read every 30 s
 * (startOrchestratorActivation). Once the engine starts in place, every call
 * goes to the orchestrated client built around the lent Temporal bundle.
 */
async function createDormantApiWorkflowClient<B extends ApiWorkflowClientBundle>(
  input: Parameters<typeof createOrchestratorApiWorkflowClient<B>>[0],
  engines: OrchestratorEngines,
  mode: "marker" | "drain_disabled",
  recheckMs: number,
  process: OrchestratorProcess,
  found: {
    marker: boolean;
    workspaceIds: readonly string[];
    heldWorkspaceIds?: readonly string[];
  },
): Promise<B> {
  const temporalBundle = await input.temporal();
  // The started client's routing acknowledges moves only once every call
  // goes through it (awaitPublish): until then this API starts work through
  // the lent bundle, which does not see a move.
  const handoff: OrchestratedApiHandoff = {};
  // DRAIN=false's first check throws when it cannot read (the startup retries
  // this whole client): the bundle opened for this attempt is closed first.
  const activation = await startOrchestratorActivation<B>({
    db: input.db,
    mode,
    recheckMs,
    process,
    listed: found.workspaceIds,
    held: found.heldWorkspaceIds ?? [],
    marker: found.marker,
    where: "this API",
    ...(input.logger ? { observability: input.logger as OrchestratorObservability } : {}),
    // The Temporal bundle is lent and stays this API's: it keeps serving
    // through it if the attempt fails or the engine stops again.
    open: async () =>
      await openOrchestratedApiWorkflowClient<B>(
        input,
        { ...engines, postgres: true },
        recheckMs,
        temporalBundle,
        process,
        handoff,
      ),
    started: () => handoff.publish?.(),
  }).catch(async (error: unknown) => {
    await temporalBundle.close().catch(() => undefined);
    throw error;
  });
  const current = () => activation.active ?? temporalBundle;
  // While the engine is not running here (not started yet, or its start
  // keeps failing), this API's own starts of a held workspace's work (on
  // Postgres, acknowledged to switch there, or moving back) are refused, not
  // sent to Temporal unrouted. A move still waiting for acknowledgement
  // starts on Temporal, tracked.
  // DRAIN=false never starts the engine, so it keeps refusing them.
  temporalBundle.holdWorkspaceStarts?.(
    (workspaceId) => !activation.active && activation.held().has(workspaceId),
  );
  const delegate = <T extends object>(pick: (bundle: B) => T): T =>
    Object.fromEntries(
      Object.entries(pick(temporalBundle) as Record<string, unknown>).map(([key, value]) => [
        key,
        typeof value === "function"
          ? (...args: unknown[]) =>
              (pick(current()) as Record<string, (...callArgs: unknown[]) => unknown>)[key]!(
                ...args,
              )
          : value,
      ]),
    ) as T;
  return {
    ...temporalBundle,
    client: delegate((bundle) => bundle.client),
    documentIndexer: delegate((bundle) => bundle.documentIndexer),
    startScheduledTaskEventRun: (occurrence: never) =>
      current().startScheduledTaskEventRun(occurrence),
    startOrgAgentPublishMove: (move: Parameters<B["startOrgAgentPublishMove"]>[0]) =>
      current().startOrgAgentPublishMove(move),
    close: async () => {
      await activation.close();
      // The orchestrated client never owns the lent Temporal bundle.
      await activation.active?.close();
      await temporalBundle.close();
      await deregisterOrchestratorProcess(input.db, process).catch(() => undefined);
    },
  } as B;
}

/**
 * While the Postgres engine owns sessions on this queue: report how long ago
 * a session coordinator was last seen, and log loudly while due sessions wait
 * and none is alive (for example OPENGENI_ORCHESTRATOR=postgres set on the
 * API only).
 */
function startCoordinatorLivenessWatch(input: {
  db: Database;
  taskQueue: string;
  logger?: Logger;
  everyMs: number;
}): () => Promise<void> {
  const stop = repeatOrchestratorCheck(async () => {
    try {
      const status = await orchestratorCoordinatorStatus(input.db, {
        taskQueue: input.taskQueue,
        parked: false,
      });
      input.logger?.setGauge?.({
        name: ORCHESTRATOR_COORDINATOR_SEEN_METRIC,
        help: "Seconds since a control process running the Postgres orchestrator last registered (-1: none registered).",
        labels: { task_queue: input.taskQueue },
        value: status.coordinatorSeenAgeMs === null ? -1 : status.coordinatorSeenAgeMs / 1000,
      });
      const coordinatorAlive =
        status.coordinatorSeenAgeMs !== null && status.coordinatorSeenAgeMs < 90_000;
      const unattended =
        status.dueSessions > 0 && (status.oldestDueAgeMs ?? 0) > 60_000 && !coordinatorAlive;
      input.logger?.setGauge?.({
        name: ORCHESTRATOR_UNATTENDED_DUE_METRIC,
        help: "Postgres orchestrator sessions due for over a minute while no control process runs the engine (0 while one does).",
        labels: { task_queue: input.taskQueue },
        value: unattended ? status.dueSessions : 0,
      });
      if (unattended) {
        input.logger?.error?.(
          orchestratorLogMessage(
            "Postgres orchestrator sessions are due but no session coordinator is alive: check that control workers run this release with OPENGENI_ORCHESTRATOR_DRAIN=auto (or OPENGENI_ORCHESTRATOR=postgres).",
            {
              dueSessions: status.dueSessions,
              oldestDueSeconds: Math.round((status.oldestDueAgeMs ?? 0) / 1000),
              coordinatorSeenSeconds:
                status.coordinatorSeenAgeMs === null
                  ? "never"
                  : Math.round(status.coordinatorSeenAgeMs / 1000),
            },
          ),
          { surface: "postgres_orchestrator" },
        );
      }
      // Schedules and jobs the Postgres engine owns that no process runs
      // (for example the API flipped while no worker runs the engine).
      await reportOrchestratorOverdueWork(
        input.db,
        input.logger as OrchestratorObservability | undefined,
      );
    } catch (error) {
      input.logger?.warn?.(
        `Postgres orchestrator liveness check failed: ${describeOrchestratorError(error)}`,
        { surface: "postgres_orchestrator" },
      );
    }
  }, input.everyMs);
  return async () => stop();
}

/**
 * The API's workflow client. With the default settings this is exactly
 * `temporal()`; otherwise the session methods go to the Postgres engine (or
 * the router), non-session starts go to the primary engine (pg-boss jobs or
 * Temporal), and user schedules to the orchestrated synchronizer.
 */
export async function createOrchestratorApiWorkflowClient<
  B extends ApiWorkflowClientBundle,
>(input: {
  settings: Settings;
  db: Database;
  temporal: () => Promise<B>;
  logger?: Logger;
  /** Engines to compose (tests); defaults to the settings and the cutover marker. */
  engines?: OrchestratorEngines;
  /** Schedule handover sweep cadence; 0 runs no sweep (tests). */
  handoverSweepIntervalMs?: number;
  /**
   * Marker re-read and liveness cadence; defaults to 30 s. 0 keeps a
   * Temporal-only API exactly `temporal()` with no re-read (tests).
   */
  recheckMs?: number;
}): Promise<B> {
  const { settings, db } = input;
  // The cutover marker check, which is also the liveness check cadence.
  const recheckMs = input.recheckMs ?? ORCHESTRATOR_ACTIVATION_RECHECK_MS;
  // Registered while it runs, so moves to Postgres wait for it (§3.1).
  const process = orchestratorProcess(settings, "api");
  let engines = input.engines ?? resolveOrchestratorEngines(settings);
  let found = { marker: false, workspaceIds: [] as string[], heldWorkspaceIds: [] as string[] };
  if (!input.engines && !engines.postgres && engines.postgresDrainNeedsMarker) {
    // One statement, as the marker read was: registers, and reads the marker
    // and the listed workspaces. Either starts the engine at once in place,
    // as in a running API, so it stops again after marker clear (§3).
    found = await orchestratorEngineActivation(db, {
      ...(recheckMs > 0 ? { process } : {}),
      warn: (message) => input.logger?.warn?.(message, { surface: "postgres_orchestrator" }),
    });
    // Without re-reads (tests) the marker starts it for good.
    if (found.marker && recheckMs <= 0) engines = { ...engines, postgres: true };
  }
  if (!engines.postgres) {
    const mode = engines.postgresDrainNeedsMarker
      ? "marker"
      : settings.orchestratorDrain === "false"
        ? "drain_disabled"
        : undefined;
    if (recheckMs <= 0 || !mode) return await input.temporal();
    return await createDormantApiWorkflowClient(input, engines, mode, recheckMs, process, found);
  }
  const client = await openOrchestratedApiWorkflowClient(
    input,
    engines,
    recheckMs,
    undefined,
    process,
  );
  const close = client.close.bind(client);
  return {
    ...client,
    close: async () => {
      await close();
      await deregisterOrchestratorProcess(db, process).catch(() => undefined);
    },
  };
}

/**
 * The orchestrated client for engines that include Postgres. With a
 * `borrowedTemporal` bundle (an API that started Temporal-only and saw the
 * cutover marker or a listed workspace), the bundle stays its lender's:
 * neither a failed attempt nor closing the composed client closes it.
 * With `handoff`, its routing acknowledges no move until `handoff.publish()`.
 */
async function openOrchestratedApiWorkflowClient<B extends ApiWorkflowClientBundle>(
  input: Parameters<typeof createOrchestratorApiWorkflowClient<B>>[0],
  engines: OrchestratorEngines,
  recheckMs: number,
  borrowedTemporal?: B,
  process?: OrchestratorProcess,
  handoff?: OrchestratedApiHandoff,
): Promise<B> {
  const { settings, db } = input;
  // Before anything is routed to Postgres: Temporal-primary processes that
  // re-read the marker start their Postgres engine (fence and drain).
  if (engines.primary === "postgres") await recordOrchestratorCutoverMarker(db);

  const temporalBundle =
    borrowedTemporal ??
    (engines.temporal
      ? await input.temporal().catch((error: unknown) => {
          throw engines.primary === "postgres" ? temporalDrainConnectError(settings, error) : error;
        })
      : undefined);
  const ownsTemporalBundle = borrowedTemporal === undefined;
  let connection: Connection | undefined;
  let port: TemporalSessionSignalPort | undefined;
  let temporalWorkflow: ApiWorkflowStarter | undefined;
  const closers: Array<() => Promise<void>> = [];
  const closeAll = async () => {
    // Newest first: sweep, jobs, then the Temporal client and connection.
    for (const closeOne of closers.splice(0).reverse()) await closeOne().catch(() => undefined);
  };
  if (temporalBundle) {
    closers.push(async () => {
      if (ownsTemporalBundle) await temporalBundle.close();
    });
  }
  if (input.logger) {
    const unbind = bindOrchestratorHintCounters(input.logger);
    closers.push(async () => unbind());
  }
  let jobs: Awaited<ReturnType<typeof import("./postgres-jobs").openApiPostgresJobs>>;
  let schedules: { synchronizer: ScheduledTaskSynchronizer; close: () => Promise<void> };
  let routing: OrchestratorWorkspaceRouting;
  try {
    if (engines.temporal) {
      connection = await Connection.connect(temporalConnectionOptions(settings));
      const opened = connection;
      closers.push(() => opened.close());
      const temporalClient = new TemporalClient({
        connection,
        namespace: settings.temporalNamespace,
      });
      port = createTemporalSessionSignalPort(temporalClient);
      temporalWorkflow = temporalClient.workflow;
    }
    // Which engine each workspace's new work goes to (§3.1); with a Postgres
    // primary everything goes to Postgres and nothing is read.
    routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: engines.primary,
      ...(process ? { process } : {}),
      ...(input.logger ? { observability: routingLogger(input.logger) } : {}),
      ...(handoff ? { awaitPublish: true } : {}),
    });
    const openedRouting = routing;
    if (handoff) handoff.publish = () => void openedRouting.publish?.();
    closers.push(async () => openedRouting.close());
    const { openApiPostgresJobs } = await import("./postgres-jobs");
    jobs = await openApiPostgresJobs({
      settings,
      db,
      ...(input.logger ? { logger: scheduleLogger(input.logger) } : {}),
    });
    const openedJobs = jobs;
    closers.push(() => openedJobs.close());
    schedules = await openOrchestratedSchedules({
      engines,
      db,
      jobs: jobs.jobs,
      temporal: temporalBundle?.temporalSchedules,
      routing,
      ...(input.logger ? { logger: scheduleLogger(input.logger) } : {}),
      ...(input.handoverSweepIntervalMs !== undefined
        ? { sweepIntervalMs: input.handoverSweepIntervalMs }
        : {}),
    });
    const openedSchedules = schedules;
    closers.push(() => openedSchedules.close());
    if (recheckMs > 0) {
      closers.push(
        startCoordinatorLivenessWatch({
          db,
          taskQueue: settings.temporalTaskQueue,
          ...(input.logger ? { logger: input.logger } : {}),
          everyMs: recheckMs,
        }),
      );
    }
  } catch (error) {
    await closeAll();
    throw error;
  }
  const router = createOrchestratorSessionRouter({
    db,
    engines,
    primaryFor: routing.primaryFor,
    ...(port ? { temporal: port } : {}),
  });
  const target = (value: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    workflowId: string;
  }): OrchestratorSessionIdentity => ({ ...value, taskQueue: settings.temporalTaskQueue });
  const markDelivered = (value: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    workflowId: string;
    wakeRevision: number;
  }) =>
    markSessionWorkflowWakeDelivered(db, {
      accountId: value.accountId,
      workspaceId: value.workspaceId,
      sessionId: value.sessionId,
      temporalWorkflowId: value.workflowId,
      wakeRevision: value.wakeRevision,
    });

  const base = temporalBundle?.client;
  const sessionMethods: Pick<
    SessionWorkflowClient,
    | "signalUserMessage"
    | "wakeSessionWorkflow"
    | "requestSessionWorkflowWakeDispatch"
    | "signalCodexCapacity"
    | "signalApprovalDecision"
  > = {
    // Signal only, as with Temporal: the session's loop must already exist.
    signalUserMessage: async ({ sessionId, eventId, workflowId }) => {
      const row = await readOrchestratorSessionByWorkflowId(db, workflowId);
      if (row?.backend === "postgres" && row.accountId) {
        const delivered = await signalOrchestratorSession(db, {
          sessionId: row.sessionId,
          accountId: row.accountId,
          workspaceId: row.workspaceId,
          workflowId,
          taskQueue: row.taskQueue,
          kind: "userMessage",
          start: false,
        });
        if (delivered.delivered) return;
      }
      if (base) return await base.signalUserMessage({ sessionId, eventId, workflowId });
      throw new Error(`no session loop for workflow ${workflowId}`);
    },
    wakeSessionWorkflow: async (wake) => {
      await router.deliver(target(wake), {
        kind: wake.interruptionRequested ? "sessionControl" : "queueChanged",
      });
      wake.onSignalAccepted?.();
      return await markDelivered(wake);
    },
    requestSessionWorkflowWakeDispatch: async () => {
      // The primary engine drains the outbox: the coordinator's pump, or the
      // Temporal dispatcher workflow (whose worker routes every wake).
      if (engines.primary === "postgres" || !base) await notifyOrchestratorWakeOutbox(db);
      else await base.requestSessionWorkflowWakeDispatch();
    },
    signalCodexCapacity: async (capacity) => {
      await router.deliver(target(capacity), {
        kind: "codexCapacityChanged",
        wakeRevision: capacity.wakeRevision,
      });
      await markDelivered({ ...capacity, wakeRevision: capacity.workflowWakeRevision });
    },
    signalApprovalDecision: async (decision) => {
      await router.deliver(target(decision), {
        kind: "approvalDecision",
        eventId: decision.eventId,
      });
      await markDelivered({ ...decision, wakeRevision: decision.workflowWakeRevision });
    },
  };

  // New non-session work starts on the primary; with Temporal the primary,
  // work of a workspace listed to run on Postgres starts there (§3.1) and the
  // Postgres engine otherwise only drains (its workers finish its jobs).
  const starts =
    engines.primary === "postgres" || !temporalBundle
      ? jobs.starts
      : temporalWorkflow
        ? createApiNonSessionWorkflowStarts({
            settings,
            db,
            workflow: workspaceRoutedStarter(db, routing, temporalWorkflow, jobs),
          })
        : temporalBundle;
  const openSchedules = schedules;
  const openJobs = jobs;
  const client: SessionWorkflowClient = {
    ...base,
    ...(starts === temporalBundle ? {} : (starts as typeof jobs.starts).client),
    ...sessionMethods,
    syncScheduledTask: async ({ task, onFailure }) =>
      await openSchedules.synchronizer.sync(task, onFailure),
    deleteScheduledTaskSchedule: async (removal) =>
      await openSchedules.synchronizer.remove(
        removal.temporalScheduleId,
        scheduledTaskRemovalOf(removal),
      ),
    check: async () => {
      await Promise.all([
        base?.check ? base.check() : orchestratorDatabaseNowMs(db),
        openJobs.check(),
      ]);
    },
    orchestratorCheck: async () => {
      await Promise.all([orchestratorDatabaseNowMs(db), openJobs.check()]);
    },
    ...(base?.check ? { temporalCheck: base.check.bind(base) } : { temporalCheck: undefined }),
  } as SessionWorkflowClient;
  return {
    ...temporalBundle,
    client,
    documentIndexer: starts.documentIndexer,
    startScheduledTaskEventRun: starts.startScheduledTaskEventRun,
    startOrgAgentPublishMove: starts.startOrgAgentPublishMove,
    close: closeAll,
  } as ApiWorkflowClientBundle as B;
}

/** Adapts the API logger to the Console-shaped logger the schedule modules take. */
function scheduleLogger(logger: Logger): Pick<Console, "info" | "warn" | "error"> {
  const level =
    (name: "info" | "warn" | "error") =>
    (message?: unknown, fields?: unknown): void =>
      logger[name]?.(String(message), fields as LogFields | undefined);
  return { info: level("info"), warn: level("warn"), error: level("error") };
}

/** Adapts the API logger to the engine's observability (messages only). */
function routingLogger(logger: Logger): OrchestratorObservability {
  return {
    info: (message: string) => logger.info?.(message, { surface: "postgres_orchestrator" }),
    warn: (message: string) => logger.warn?.(message, { surface: "postgres_orchestrator" }),
  } as OrchestratorObservability;
}

/**
 * Starts on the engine the workspace runs on (workspaceRoutedWorkflowStart);
 * starts of a listed workspace's workflow id run one at a time across the
 * switch (orchestratorStartFence). Signal-with-start and handles stay on Temporal.
 */
function workspaceRoutedStarter(
  db: Database,
  routing: OrchestratorWorkspaceRouting,
  temporal: ApiWorkflowStarter,
  postgres: {
    workflow: ApiWorkflowStarter;
    scopedWorkflow(tx: Database): { workflow: ApiWorkflowStarter; afterCommit(): void };
  },
): ApiWorkflowStarter {
  return {
    start: workspaceRoutedWorkflowStart({
      primaryFor: routing.primaryFor,
      temporal: temporal as unknown as OrchestratorRoutedStarter,
      postgres: postgres.workflow as unknown as OrchestratorRoutedStarter,
      fence: orchestratorStartFence({
        db,
        listed: routing.listed,
        postgres: (tx) =>
          postgres.scopedWorkflow(tx) as unknown as {
            workflow: OrchestratorRoutedStarter;
            afterCommit(): void;
          },
      }),
    }) as unknown as ApiWorkflowStarter["start"],
    signalWithStart: temporal.signalWithStart.bind(temporal),
    getHandle: temporal.getHandle.bind(temporal),
  };
}

/**
 * How a failed orchestrated schedule write reaches the scheduled-task
 * lifecycle: a pending handover or an unreachable Temporal keeps the saved
 * write and reconciles it; a Temporal limit refusal undoes it and tells the
 * caller; a schedule the Postgres engine can't compute is rejected (as
 * Temporal's INVALID_ARGUMENT is); anything else is reported as it is.
 */
export function orchestratedScheduleWriteFailure(
  error: unknown,
  handoverPending: abstract new (...args: never[]) => Error,
  specInvalid?: abstract new (...args: never[]) => Error,
): unknown {
  if (error instanceof handoverPending) return new ScheduledTaskScheduleUnavailableError(error);
  if (specInvalid && error instanceof specInvalid)
    return new ScheduledTaskScheduleRejectedError(error, { scheduleUnbuildable: true });
  return temporalScheduleWriteFailure(error);
}

/** The orchestrated schedule synchronizer and the handover sweep, loaded only with the Postgres engine. */
async function openOrchestratedSchedules(input: {
  engines: OrchestratorEngines;
  db: Database;
  jobs: OrchestratorJobs;
  temporal: TemporalScheduleWriters | undefined;
  routing: OrchestratorWorkspaceRouting;
  logger?: Pick<Console, "info" | "warn" | "error">;
  sweepIntervalMs?: number;
}): Promise<{ synchronizer: ScheduledTaskSynchronizer; close: () => Promise<void> }> {
  const schedules = await import("@opengeni/orchestrator/schedules");
  const { createScheduledTaskSynchronizer, createTemporalSchedulePort } = schedules;
  const port =
    input.engines.temporal && input.temporal ? createTemporalSchedulePort(input.temporal) : null;
  const synchronizer = createScheduledTaskSynchronizer({
    engines: input.engines,
    temporalSynchronizer: input.temporal?.synchronizer ?? unavailableTemporalSynchronizer,
    db: input.db,
    jobs: input.jobs,
    temporal: port,
    primaryFor: input.routing.primaryFor,
    ...(input.logger ? { logger: input.logger } : {}),
    schedulerError: (error) =>
      orchestratedScheduleWriteFailure(
        error,
        schedules.ScheduledTaskHandoverPendingError,
        schedules.ScheduledTaskScheduleSpecInvalidError,
      ),
  });
  const sweep =
    input.sweepIntervalMs === 0
      ? undefined
      : schedules.startScheduledTaskHandoverSweep({
          db: input.db,
          jobs: input.jobs,
          temporal: port,
          primary: input.engines.primary,
          workspaces: input.routing,
          ...(input.logger ? { logger: input.logger } : {}),
          ...(input.sweepIntervalMs !== undefined ? { intervalMs: input.sweepIntervalMs } : {}),
        });
  return { synchronizer, close: async () => await sweep?.close() };
}

const unavailableTemporalSynchronizer: ScheduledTaskSynchronizer = {
  sync: async () => {
    throw new Error("No Temporal engine is configured for this schedule");
  },
  remove: async () => undefined,
};
