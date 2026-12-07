import {
  createOrchestratorSessionRouter,
  markSessionWorkflowWakeDelivered,
  readOrchestratorTurnDispatch,
  type Database,
  type OrchestratorEnginesForRouting,
  type OrchestratorSessionIdentity,
  type OrchestratorSessionRouter,
  type TemporalSessionSignalPort,
} from "@opengeni/db";
import type {
  InspectSessionAttemptActivity,
  SignalCodexCapacityWorkflow,
  SignalSessionAttemptQuiesced,
  WakeSessionWorkflowSignal,
} from "../activities/types";
import { isPostgresOrchestratorRunId } from "./activity-context";

/** The session half of the worker's workflow signaler, routed by ownership. */
export type OrchestratorSessionSignals = {
  router: OrchestratorSessionRouter;
  wakeSessionWorkflow: WakeSessionWorkflowSignal;
  signalSessionAttemptQuiesced: SignalSessionAttemptQuiesced;
  inspectSessionAttemptActivity: InspectSessionAttemptActivity;
  signalCodexCapacityWorkflow: SignalCodexCapacityWorkflow;
};

/**
 * The Postgres equivalent of createWorkerWorkflowSignaler's session methods
 * (apps/worker/src/index.ts). Every signal goes through the ownership router,
 * so the workflow-wake outbox (dispatchSessionWorkflowWakes →
 * wakeSessionWorkflow) reaches whichever engine owns the session.
 */
export function createOrchestratorSessionSignals(input: {
  db: Database;
  /** Control task queue (the Temporal base queue name). */
  taskQueue: string;
  engines: OrchestratorEnginesForRouting;
  /** Present when this process runs the Temporal engine. */
  temporal?: {
    port: TemporalSessionSignalPort;
    inspectSessionAttemptActivity: InspectSessionAttemptActivity;
  };
}): OrchestratorSessionSignals {
  const { db, taskQueue } = input;
  const router = createOrchestratorSessionRouter({
    db,
    engines: input.engines,
    ...(input.temporal ? { temporal: input.temporal.port } : {}),
  });
  const target = (value: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    workflowId: string;
  }): OrchestratorSessionIdentity => ({
    accountId: value.accountId,
    workspaceId: value.workspaceId,
    sessionId: value.sessionId,
    workflowId: value.workflowId,
    taskQueue,
  });
  return {
    router,
    wakeSessionWorkflow: async (wake) => {
      await router.deliver(target(wake), {
        kind: wake.interruptionRequested ? "sessionControl" : "queueChanged",
      });
      wake.onSignalAccepted?.();
      return await markSessionWorkflowWakeDelivered(db, {
        accountId: wake.accountId,
        workspaceId: wake.workspaceId,
        sessionId: wake.sessionId,
        temporalWorkflowId: wake.workflowId,
        wakeRevision: wake.wakeRevision,
      });
    },
    signalSessionAttemptQuiesced: async (proof) => {
      await router.deliver(target(proof), { kind: "sessionAttemptQuiesced", proof });
    },
    signalCodexCapacityWorkflow: async (capacity) => {
      // As with Temporal, the typed capacity signal does not acknowledge the
      // generic outbox row; the outbox dispatcher owns that.
      await router.deliver(target(capacity), {
        kind: "codexCapacityChanged",
        wakeRevision: capacity.wakeRevision,
      });
    },
    inspectSessionAttemptActivity: async (activity) => {
      if (isPostgresOrchestratorRunId(activity.workflowRunId)) {
        // The dispatch id is the turn's activity id. A missing row was
        // purged after it settled.
        const row = await readOrchestratorTurnDispatch(db, activity.activityId);
        return row && (row.state === "queued" || row.state === "running") ? "pending" : "settled";
      }
      if (input.temporal) return await input.temporal.inspectSessionAttemptActivity(activity);
      // Postgres only: no Temporal run can still hold an activity once the
      // Temporal engine is retired (docs/postgres-orchestrator.md §3).
      return "settled";
    },
  };
}
