import {
  Client as TemporalClient,
  Connection,
  WorkflowNotFoundError,
} from "@temporalio/client";
import {
  resolveOrchestratorEngines,
  temporalConnectionOptions,
  type OrchestratorEngines,
  type Settings,
} from "@opengeni/config";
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

/**
 * The API's session workflow client when the Postgres orchestrator runs
 * (docs/postgres-orchestrator.md §2.1, §3). Session signals bump the session's
 * row and wake its coordinator; with both engines they are routed by recorded
 * ownership. Everything that is not a session signal stays with Temporal; a
 * Postgres-only API without the Postgres job engine rejects those calls.
 */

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
  close: () => Promise<void>;
};

type Logger = { warn?: (message: string, fields?: Record<string, string>) => void };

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
          { accountId: target.accountId, workspaceId: target.workspaceId, sessionId: target.sessionId },
        ],
        signal: signal.kind,
        signalArgs: temporalSignalArgs(signal),
      });
    },
    signal: async (target, signal) => {
      try {
        await client.workflow.getHandle(target.workflowId).signal(signal.kind, ...temporalSignalArgs(signal));
        return "delivered";
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) return "not_found";
        throw error;
      }
    },
  };
}

const withoutTemporal = (name: string) => async (): Promise<never> => {
  throw new Error(
    `${name} needs Temporal or the Postgres job engine; neither runs in this API (OPENGENI_ORCHESTRATOR=postgres without a Temporal host)`,
  );
};

/**
 * The API's workflow client. With the default settings this is exactly
 * `temporal()`; otherwise the session methods go to the Postgres engine (or
 * the router) and the rest to `temporal()` when Temporal runs.
 */
export async function createOrchestratorApiWorkflowClient<B extends ApiWorkflowClientBundle>(input: {
  settings: Settings;
  db: Database;
  temporal: () => Promise<B>;
  logger?: Logger;
}): Promise<B> {
  const { settings, db } = input;
  const engines = await resolveApiOrchestratorEngines(settings, db, input.logger);
  if (!engines.postgres) return await input.temporal();

  const temporalBundle = engines.temporal ? await input.temporal() : undefined;
  let connection: Connection | undefined;
  let port: TemporalSessionSignalPort | undefined;
  if (engines.temporal) {
    try {
      connection = await Connection.connect(temporalConnectionOptions(settings));
      port = temporalSessionPort(new TemporalClient({ connection, namespace: settings.temporalNamespace }));
    } catch (error) {
      await temporalBundle?.close();
      throw error;
    }
  }
  const router = createOrchestratorSessionRouter({ db, engines, ...(port ? { temporal: port } : {}) });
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
      await router.deliver(target(decision), { kind: "approvalDecision", eventId: decision.eventId });
      await markDelivered({ ...decision, wakeRevision: decision.workflowWakeRevision });
    },
  };

  if (temporalBundle) {
    return {
      ...temporalBundle,
      client: { ...temporalBundle.client, ...sessionMethods },
      close: async () => {
        await Promise.allSettled([temporalBundle.close(), connection?.close()]);
      },
    };
  }
  const client: SessionWorkflowClient = {
    ...sessionMethods,
    syncScheduledTask: withoutTemporal("syncScheduledTask"),
    deleteScheduledTaskSchedule: withoutTemporal("deleteScheduledTaskSchedule"),
    triggerScheduledTask: withoutTemporal("triggerScheduledTask"),
    startRigVerification: withoutTemporal("startRigVerification"),
    check: async () => {
      await orchestratorDatabaseNowMs(db);
    },
  };
  return {
    client,
    documentIndexer: { indexDocument: withoutTemporal("indexDocument") },
    startScheduledTaskEventRun: withoutTemporal("startScheduledTaskEventRun"),
    startOrgAgentPublishMove: withoutTemporal("startOrgAgentPublishMove"),
    close: async () => undefined,
  } as ApiWorkflowClientBundle as B;
}
