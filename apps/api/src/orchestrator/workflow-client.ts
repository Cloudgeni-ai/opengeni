import { Client as TemporalClient, Connection, WorkflowNotFoundError } from "@temporalio/client";
import {
  resolveOrchestratorEngines,
  temporalConnectionOptions,
  type OrchestratorEngines,
  type Settings,
} from "@opengeni/config";
import type { ScheduledTask } from "@opengeni/contracts";
import type { DocumentIndexClient, SessionWorkflowClient } from "@opengeni/core";
import {
  createOrchestratorSessionRouter,
  markSessionWorkflowWakeDelivered,
  notifyOrchestratorWakeOutbox,
  orchestratorCutoverMarkerExists,
  orchestratorDatabaseNowMs,
  readOrchestratorSessionByWorkflowId,
  signalOrchestratorSession,
  temporalSignalArgs,
  type Database,
  type OrchestratorSessionIdentity,
  type TemporalSessionSignalPort,
} from "@opengeni/db";
import type { OrchestratorJobs } from "@opengeni/db/orchestrator-jobs";
import type { ScheduleClient } from "@temporalio/client";
import type { ScheduledTaskSynchronizer } from "./scheduled-task-sync";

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
  schedule: Pick<ScheduleClient, "getHandle">;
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
};

/** Engines this API runs; at most one marker read with default settings, never fatal. */
export async function resolveApiOrchestratorEngines(
  settings: Settings,
  db: Database,
  logger?: Logger,
): Promise<OrchestratorEngines> {
  const engines = resolveOrchestratorEngines(settings);
  if (engines.postgres || !engines.postgresDrainNeedsMarker) return engines;
  try {
    return (await orchestratorCutoverMarkerExists(db)) ? { ...engines, postgres: true } : engines;
  } catch (error) {
    logger?.warn?.("Postgres orchestrator cutover marker could not be read", {
      surface: "postgres_orchestrator",
      error: error instanceof Error ? error.message : String(error),
    });
    return engines;
  }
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
}): Promise<B> {
  const { settings, db } = input;
  const engines =
    input.engines ?? (await resolveApiOrchestratorEngines(settings, db, input.logger));
  if (!engines.postgres) return await input.temporal();

  const temporalBundle = engines.temporal ? await input.temporal() : undefined;
  let connection: Connection | undefined;
  let port: TemporalSessionSignalPort | undefined;
  const closers: Array<() => Promise<void>> = [];
  const closeAll = async () => {
    // Newest first: sweep, jobs, then the Temporal client and connection.
    for (const closeOne of closers.splice(0).reverse()) await closeOne().catch(() => undefined);
  };
  if (temporalBundle) closers.push(() => temporalBundle.close());
  let jobs: Awaited<ReturnType<typeof import("./postgres-jobs").openApiPostgresJobs>>;
  let schedules: { synchronizer: ScheduledTaskSynchronizer; close: () => Promise<void> };
  try {
    if (engines.temporal) {
      connection = await Connection.connect(temporalConnectionOptions(settings));
      const opened = connection;
      closers.push(() => opened.close());
      port = temporalSessionPort(
        new TemporalClient({ connection, namespace: settings.temporalNamespace }),
      );
    }
    const { openApiPostgresJobs } = await import("./postgres-jobs");
    jobs = await openApiPostgresJobs({ settings, db });
    const openedJobs = jobs;
    closers.push(() => openedJobs.close());
    schedules = await openOrchestratedSchedules({
      engines,
      db,
      jobs: jobs.jobs,
      temporal: temporalBundle?.temporalSchedules,
      ...(input.logger ? { logger: scheduleLogger(input.logger) } : {}),
      ...(input.handoverSweepIntervalMs !== undefined
        ? { sweepIntervalMs: input.handoverSweepIntervalMs }
        : {}),
    });
    const openedSchedules = schedules;
    closers.push(() => openedSchedules.close());
  } catch (error) {
    await closeAll();
    throw error;
  }
  const router = createOrchestratorSessionRouter({
    db,
    engines,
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

  // New non-session work starts on the primary; with Temporal the primary in
  // rollback, the Postgres engine only drains (its workers finish its jobs).
  const starts = engines.primary === "postgres" || !temporalBundle ? jobs.starts : temporalBundle;
  const openSchedules = schedules;
  const openJobs = jobs;
  const client: SessionWorkflowClient = {
    ...base,
    ...(starts === jobs.starts ? jobs.starts.client : {}),
    ...sessionMethods,
    syncScheduledTask: async ({ task, onFailure }) =>
      await openSchedules.synchronizer.sync(task, onFailure),
    deleteScheduledTaskSchedule: async ({ temporalScheduleId }) =>
      await openSchedules.synchronizer.remove(temporalScheduleId),
    check: async () => {
      await Promise.all([
        base?.check ? base.check() : orchestratorDatabaseNowMs(db),
        openJobs.check(),
      ]);
    },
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
    (name: keyof Logger) =>
    (message?: unknown, fields?: unknown): void =>
      logger[name]?.(String(message), fields as LogFields | undefined);
  return { info: level("info"), warn: level("warn"), error: level("error") };
}

/** The orchestrated schedule synchronizer and the handover sweep, loaded only with the Postgres engine. */
async function openOrchestratedSchedules(input: {
  engines: OrchestratorEngines;
  db: Database;
  jobs: OrchestratorJobs;
  temporal: TemporalScheduleWriters | undefined;
  logger?: Pick<Console, "info" | "warn" | "error">;
  sweepIntervalMs?: number;
}): Promise<{ synchronizer: ScheduledTaskSynchronizer; close: () => Promise<void> }> {
  const [
    { createScheduledTaskSynchronizer },
    { createTemporalSchedulePort },
    handover,
    { scheduledTaskOrchestrationGrantProbe },
  ] = await Promise.all([
    import("./scheduled-task-sync"),
    import("./scheduled-task-temporal-port"),
    import("./scheduled-task-handover"),
    import("@opengeni/db/orchestrator-schedules"),
  ]);
  const port =
    input.engines.temporal && input.temporal ? createTemporalSchedulePort(input.temporal) : null;
  // One grant check for the synchronizer and the sweep: while the tick's
  // routines are withheld neither hands a schedule to Postgres.
  const grants = scheduledTaskOrchestrationGrantProbe(input.db);
  const synchronizer = createScheduledTaskSynchronizer({
    engines: input.engines,
    temporalSynchronizer: input.temporal?.synchronizer ?? unavailableTemporalSynchronizer,
    db: input.db,
    jobs: input.jobs,
    temporal: port,
    grants,
    ...(input.logger ? { logger: input.logger } : {}),
  });
  const sweep =
    input.sweepIntervalMs === 0
      ? undefined
      : handover.startScheduledTaskHandoverSweep({
          db: input.db,
          jobs: input.jobs,
          temporal: port,
          primary: input.engines.primary,
          grants,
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
