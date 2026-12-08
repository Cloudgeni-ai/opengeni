import { Client as TemporalClient, Connection, WorkflowNotFoundError } from "@temporalio/client";
import {
  resolveOrchestratorEngines,
  temporalConnectionOptions,
  type OrchestratorEngines,
  type Settings,
} from "@opengeni/config";
import type { ScheduledTask } from "@opengeni/contracts";
import {
  ScheduledTaskScheduleUnavailableError,
  type DocumentIndexClient,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  bindOrchestratorHintCounters,
  createOrchestratorSessionRouter,
  createOrchestratorWorkspaceRouting,
  describeOrchestratorError,
  notifyOrchestratorWakeOutbox,
  orchestratorCoordinatorStatus,
  orchestratorCutoverMarkerExists,
  orchestratorDatabaseNowMs,
  orchestratorEngineActivation,
  orchestratorPostgresOverdueWork,
  orchestratorPostgresOwnedTotal,
  orchestratorPostgresOwnedWork,
  readOrchestratorSessionByWorkflowId,
  recordOrchestratorCutoverMarker,
  signalOrchestratorSession,
  temporalSignalArgs,
  type OrchestratorObservability,
  type OrchestratorSessionIdentity,
  type OrchestratorWorkspaceRouting,
  type TemporalSessionSignalPort,
} from "@opengeni/orchestrator";
import { markSessionWorkflowWakeDelivered, type Database } from "@opengeni/db";
import type { OrchestratorJobs } from "@opengeni/orchestrator/jobs";
import type { ScheduleClient } from "@temporalio/client";
import type { ScheduledTaskSynchronizer } from "@opengeni/orchestrator/schedules";
import { scheduledTaskRemovalOf } from "../temporal-schedule-cleanup";
import { isTemporalUnavailableError } from "../temporal-schedule-sync";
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
  upsert(task: ScheduledTask): Promise<void>;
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

/** How often a Temporal-only API re-reads the cutover marker (and the liveness check cadence). */
export const API_ORCHESTRATOR_RECHECK_MS = 30_000;
/** Seconds since a Postgres session coordinator last reported (-1: never). */
export const ORCHESTRATOR_COORDINATOR_SEEN_METRIC =
  "opengeni_orchestrator_coordinator_seen_seconds";
/** Postgres-owned schedules and jobs overdue by more than five minutes (same name as the worker's). */
export const API_ORCHESTRATOR_OVERDUE_WORK_METRIC = "opengeni_orchestrator_postgres_overdue_work";
const API_ORCHESTRATOR_OVERDUE_GRACE_MS = 5 * 60_000;

/**
 * Engines this API runs at startup: with default settings one marker read.
 * Only a missing table reads as "no marker"; other failures are thrown into
 * the startup retry.
 */
export async function resolveApiOrchestratorEngines(
  settings: Settings,
  db: Database,
  _logger?: Logger,
): Promise<OrchestratorEngines> {
  const engines = resolveOrchestratorEngines(settings);
  if (engines.postgres || !engines.postgresDrainNeedsMarker) return engines;
  return (await orchestratorCutoverMarkerExists(db)) ? { ...engines, postgres: true } : engines;
}

/**
 * Temporal only for now: exactly `temporal()`, plus one read every 30 s.
 * Mode `marker` re-reads the cutover marker and the workspace list and, once
 * the marker exists or a workspace is listed to run on Postgres, routes
 * through the orchestrated client built in place. Started for listed
 * workspaces only, that client is closed again once the list is empty and
 * Postgres owns nothing (docs/postgres-orchestrator.md §3.1). Mode
 * `drain_disabled` (OPENGENI_ORCHESTRATOR_DRAIN=false) logs an error while
 * Postgres still owns open work.
 */
