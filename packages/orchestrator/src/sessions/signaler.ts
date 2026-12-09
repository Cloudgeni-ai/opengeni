import {
  createOrchestratorSessionRouter,
  type OrchestratorEnginesForRouting,
  type OrchestratorSessionRouter,
  type TemporalSessionSignalPort,
} from "./routing";
import {
  markSessionWorkflowWakeDelivered,
  type Database,
  type SessionWorkflowWakeDeliveryResult,
} from "@opengeni/db";
import {
  orchestratorTemporalEngineQuiet,
  type OrchestratorBackend,
  readOrchestratorTurnDispatch,
  type OrchestratorQuiescenceProof,
  type OrchestratorSessionIdentity,
} from "../sql/sessions";
import { isPostgresOrchestratorRunId } from "../activity-context";
import { orchestratorLogMessage, type OrchestratorObservability } from "../metrics";

/**
 * Default quiet period after the last Temporal-engine process: Temporal's
 * 2-minute turn heartbeat timeout plus a turn worker's longest shutdown, plus
 * margin. The runtime passes the value derived from its settings.
 */
const TEMPORAL_ENGINE_QUIET_DEFAULT_MS = 10 * 60_000;
/**
 * The drain phase was skipped (no Temporal-engine process was ever recorded):
 * treat Temporal attempts as pending for this long after the Postgres engine
 * first started on the database.
 */
const TEMPORAL_ENGINE_UNRECORDED_MS = 60 * 60_000;

type SessionSignalTarget = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  workflowId: string;
  wakeRevision: number;
};
/** The worker's activity signatures (apps/worker/src/activities/types.ts). */
type WakeSessionWorkflowSignal = (
  input: SessionSignalTarget & { interruptionRequested?: boolean; onSignalAccepted?: () => void },
) => Promise<SessionWorkflowWakeDeliveryResult | void>;
type SignalCodexCapacityWorkflow = (input: SessionSignalTarget) => Promise<void>;
type SignalSessionAttemptQuiesced = (input: OrchestratorQuiescenceProof) => Promise<void>;
type InspectSessionAttemptActivity = (input: {
  workflowId: string;
  workflowRunId: string;
  activityId: string;
}) => Promise<"pending" | "settled">;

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
  /** The primary for one workspace (§3.1); defaults to `engines.primary`. */
  primaryFor?: (workspaceId: string) => OrchestratorBackend;
  /** Present when this process runs the Temporal engine. */
  temporal?: {
    port: TemporalSessionSignalPort;
    inspectSessionAttemptActivity: InspectSessionAttemptActivity;
  };
  /**
   * Postgres only: how long after the last process running the Temporal
   * engine was seen a Temporal turn can no longer be running anywhere.
   */
  temporalQuietMs?: number;
  observability?: OrchestratorObservability;
}): OrchestratorSessionSignals {
  const { db, taskQueue } = input;
  const temporalQuietMs = input.temporalQuietMs ?? TEMPORAL_ENGINE_QUIET_DEFAULT_MS;
  let lastPendingWarnAtMs = 0;
  const router = createOrchestratorSessionRouter({
    db,
    engines: input.engines,
    ...(input.primaryFor ? { primaryFor: input.primaryFor } : {}),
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
      // Postgres only, a Temporal attempt: this process cannot ask Temporal.
      // It is settled only once no process ran the Temporal engine for longer
      // than a Temporal turn can outlive its worker (heartbeat timeout plus
      // shutdown); until then it stays pending, so a turn still running in a
      // not-yet-retired Temporal worker is never redispatched
      // (docs/postgres-orchestrator.md §3).
      if (
        await orchestratorTemporalEngineQuiet(db, {
          quietMs: temporalQuietMs,
          unrecordedMs: TEMPORAL_ENGINE_UNRECORDED_MS,
        })
      ) {
        return "settled";
      }
      if (Date.now() - lastPendingWarnAtMs > 60_000) {
        lastPendingWarnAtMs = Date.now();
        input.observability?.warn?.(
          orchestratorLogMessage(
            "A Temporal turn attempt stays pending: a process running the Temporal engine was seen recently. Finish the drain (docs/postgres-orchestrator.md §3) before removing Temporal.",
            { workflowId: activity.workflowId },
          ),
          { surface: "postgres_orchestrator" },
        );
      }
      return "pending";
    },
  };
}