async function createDormantApiWorkflowClient<B extends ApiWorkflowClientBundle>(
  input: Parameters<typeof createOrchestratorApiWorkflowClient<B>>[0],
  engines: OrchestratorEngines,
  mode: "marker" | "drain_disabled",
  recheckMs: number,
  options: { activateNow?: boolean } = {},
): Promise<B> {
  const { db, logger } = input;
  const temporalBundle = await input.temporal();
  let active: B | undefined;
  let activatedBy: "marker" | "workspaces" | undefined;
  let activating: Promise<void> | null = null;
  let closed = false;
  let consecutiveFailures = 0;
  // The first failure of a check is expected in one window (the migration
  // created the orchestrator tables before role provisioning granted them,
  // SQLSTATE 42501) or is transient: info, then a warning if it persists.
  const reportFailure = (what: string, error: unknown) => {
    consecutiveFailures += 1;
    const message = `Postgres orchestrator ${what} failed (${consecutiveFailures} in a row; retrying every ${Math.round(recheckMs / 1000)} s): ${describeOrchestratorError(error)}`;
    const fields = { surface: "postgres_orchestrator" };
    if (consecutiveFailures === 1) logger?.info?.(message, fields);
    else logger?.warn?.(message, fields);
  };
  const activate = async (by: "marker" | "workspaces") => {
    activating = (async () => {
      try {
        // The Temporal bundle is lent and stays this API's: it keeps serving
        // through it if the attempt fails or the engine stops again.
        const opened = await openOrchestratedApiWorkflowClient<B>(
          input,
          { ...engines, postgres: true },
          recheckMs,
          temporalBundle,
        );
        if (closed) {
          await opened.close();
          return;
        }
        active = opened;
        activatedBy = by;
        logger?.warn?.(
          by === "marker"
            ? "Postgres orchestrator cutover marker appeared: session signals now follow recorded ownership"
            : "Workspaces are listed to run on the Postgres orchestrator: session signals now follow recorded ownership",
          { surface: "postgres_orchestrator" },
        );
      } catch (error) {
        logger?.warn?.(
          `Postgres orchestrator could not start in this API; retrying on the next check (every ${Math.round(recheckMs / 1000)} s): ${describeOrchestratorError(error)}`,
          { surface: "postgres_orchestrator" },
        );
      } finally {
        activating = null;
      }
    })();
    await activating;
  };
  // Started for listed workspaces only: the marker makes it permanent; an
  // empty list with nothing left on Postgres stops it.
  const recheckWorkspaces = async () => {
    activating = (async () => {
      try {
        const activation = await orchestratorEngineActivation(db);
        consecutiveFailures = 0;
        if (activation.marker) {
          activatedBy = "marker";
          return;
        }
        if (activation.workspaces) return;
        if (orchestratorPostgresOwnedTotal(await orchestratorPostgresOwnedWork(db)) > 0) return;
        const opened = active;
        active = undefined;
        activatedBy = undefined;
        logger?.warn?.(
          "No workspace is listed to run on the Postgres orchestrator and it owns no work: stopping it in this API",
          { surface: "postgres_orchestrator" },
        );
        await opened?.close();
      } catch (error) {
        reportFailure("workspace list check", error);
      } finally {
        activating = null;
      }
    })();
    await activating;
  };
  const recheck = async () => {
    if (closed || activating) return;
    if (active) {
      if (activatedBy === "workspaces") await recheckWorkspaces();
      return;
    }
    let activation = { marker: false, workspaces: false };
    try {
      if (mode === "drain_disabled") {
        const owned = await orchestratorPostgresOwnedWork(db);
        consecutiveFailures = 0;
        if (orchestratorPostgresOwnedTotal(owned) > 0) {
          logger?.error?.(
            `OPENGENI_ORCHESTRATOR_DRAIN=false but the Postgres orchestrator still owns open work (${owned.sessions} sessions, ${owned.dispatches} unprocessed turns, ${owned.schedules} schedules, ${owned.jobs} unfinished jobs); it will not run until a process drains it (set OPENGENI_ORCHESTRATOR_DRAIN=auto)`,
            {
              surface: "postgres_orchestrator",
              sessions: String(owned.sessions),
              dispatches: String(owned.dispatches),
              schedules: String(owned.schedules),
              jobs: String(owned.jobs),
            },
          );
        }
        return;
      }
      activation = await orchestratorEngineActivation(db);
      consecutiveFailures = 0;
    } catch (error) {
      reportFailure(
        mode === "drain_disabled" ? "Postgres-owned work check" : "cutover marker check",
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
  // Every call goes to the orchestrated client while the engine runs, else to Temporal.
  const delegate = <T extends object>(pick: (bundle: B) => T): T =>
    Object.fromEntries(
      Object.entries(pick(temporalBundle) as Record<string, unknown>).map(([key, value]) => [
        key,
        typeof value === "function"
          ? (...args: unknown[]) => {
              const current = pick(active ?? temporalBundle) as Record<
                string,
                (...callArgs: unknown[]) => unknown
              >;
              return current[key]!(...args);
            }
          : value,
      ]),
    ) as T;
  return {
    ...temporalBundle,
    client: delegate((bundle) => bundle.client),
    documentIndexer: delegate((bundle) => bundle.documentIndexer),
    startScheduledTaskEventRun: (occurrence: never) =>
      (active ?? temporalBundle).startScheduledTaskEventRun(occurrence),
    startOrgAgentPublishMove: (move: Parameters<B["startOrgAgentPublishMove"]>[0]) =>
      (active ?? temporalBundle).startOrgAgentPublishMove(move),
    close: async () => {
      closed = true;
      clearInterval(timer);
      await activating?.catch(() => undefined);
      // The orchestrated client never owns the lent Temporal bundle.
      await active?.close();
      await temporalBundle.close();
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
  let running = false;
  const check = async () => {
    if (running) return;
    running = true;
    try {
      const status = await orchestratorCoordinatorStatus(input.db, {
        taskQueue: input.taskQueue,
        parked: false,
      });
      input.logger?.setGauge?.({
        name: ORCHESTRATOR_COORDINATOR_SEEN_METRIC,
        help: "Seconds since a Postgres orchestrator session coordinator last reported (-1: never).",
        labels: { task_queue: input.taskQueue },
        value: status.coordinatorSeenAgeMs === null ? -1 : status.coordinatorSeenAgeMs / 1000,
      });
      const coordinatorAlive =
        status.coordinatorSeenAgeMs !== null && status.coordinatorSeenAgeMs < 90_000;
      if (status.dueSessions > 0 && (status.oldestDueAgeMs ?? 0) > 60_000 && !coordinatorAlive) {
        input.logger?.error?.(
          "Postgres orchestrator sessions are due but no session coordinator is alive: run control workers with the Postgres engine (OPENGENI_ORCHESTRATOR=postgres or OPENGENI_ORCHESTRATOR_DRAIN)",
          {
            surface: "postgres_orchestrator",
            dueSessions: String(status.dueSessions),
            oldestDueSeconds: String(Math.round((status.oldestDueAgeMs ?? 0) / 1000)),
            coordinatorSeenSeconds:
              status.coordinatorSeenAgeMs === null
                ? "never"
                : String(Math.round(status.coordinatorSeenAgeMs / 1000)),
          },
        );
      }
      // Schedules and jobs the Postgres engine owns that no process runs
      // (for example the API flipped while no worker runs the engine).
      const overdue = await orchestratorPostgresOverdueWork(input.db, {
        graceMs: API_ORCHESTRATOR_OVERDUE_GRACE_MS,
      });
      for (const [kind, value] of [
        ["schedules", overdue.schedules],
        ["jobs", overdue.jobs],
      ] as const) {
        input.logger?.setGauge?.({
          name: API_ORCHESTRATOR_OVERDUE_WORK_METRIC,
          help: "Postgres-owned user schedules past their fire time and pg-boss jobs waiting to start, both by more than five minutes (nonzero: no process runs the Postgres engine's schedule tick or job lanes, or they are far behind).",
          labels: { kind },
          value,
        });
      }
      if (overdue.schedules + overdue.jobs > 0) {
        input.logger?.error?.(
          `Postgres orchestrator work is overdue: ${overdue.schedules} Postgres-owned schedule fires (oldest ${Math.round((overdue.oldestScheduleAgeMs ?? 0) / 60_000)} min late), ${overdue.jobs} queued jobs (oldest ${Math.round((overdue.oldestJobAgeMs ?? 0) / 60_000)} min waiting). Run control workers with the Postgres engine (OPENGENI_ORCHESTRATOR=postgres or OPENGENI_ORCHESTRATOR_DRAIN) and check they are not saturated.`,
          { surface: "postgres_orchestrator" },
        );
      }
    } catch (error) {
      input.logger?.warn?.(
        `Postgres orchestrator liveness check failed: ${describeOrchestratorError(error)}`,
        { surface: "postgres_orchestrator" },
      );
    } finally {
      running = false;
    }
  };
  void check();
  const timer = setInterval(() => void check(), input.everyMs);
  timer.unref?.();
  return async () => clearInterval(timer);
}

function temporalSessionPort(client: TemporalClient): TemporalSessionSignalPort {
  return {
    signalWithStart: async (target, signal) => {
      await client.workflow.signalWithStart("sessionWorkflow", {
        taskQueue: target.taskQueue,
        workflowId: target.workflowId,
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
        args: [
          {
            accountId: target.accountId,
            workspaceId: target.workspaceId,
            sessionId: target.sessionId,
          },
        ],
        signal: signal.kind,
        signalArgs: temporalSignalArgs(signal),
      });
    },
    signal: async (target, signal) => {
      try {
        await client.workflow
          .getHandle(target.workflowId)
          .signal(signal.kind, ...temporalSignalArgs(signal));
        return "delivered";
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) return "not_found";
        throw error;
      }
    },
  };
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
  /** Engines to compose (tests); defaults to resolveApiOrchestratorEngines. */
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
  let engines = input.engines ?? resolveOrchestratorEngines(settings);
  let activateNow = false;
  if (!input.engines && !engines.postgres && engines.postgresDrainNeedsMarker) {
    // One statement, as the marker read was: the marker, or a listed workspace.
    const activation = await orchestratorEngineActivation(db);
    if (activation.marker) engines = { ...engines, postgres: true };
    else activateNow = activation.workspaces;
  }
  const recheckMs = input.recheckMs ?? API_ORCHESTRATOR_RECHECK_MS;
  if (!engines.postgres) {
    const mode = engines.postgresDrainNeedsMarker
      ? "marker"
      : settings.orchestratorDrain === "false"
        ? "drain_disabled"
        : undefined;
    if (recheckMs <= 0 || !mode) return await input.temporal();
    return await createDormantApiWorkflowClient(input, engines, mode, recheckMs, { activateNow });
  }
  return await openOrchestratedApiWorkflowClient(input, engines, recheckMs);
}

/**
 * The orchestrated client for engines that include Postgres. With a
 * `borrowedTemporal` bundle (an API that started Temporal-only and saw the
 * cutover marker or a listed workspace), the bundle stays its lender's:
 * neither a failed attempt nor closing the composed client closes it.
 */
async function openOrchestratedApiWorkflowClient<B extends ApiWorkflowClientBundle>(
  input: Parameters<typeof createOrchestratorApiWorkflowClient<B>>[0],
  engines: OrchestratorEngines,
  recheckMs: number,
  borrowedTemporal?: B,
): Promise<B> {
  const { settings, db } = input;
  // Before anything is routed to Postgres: Temporal-primary processes that
  // re-read the marker start their Postgres engine (fence and drain).
  if (engines.primary === "postgres") await recordOrchestratorCutoverMarker(db);

  const temporalBundle =
    borrowedTemporal ??
    (engines.temporal
      ? await input.temporal().catch((error: unknown) => {
          if (engines.primary !== "postgres") throw error;
          // Name the drain: with OPENGENI_ORCHESTRATOR=postgres an operator may
          // not expect Temporal to be needed at all.
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(
            `Cannot reach Temporal at ${settings.temporalHost}: the Temporal drain (OPENGENI_ORCHESTRATOR=postgres with OPENGENI_ORCHESTRATOR_DRAIN=true, or auto with OPENGENI_TEMPORAL_HOST set) needs it to finish the work Temporal still owns; once the drain check is 0, unset OPENGENI_TEMPORAL_HOST. ${detail}`,
            { cause: error },
          );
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
      port = temporalSessionPort(temporalClient);
      temporalWorkflow = temporalClient.workflow;
    }
    // Which engine each workspace's new work goes to (§3.1); with a Postgres
    // primary everything goes to Postgres and nothing is read.
    routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: engines.primary,
      ...(input.logger ? { observability: routingLogger(input.logger) } : {}),
    });
    const openedRouting = routing;
    closers.push(async () => openedRouting.close());
    const { openApiPostgresJobs } = await import("./postgres-jobs");
    jobs = await openApiPostgresJobs({ settings, db });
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
            workflow: workspaceRoutedStarter(routing, temporalWorkflow, jobs.workflow),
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
 * Starts a workflow on the engine its workspace runs on (the workspace id is
 * the first argument's `workspaceId`; work tied to no workspace goes to
 * Temporal, the primary). Signal-with-start and handles stay on Temporal.
 */
function workspaceRoutedStarter(
  routing: OrchestratorWorkspaceRouting,
  temporal: ApiWorkflowStarter,
  postgres: ApiWorkflowStarter,
): ApiWorkflowStarter {
  return {
    start: ((workflowType: string, options: { args?: unknown[] }) => {
      const first = options.args?.[0] as { workspaceId?: unknown } | undefined;
      const workspaceId = typeof first?.workspaceId === "string" ? first.workspaceId : null;
      const engine = routing.primaryFor(workspaceId) === "postgres" ? postgres : temporal;
      return engine.start(workflowType as never, options as never);
    }) as ApiWorkflowStarter["start"],
    signalWithStart: temporal.signalWithStart.bind(temporal),
    getHandle: temporal.getHandle.bind(temporal),
  };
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
      error instanceof schedules.ScheduledTaskHandoverPendingError ||
      isTemporalUnavailableError(error)
        ? new ScheduledTaskScheduleUnavailableError(error)
        : error,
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
