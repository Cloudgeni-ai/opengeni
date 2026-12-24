import { isDependencyWait } from "./agent-turn/provider-recovery-policy";
import { settleRecordedModelUsage } from "./agent-turn/model-usage/settlement";
import {
  settleSessionAttemptInterruptions,
  appliedSessionAttemptInterruptionDecision,
  applySessionTurnSettlement,
  enqueueSessionWorkflowWake,
  failSessionWorkBeforeAttemptClaim,
  blockSessionWorkBeforeAttemptClaim,
  requestSessionTurnRecovery,
  recoverSessionDispatch,
  reconcileSettledSessionAttempt,
  reconcileSessionAttemptQuiescence,
  reconcileCompletedSandboxSetup,
  peekSessionWork as peekSessionWorkDb,
  isSessionDefinitivelyDeleted,
  isSessionExecutionReadOnly,
  nestedPostgresMessage,
  nestedPostgresSqlState,
  safeDatabaseErrorFacts,
  settleSessionInputWait as settleSessionInputWaitDb,
  countQueuedTurns,
  getSessionAttemptActivityRef,
  getSessionEvent,
  getSessionTurnForAttempt,
  getWorkspace,
  expireSessionInteractionIntervention as expireSessionInteractionInterventionDb,
  expireScheduledRunHumanWait as expireScheduledRunHumanWaitDb,
  expireSessionHumanInputRequest,
  markSessionAttemptQuiesced,
  requireSession,
  settleSessionIdleWithParentOutbox,
  SANDBOX_SETUP_RECOVERY_LIMIT,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import { ApplicationFailure, CancelledFailure } from "@temporalio/activity";
import { currentActivityContext } from "./streaming";
import {
  deliverChildLifecycleOutboxToParent,
  deliverFailedChildTurnToParent,
  notifyParentOfChildIdle,
} from "./parent-wake";
import { interactionInterventionMetricObserver } from "@opengeni/observability";
import { recordRefusedUpdate } from "../observability-metrics/refused-updates";
import { recordTurnsQueuedGauge } from "../observability-metrics/turn-queue";
import {
  recordReturnedAttemptMetrics,
  recordWorkerDeathRecoveryMetrics,
} from "../observability-metrics/worker-outcomes";
import {
  MAX_AUTOMATIC_PROVIDER_RECOVERIES,
  PROVIDER_BACKPRESSURE_DELAY_MS,
  providerRecoveryCountFromMetadata,
  providerRecoveryLimit,
  providerRecoveryJitterMs,
} from "./agent-turn/errors/provider-recovery";
import { SANDBOX_CAPACITY_UNAVAILABLE_CODE } from "./agent-turn/errors/failure-codes";
import {
  PROVIDER_OVERLOAD_RECOVERY_CODE,
  validProviderOverloadRecoveryDelay,
} from "./agent-turn/provider-recovery-policy";
import { handOverCurrentWaitToSteer, handOverWaitToSteer } from "./agent-turn/waiting-steer";
import { writeSessionUsageReceipts } from "./agent-turn/session-usage-custody";
import { resolveWorkerShutdownTiming } from "../worker-shutdown";
import type {
  ControlActivityServices,
  ExpireSessionHumanInputInput,
  ExpireSessionHumanInputResult,
  ExpireSessionInteractionInterventionInput,
  ExpireScheduledRunHumanWaitInput,
  ExpireScheduledRunHumanWaitResult,
  ExpireSessionInteractionInterventionResult,
  PeekSessionWorkInput,
  FailSessionAttemptInput,
  FailSessionAttemptResult,
  SettleSessionInterruptionsInput,
  MarkSessionIdleInput,
  PersistSessionAttemptQuiescenceInput,
  ReconcileSessionAttemptQuiescenceInput,
  ReconcileSessionAttemptQuiescenceResult,
  ReconcileSettledSessionAttemptInput,
  ReconcileSettledSessionAttemptResult,
  RecoverDispatchInput,
  RecoverDispatchResult,
  RecoverEscapedMcpTimeoutInput,
  RecoverEscapedMcpTimeoutResult,
  SettleSessionInputWaitInput,
  SettleSessionInputWaitResult,
} from "./types";
import { SESSION_READ_ONLY_FAILURE_MESSAGE, SESSION_READ_ONLY_FAILURE_TYPE } from "./types";
import { isTurnFailureCode, isTurnFailureOrigin } from "../turn-failure-detail";

export type SessionStateActivityOverrides = Partial<{
  settleSessionAttemptInterruptions: typeof settleSessionAttemptInterruptions;
  appliedSessionAttemptInterruptionDecision: typeof appliedSessionAttemptInterruptionDecision;
  applySessionTurnSettlement: typeof applySessionTurnSettlement;
  enqueueSessionWorkflowWake: typeof enqueueSessionWorkflowWake;
  failSessionWorkBeforeAttemptClaim: typeof failSessionWorkBeforeAttemptClaim;
  blockSessionWorkBeforeAttemptClaim: typeof blockSessionWorkBeforeAttemptClaim;
  handOverCurrentWaitToSteer: typeof handOverCurrentWaitToSteer;
  requestSessionTurnRecovery: typeof requestSessionTurnRecovery;
  recoverSessionDispatch: typeof recoverSessionDispatch;
  reconcileSettledSessionAttempt: typeof reconcileSettledSessionAttempt;
  reconcileSessionAttemptQuiescence: typeof reconcileSessionAttemptQuiescence;
  reconcileCompletedSandboxSetup: typeof reconcileCompletedSandboxSetup;
  peekSessionWork: typeof peekSessionWorkDb;
  isSessionDefinitivelyDeleted: typeof isSessionDefinitivelyDeleted;
  isSessionExecutionReadOnly: typeof isSessionExecutionReadOnly;
  settleSessionInputWait: typeof settleSessionInputWaitDb;
  countQueuedTurns: typeof countQueuedTurns;
  getSessionAttemptActivityRef: typeof getSessionAttemptActivityRef;
  getSessionEvent: typeof getSessionEvent;
  getSessionTurnForAttempt: typeof getSessionTurnForAttempt;
  getWorkspace: typeof getWorkspace;
  expireSessionHumanInputRequest: typeof expireSessionHumanInputRequest;
  expireSessionInteractionIntervention: typeof expireSessionInteractionInterventionDb;
  expireScheduledRunHumanWait: typeof expireScheduledRunHumanWaitDb;
  requireSession: typeof requireSession;
  settleSessionIdleWithParentOutbox: typeof settleSessionIdleWithParentOutbox;
  markSessionAttemptQuiesced: typeof markSessionAttemptQuiesced;
  publishDurableSessionEvents: typeof publishDurableSessionEvents;
  deliverFailedChildTurnToParent: typeof deliverFailedChildTurnToParent;
  deliverChildLifecycleOutboxToParent: typeof deliverChildLifecycleOutboxToParent;
  notifyParentOfChildIdle: typeof notifyParentOfChildIdle;
  recordTurnsQueuedGauge: typeof recordTurnsQueuedGauge;
  recordWorkerDeathRecoveryMetrics: typeof recordWorkerDeathRecoveryMetrics;
  settleRecordedModelUsage: typeof settleRecordedModelUsage;
}>;

// Crash-loop guard for worker-death re-dispatch: a turn that takes a worker
// down this many times in a row is assumed to be the cause, not the victim,
// and the session fails for real on the next death. A plain constant by
// design — this is a pathology bound, not a run-length limit.
export const WORKER_DEATH_MAX_REDISPATCHES = 3;
/** How far back an idle session looks for responses whose ledger is still owed. */
export const OWED_MODEL_USAGE_IDLE_WINDOW_MS = 24 * 60 * 60 * 1_000;

export function createSessionStateActivities(
  services: () => Promise<ControlActivityServices>,
  overrides: SessionStateActivityOverrides = {},
) {
  const settleSessionAttemptInterruptionsFn =
    overrides.settleSessionAttemptInterruptions ?? settleSessionAttemptInterruptions;
  const appliedSessionAttemptInterruptionDecisionFn =
    overrides.appliedSessionAttemptInterruptionDecision ??
    appliedSessionAttemptInterruptionDecision;
  const applySessionTurnSettlementFn =
    overrides.applySessionTurnSettlement ?? applySessionTurnSettlement;
  const enqueueSessionWorkflowWakeFn =
    overrides.enqueueSessionWorkflowWake ?? enqueueSessionWorkflowWake;
  const failSessionWorkBeforeAttemptClaimFn =
    overrides.failSessionWorkBeforeAttemptClaim ?? failSessionWorkBeforeAttemptClaim;
  const blockSessionWorkBeforeAttemptClaimFn =
    overrides.blockSessionWorkBeforeAttemptClaim ?? blockSessionWorkBeforeAttemptClaim;
  const handOverCurrentWaitToSteerFn =
    overrides.handOverCurrentWaitToSteer ?? handOverCurrentWaitToSteer;
  const requestSessionTurnRecoveryFn =
    overrides.requestSessionTurnRecovery ?? requestSessionTurnRecovery;
  const recoverSessionDispatchFn = overrides.recoverSessionDispatch ?? recoverSessionDispatch;
  const reconcileSettledSessionAttemptFn =
    overrides.reconcileSettledSessionAttempt ?? reconcileSettledSessionAttempt;
  const reconcileSessionAttemptQuiescenceFn =
    overrides.reconcileSessionAttemptQuiescence ?? reconcileSessionAttemptQuiescence;
  const peekSessionWorkFn = overrides.peekSessionWork ?? peekSessionWorkDb;
  const isSessionDefinitivelyDeletedFn =
    overrides.isSessionDefinitivelyDeleted ?? isSessionDefinitivelyDeleted;
  const isSessionExecutionReadOnlyFn =
    overrides.isSessionExecutionReadOnly ?? isSessionExecutionReadOnly;
  const reconcileCompletedSandboxSetupFn =
    overrides.reconcileCompletedSandboxSetup ?? reconcileCompletedSandboxSetup;
  const settleSessionInputWaitFn = overrides.settleSessionInputWait ?? settleSessionInputWaitDb;
  const countQueuedTurnsFn = overrides.countQueuedTurns ?? countQueuedTurns;
  const getSessionAttemptActivityRefFn =
    overrides.getSessionAttemptActivityRef ?? getSessionAttemptActivityRef;
  const getSessionEventFn = overrides.getSessionEvent ?? getSessionEvent;
  const getSessionTurnForAttemptFn = overrides.getSessionTurnForAttempt ?? getSessionTurnForAttempt;
  const getWorkspaceFn = overrides.getWorkspace ?? getWorkspace;
  const expireSessionHumanInputRequestFn =
    overrides.expireSessionHumanInputRequest ?? expireSessionHumanInputRequest;
  const expireSessionInteractionInterventionFn =
    overrides.expireSessionInteractionIntervention ?? expireSessionInteractionInterventionDb;
  const expireScheduledRunHumanWaitFn =
    overrides.expireScheduledRunHumanWait ?? expireScheduledRunHumanWaitDb;
  const requireSessionFn = overrides.requireSession ?? requireSession;
  const settleSessionIdleWithParentOutboxFn =
    overrides.settleSessionIdleWithParentOutbox ?? settleSessionIdleWithParentOutbox;
  const markSessionAttemptQuiescedFn =
    overrides.markSessionAttemptQuiesced ?? markSessionAttemptQuiesced;
  const publishDurableSessionEventsFn =
    overrides.publishDurableSessionEvents ?? publishDurableSessionEvents;
  const deliverFailedChildTurnToParentFn =
    overrides.deliverFailedChildTurnToParent ?? deliverFailedChildTurnToParent;
  const deliverChildLifecycleOutboxToParentFn =
    overrides.deliverChildLifecycleOutboxToParent ?? deliverChildLifecycleOutboxToParent;
  const notifyParentOfChildIdleFn = overrides.notifyParentOfChildIdle ?? notifyParentOfChildIdle;
  const recordTurnsQueuedGaugeFn = overrides.recordTurnsQueuedGauge ?? recordTurnsQueuedGauge;
  const recordWorkerDeathRecoveryMetricsFn =
    overrides.recordWorkerDeathRecoveryMetrics ?? recordWorkerDeathRecoveryMetrics;
  const settleRecordedModelUsageFn = overrides.settleRecordedModelUsage ?? settleRecordedModelUsage;

  /**
   * Finish any owed ledger writes of recorded model responses (see
   * settleRecordedModelUsage). Best-effort: a failure never blocks the
   * session's own settlement, and every later attempt, failure, recovery and
   * idle boundary of the session tries again.
   */
  async function settleOwedModelUsage(
    activityServices: Pick<ControlActivityServices, "settings" | "db" | "observability">,
    scope: Omit<Parameters<typeof settleRecordedModelUsage>[2], "observability">,
    boundary: "attempt_failure" | "worker_death" | "attempt_returned" | "session_idle",
  ): Promise<void> {
    try {
      await settleRecordedModelUsageFn(activityServices.settings, activityServices.db, {
        ...scope,
        observability: activityServices.observability,
      });
    } catch (error) {
      try {
        activityServices.observability?.warn?.("recorded model usage settlement failed", {
          boundary,
          workspaceId: scope.workspaceId,
          sessionId: scope.sessionId,
          ...(scope.attemptId ? { attemptId: scope.attemptId } : {}),
          errorName: error instanceof Error ? error.name : "unknown",
        });
      } catch {
        // Logging is best-effort; the boundary's own settlement proceeds.
      }
    }
  }

  /**
   * The ended attempt had already settled its turn. When that turn waits for a
   * person or for capacity, the attempt may have ended before it handed the
   * wait over to a Steer, so repeat that step here. It does nothing when the
   * handover already happened or no Steer waits.
   */
  async function handOverSettledWait(
    db: ControlActivityServices["db"],
    bus: ControlActivityServices["bus"],
    input: { accountId: string; workspaceId: string; sessionId: string },
    turnId: string | null | undefined,
    status: string | null,
  ): Promise<void> {
    if (!turnId || (status !== "requires_action" && status !== "waiting_capacity")) return;
    await handOverWaitToSteer(db, bus, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId,
    });
  }

  async function failSessionAttempt(
    input: FailSessionAttemptInput,
  ): Promise<FailSessionAttemptResult> {
    const { db, bus, settings, observability, wakeSessionWorkflow } = await services();
    // The failed attempt may have recorded usage whose ledger writes did not
    // finish (a billing failure after its usage commit).
    await settleOwedModelUsage(
      { settings, db, observability },
      { workspaceId: input.workspaceId, sessionId: input.sessionId, attemptId: input.attemptId },
      "attempt_failure",
    );
    let session: Awaited<ReturnType<typeof requireSession>>;
    try {
      session = await requireSessionFn(db, input.workspaceId, input.sessionId);
    } catch (error) {
      if (
        await isSessionDefinitivelyDeletedFn(
          db,
          input.workspaceId,
          input.sessionId,
          input.accountId,
        )
      )
        return { action: "terminal" };
      throw error;
    }
    // A refused update can also wake a chat that had already failed: only that
    // update is settled then (`failSessionWorkBeforeAttemptClaim`).
    const refusedUpdate =
      input.preClaimFailure?.disposition === "permanent" && input.trigger
        ? input.preClaimFailure.refusedUpdate
        : undefined;
    if ((session.status === "failed" && !refusedUpdate) || session.status === "cancelled") {
      // The activity may be retried after failure settlement committed but its
      // response or event fanout was lost. Preserve terminal session truth so
      // the workflow cannot interpret an idle peek as permission to synthesize
      // an active-goal continuation.
      return { action: "terminal" };
    }
    const workflowId =
      input.workflowId ?? session.temporalWorkflowId ?? `session-${input.sessionId}`;
    const turn = await getSessionTurnForAttemptFn(
      db,
      input.workspaceId,
      input.sessionId,
      input.attemptId,
    );
    if (!turn) {
      const attempt = await getSessionAttemptActivityRefFn(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        attemptId: input.attemptId,
        temporalWorkflowId: workflowId,
      });
      if (attempt) {
        await handOverSettledWait(db, bus, input, session.activeTurnId, session.status);
        return { action: "stale" };
      }

      const preClaimFailureDisposition =
        input.preClaimFailure?.disposition ?? input.preClaimFailureDisposition;
      if (
        preClaimFailureDisposition === "blocked" &&
        input.admissionFence &&
        input.preClaimFailure?.reason
      ) {
        const blocked = await blockSessionWorkBeforeAttemptClaimFn(db, input.workspaceId, {
          accountId: input.accountId,
          sessionId: input.sessionId,
          workflowId,
          attemptId: input.attemptId,
          fence: input.admissionFence,
          ...(input.admissionWakeRevision !== undefined
            ? { wakeRevision: input.admissionWakeRevision }
            : {}),
          reason: input.preClaimFailure.reason,
          sqlState: input.preClaimFailure.sqlState ?? null,
          ...(input.preClaimFailure.turnIds ? { turnIds: input.preClaimFailure.turnIds } : {}),
        });
        await publishDurableSessionEventsFn(
          bus,
          input.workspaceId,
          input.sessionId,
          blocked.events,
        );
        // An answered wait that may no longer resume makes way for a Steer that
        // waited for it; the workflow then claims that one.
        const handedOver =
          blocked.action === "blocked" &&
          (await handOverCurrentWaitToSteerFn(db, bus, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
          })) !== null;
        // A parent that waits for this child learns it now; the reaper covers a
        // crash between the two.
        if (blocked.parentNoticeKey)
          await deliverChildLifecycleOutboxToParentFn(
            { db, bus, settings, observability, wakeSessionWorkflow },
            input.workspaceId,
            input.sessionId,
            blocked.parentNoticeKey,
          );
        if (handedOver) return { action: "stale" };
        return { action: blocked.action };
      }
      if (preClaimFailureDisposition === "permanent" && input.trigger) {
        const failed = await failSessionWorkBeforeAttemptClaimFn(db, input.workspaceId, {
          accountId: input.accountId,
          sessionId: input.sessionId,
          workflowId,
          trigger: input.trigger,
          error: input.error ?? "Agent turn admission failed before attempt claim.",
          ...(input.preClaimFailure?.disposition === "permanent"
            ? {
                admissionFailure: {
                  disposition: "permanent" as const,
                  code: input.preClaimFailure.code,
                  ...(input.preClaimFailure.errorClass
                    ? { errorClass: input.preClaimFailure.errorClass }
                    : {}),
                },
              }
            : {}),
          ...(refusedUpdate ? { refusedUpdate } : {}),
        });
        if (failed.action === "terminal") return { action: "terminal" };
        if (failed.action === "stale") return { action: "stale" };
        await publishDurableSessionEventsFn(bus, input.workspaceId, input.sessionId, failed.events);
        const dropped = failed.events.find((event) => event.type === "system.update.cancelled");
        if (refusedUpdate && dropped) {
          const errorClass = input.preClaimFailure?.errorClass ?? "unknown";
          recordRefusedUpdate(observability, input, { ...refusedUpdate, errorClass });
        }
        // The chat goes on with its remaining work.
        if (failed.action === "refused") return { action: "stale" };
        if (failed.turnId) {
          await deliverFailedChildTurnToParentFn(
            { db, bus, settings, observability, wakeSessionWorkflow },
            input.workspaceId,
            input.sessionId,
            failed.turnId,
          );
        }
        return { action: "failed" };
      }

      const requestedRetryDelayMs = input.retryDelayMs;
      const retryDelayMs =
        typeof requestedRetryDelayMs === "number" && Number.isFinite(requestedRetryDelayMs)
          ? Math.max(1_000, Math.min(60_000, Math.trunc(requestedRetryDelayMs)))
          : 60_000;
      await enqueueSessionWorkflowWakeFn(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        temporalWorkflowId: workflowId,
        reason: "turn_activity_failed_before_attempt_claim",
        notBefore: new Date(Date.now() + retryDelayMs),
      });
      return { action: "unclaimed" };
    }
    const postClaimRecovery = input.postClaimDatabaseRecovery;
    const postClaimIdentityMatches = Boolean(
      postClaimRecovery &&
      turn.id === postClaimRecovery.turnId &&
      turn.triggerEventId === postClaimRecovery.triggerEventId &&
      turn.executionGeneration === postClaimRecovery.executionGeneration,
    );
    // A typed checkpoint belongs to one exact turn/generation. A stale wire
    // cannot recover or terminally fail a different current attempt.
    if (postClaimRecovery && !postClaimIdentityMatches) {
      return { action: "stale" };
    }
    const providerRecoveryCount = postClaimIdentityMatches
      ? postClaimRecovery?.providerRecoveryCount
      : undefined;
    const providerFailureCode = postClaimIdentityMatches
      ? postClaimRecovery?.providerFailureCode
      : undefined;
    const hasProviderRecoveryCount = providerRecoveryCount !== undefined;
    const hasProviderFailureCode = providerFailureCode !== undefined;
    const providerRecoveryContinueDelayMs = postClaimIdentityMatches
      ? postClaimRecovery?.providerRecoveryContinueDelayMs
      : undefined;
    const setupOutcomeUnknown =
      postClaimIdentityMatches && postClaimRecovery?.sandboxSetupOutcomeUnknown === true;
    const setupRecoveryExhausted =
      postClaimIdentityMatches && postClaimRecovery?.sandboxSetupRecoveryExhausted === true;
    if (
      (setupOutcomeUnknown && setupRecoveryExhausted) ||
      ((setupOutcomeUnknown || setupRecoveryExhausted) &&
        (hasProviderRecoveryCount || hasProviderFailureCode)) ||
      (setupRecoveryExhausted &&
        turn.metadata?.providerRecoveryCount !== SANDBOX_SETUP_RECOVERY_LIMIT)
    ) {
      return { action: "stale" };
    }
    if (hasProviderRecoveryCount !== hasProviderFailureCode) {
      return { action: "stale" };
    }
    if (!validProviderOverloadRecoveryDelay(providerFailureCode, providerRecoveryContinueDelayMs)) {
      return { action: "stale" };
    }
    if (
      providerRecoveryCount !== undefined &&
      (!Number.isSafeInteger(providerRecoveryCount) ||
        providerRecoveryCount <= 0 ||
        providerRecoveryCount !== providerRecoveryCountFromMetadata(turn.metadata ?? {}) + 1 ||
        providerRecoveryCount > (providerRecoveryLimit(providerFailureCode) ?? Infinity) ||
        typeof providerFailureCode !== "string" ||
        !/^[a-z][a-z0-9_]{0,63}$/.test(providerFailureCode))
    ) {
      return { action: "stale" };
    }
    const recoveredClaimCode = postClaimIdentityMatches
      ? postClaimRecovery!.code
      : input.preClaimFailure?.disposition === "retryable" &&
          input.preClaimFailure.code !== "claim_invariant" &&
          // A contract-skew parse failure aborts the claim transaction; it is
          // never a lost commit of a claimed attempt.
          input.preClaimFailure.code !== "contract_skew"
        ? input.preClaimFailure.code
        : input.preClaimFailureDisposition === "retryable"
          ? "legacy_retryable_preclaim_database_failure"
          : null;
    if (recoveredClaimCode) {
      // A full sandbox fleet and unreachable object storage are waits like
      // our own tool service: they spend no retry budget, and when the failed
      // attempt could not record its place in the capacity line it backs off
      // instead of asking a full fleet again at once.
      const budgetFreeWait = isDependencyWait(providerFailureCode);
      const continueDelayMs =
        providerRecoveryContinueDelayMs ??
        (providerFailureCode === SANDBOX_CAPACITY_UNAVAILABLE_CODE
          ? PROVIDER_BACKPRESSURE_DELAY_MS +
            providerRecoveryJitterMs(PROVIDER_BACKPRESSURE_DELAY_MS, Math.random())
          : undefined);
      // Known usage from the failed attempt is recorded under its original
      // source identities before any replacement attempt can dispatch. A
      // failure here retries this DB-only lane; nothing is re-requested.
      const heldReceipts = postClaimIdentityMatches
        ? (postClaimRecovery?.sessionUsageReceipts ?? [])
        : [];
      if (heldReceipts.length > 0) {
        await writeSessionUsageReceipts(
          db,
          { accountId: input.accountId, workspaceId: input.workspaceId },
          heldReceipts,
        );
      }
      const recovery = await requestSessionTurnRecoveryFn(db, input.workspaceId, {
        sessionId: input.sessionId,
        turnId: turn.id,
        triggerEventId: turn.triggerEventId,
        attemptId: input.attemptId,
        reason: setupOutcomeUnknown
          ? "sandbox_command_start_outcome_unknown"
          : setupRecoveryExhausted
            ? "sandbox_command_start_recovery_exhausted"
            : (providerFailureCode ?? "claimed_attempt_database_failure"),
        ...(setupOutcomeUnknown ? { sandboxSetupOutcomeUnknown: true } : {}),
        ...(setupRecoveryExhausted ? { sandboxSetupRecoveryExhausted: true } : {}),
        // The internal setup wire count is a CAS witness only. Preserve the
        // existing model-provider budget and clock while our API is unavailable.
        ...(providerRecoveryCount !== undefined && !budgetFreeWait
          ? { providerRecoveryCount }
          : {}),
        ...(continueDelayMs !== undefined ? { retryAfterMs: continueDelayMs } : {}),
        detail: {
          code: setupOutcomeUnknown
            ? "sandbox_command_start_outcome_unknown"
            : setupRecoveryExhausted
              ? "sandbox_command_start_recovery_exhausted"
              : providerFailureCode === PROVIDER_OVERLOAD_RECOVERY_CODE
                ? "provider_unavailable"
                : (providerFailureCode ?? recoveredClaimCode),
          retryable: !setupOutcomeUnknown && !setupRecoveryExhausted,
          ...(setupOutcomeUnknown ? { setupOutcome: "unknown", replay: "blocked" } : {}),
          ...(setupRecoveryExhausted
            ? {
                setupOutcome: "not_started",
                replay: "blocked",
                recoveryExhausted: true,
                providerRecoveryCount: SANDBOX_SETUP_RECOVERY_LIMIT,
              }
            : {}),
          ...(providerRecoveryCount !== undefined
            ? {
                databaseFailureCode: recoveredClaimCode,
                ...(!budgetFreeWait ? { providerRecoveryCount } : {}),
                ...(providerFailureCode === PROVIDER_OVERLOAD_RECOVERY_CODE
                  ? {
                      providerCondition: "overloaded",
                      maxProviderRecoveryCount: providerRecoveryLimit(providerFailureCode),
                      continueDelayMs: providerRecoveryContinueDelayMs,
                    }
                  : {}),
              }
            : {}),
          recoverySource: "workflow_activity_failure",
        },
        fromStatuses: ["running"],
      });
      if (recovery.action !== "recovering") return { action: "stale" };
      await publishDurableSessionEventsFn(bus, input.workspaceId, input.sessionId, recovery.events);
      await refreshQueuedTurnsGauge(
        db,
        observability,
        countQueuedTurnsFn,
        recordTurnsQueuedGaugeFn,
      );
      return {
        action: "recovering",
        ...(continueDelayMs !== undefined ? { continueDelayMs } : {}),
      };
    }
    const trigger = await getSessionEventFn(db, input.workspaceId, turn.triggerEventId);
    const result = await applySessionTurnSettlementFn(db, input.workspaceId, {
      sessionId: input.sessionId,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId: input.attemptId,
      turnStatus: "failed",
      sessionStatus: "failed",
      activeTurnId: null,
      events: [
        {
          type: "turn.failed",
          payload: {
            triggerEventId: turn.triggerEventId,
            trigger: trigger?.payload ?? null,
            error: input.error ?? "Agent activity failed before it could report a terminal state.",
            // Validated again here: activity input is workflow history.
            ...(isTurnFailureCode(input.failureCode)
              ? {
                  code: input.failureCode,
                  ...(isTurnFailureOrigin(input.failureOrigin)
                    ? { failureOrigin: input.failureOrigin }
                    : {}),
                }
              : {}),
          },
        },
        { type: "session.status.changed", payload: { status: "failed" } },
      ],
    });
    if (result.action === "stale") {
      return { action: "stale" };
    }
    await publishDurableSessionEventsFn(bus, input.workspaceId, input.sessionId, result.events);
    await deliverFailedChildTurnToParentFn(
      { db, bus, settings, observability, wakeSessionWorkflow },
      input.workspaceId,
      input.sessionId,
      turn.id,
    );
    return { action: "failed" };
  }

  async function settleSessionInterruptions(
    input: SettleSessionInterruptionsInput,
  ): Promise<{ action: "paused" | "continue" | "stale" }> {
    const { db, bus, observability } = await services();
    const applied = await settleSessionAttemptInterruptionsFn(
      db,
      input.workspaceId,
      input.sessionId,
      input.attemptId,
    );
    if (applied.events.length > 0) {
      // The engine cancels the turn only once this activity returns, so it must
      // not wait for a slow broker to confirm events that are already durable.
      // The bus has them queued in order when the call returns.
      void publishDurableSessionEventsFn(
        bus,
        input.workspaceId,
        input.sessionId,
        applied.events,
      ).catch((error) => {
        observability.warn("session interruption event fanout failed", {
          "opengeni.session_id": input.sessionId,
          "opengeni.attempt_id": input.attemptId,
          error,
        });
      });
    }
    await refreshQueuedTurnsGauge(db, observability, countQueuedTurnsFn, recordTurnsQueuedGaugeFn);
    return { action: applied.action };
  }

  /**
   * Read-only, Postgres engine: the decision a settlement already applied
   * for this exact attempt (see appliedSessionAttemptInterruptionDecision).
   * A session loop that re-attaches to a running turn reads it when its own
   * settlement answers `stale`, so a cancel decided by a loop that stopped
   * before it cancelled the turn is still carried out. Temporal workflows
   * never call it: their history replays the settlement's result.
   */
  async function readAppliedSessionInterruption(
    input: SettleSessionInterruptionsInput,
  ): Promise<{ applied: "paused" | "continue" | null }> {
    const { db } = await services();
    return {
      applied: await appliedSessionAttemptInterruptionDecisionFn(
        db,
        input.workspaceId,
        input.sessionId,
        input.attemptId,
      ),
    };
  }

  /** Persist an exact activity-owned physical-quiescence proof through the
   * workflow control-activity retry policy. The DB transaction remains the
   * sole receipt/wake authority; duplicate signals and activity retries reuse
   * its attempt-scoped idempotency key. */
  async function persistSessionAttemptQuiescence(
    input: PersistSessionAttemptQuiescenceInput,
  ): Promise<void> {
    const { db, bus, observability } = await services();
    const events = await markSessionAttemptQuiescedFn(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      attemptId: input.attemptId,
      temporalWorkflowId: input.workflowId,
      temporalWorkflowRunId: input.workflowRunId,
      temporalActivityId: input.activityId,
      allowUninterrupted: true,
    });
    try {
      await publishDurableSessionEventsFn(bus, input.workspaceId, input.sessionId, events);
    } catch (error) {
      // The receipt and exact workflow wake already committed atomically in
      // Postgres. NATS is best-effort live fanout and must not keep this
      // control activity retrying or delay receipt-gated admission.
      observability.error("session-attempt quiescence event fanout failed", {
        "opengeni.session_id": input.sessionId,
        "opengeni.attempt_id": input.attemptId,
        error,
      });
    }
  }

  async function reconcileSessionAttemptQuiescenceActivity(
    input: ReconcileSessionAttemptQuiescenceInput,
  ): Promise<ReconcileSessionAttemptQuiescenceResult> {
    const { db, bus, inspectSessionAttemptActivity, settings } = await services();
    const activityRef = await getSessionAttemptActivityRefFn(db, {
      ...input,
      temporalWorkflowId: input.workflowId,
    });
    if (!activityRef) return { action: "stale" };
    if (!activityRef.quiesced) {
      if (!inspectSessionAttemptActivity) return { action: "pending" };
      const state = await inspectSessionAttemptActivity(activityRef);
      if (state === "pending") return { action: "pending" };
    }
    const result = await reconcileSessionAttemptQuiescenceFn(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      attemptId: input.attemptId,
      temporalWorkflowId: input.workflowId,
      temporalWorkflowRunId: activityRef.workflowRunId,
      temporalActivityId: activityRef.activityId,
      activitySettled: true,
      // A worker-shutdown closure's process has exited once this has passed.
      workerProcessExitDeadlineMs: resolveWorkerShutdownTiming("turn", settings)
        .processExitDeadlineMs,
    });
    if (result.events.length > 0) {
      await publishDurableSessionEventsFn(
        bus,
        input.workspaceId,
        input.sessionId,
        result.events,
      ).catch(() => undefined);
    }
    return { action: result.action };
  }

  /** A new authenticated inspection, never trust the earlier observer hint.
   * The DB seam independently revalidates the entire stored/current identity,
   * control and both writer predicates under canonical locks before closing. */
  async function reconcileSettledSessionAttemptActivity(
    input: ReconcileSettledSessionAttemptInput,
  ): Promise<ReconcileSettledSessionAttemptResult> {
    const { db, bus, inspectSessionAttemptActivity, settings, observability, wakeSessionWorkflow } =
      await services();
    const ref = await getSessionAttemptActivityRefFn(db, {
      ...input,
      temporalWorkflowId: input.workflowId,
    });
    if (!ref || ref.workflowRunId !== input.workflowRunId || ref.activityId !== input.activityId)
      return { action: "stale" };
    if (!inspectSessionAttemptActivity) return { action: "pending" };
    try {
      if ((await inspectSessionAttemptActivity(ref)) !== "settled") return { action: "pending" };
    } catch (error) {
      if (error instanceof CancelledFailure) throw error;
      if (currentActivityContext()?.cancellationSignal.aborted)
        throw new CancelledFailure("Settled-owner reconciliation cancelled");
      return { action: "pending" };
    }
    if (currentActivityContext()?.cancellationSignal.aborted)
      throw new CancelledFailure("Settled-owner reconciliation cancelled");
    const result = await reconcileSettledSessionAttemptFn(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      attemptId: input.attemptId,
      executionGeneration: input.executionGeneration,
      temporalWorkflowId: ref.workflowId,
      temporalWorkflowRunId: ref.workflowRunId,
      temporalActivityId: ref.activityId,
      activitySettled: true,
      maxRedispatches: WORKER_DEATH_MAX_REDISPATCHES,
    });
    // Atomic Postgres recovery/quiescence/wake truth is already sufficient if
    // live fanout fails. It must not be replaced by an observer-only wake.
    if (result.events.length > 0)
      await publishDurableSessionEventsFn(
        bus,
        input.workspaceId,
        input.sessionId,
        result.events,
      ).catch(() => undefined);
    if (result.action === "exceeded")
      await deliverFailedChildTurnToParentFn(
        { db, bus, settings, observability, wakeSessionWorkflow },
        input.workspaceId,
        input.sessionId,
        result.turnId,
      );
    return { action: result.action };
  }

  /**
   * Recover the same current inference when its worker dies without completing
   * a graceful checkpoint (heartbeat timeout, SIGKILL, OOM, or node loss).
   * Durable conversation truth and the original trigger stay attached to the
   * same turn; recovery creates a new fenced attempt, never a prompt-queue row
   * or a synthetic resume message. Repeated worker deaths are bounded per turn.
   *
   * With `returned`, no worker died: the attempt's activity ended without
   * settling its turn. The turn is recovered the same way, after a pause, within
   * a bound of its own.
   */
  async function recoverDispatch(input: RecoverDispatchInput): Promise<RecoverDispatchResult> {
    const { settings, db, bus, observability, wakeSessionWorkflow } = await services();
    // The ended attempt may have made a response's usage durable before its
    // ledger writes. Settle them now (idempotent per source), also for a turn
    // that gets no further attempt.
    await settleOwedModelUsage(
      { settings, db, observability },
      { workspaceId: input.workspaceId, sessionId: input.sessionId, attemptId: input.attemptId },
      input.returned ? "attempt_returned" : "worker_death",
    );
    const result = await recoverSessionDispatchFn(db, input.workspaceId, {
      sessionId: input.sessionId,
      attemptId: input.attemptId,
      timeoutType: input.timeoutType,
      maxRedispatches: WORKER_DEATH_MAX_REDISPATCHES,
      ...(input.returned ? { returned: input.returned } : {}),
    });
    if (result.action === "stale") {
      await handOverSettledWait(db, bus, input, result.activeTurnId, result.turnStatus);
      return { action: result.action };
    }
    if (result.action === "unclaimed") return { action: result.action };
    const outcome = result.action === "exceeded" ? "exhausted" : "recovering";
    if (input.returned) recordReturnedAttemptMetrics(observability, outcome);
    else
      recordWorkerDeathRecoveryMetricsFn(observability, {
        outcome,
        timeoutType: input.timeoutType,
      });
    await publishDurableSessionEventsFn(bus, input.workspaceId, input.sessionId, result.events);
    await refreshQueuedTurnsGauge(db, observability, countQueuedTurnsFn, recordTurnsQueuedGaugeFn);
    if (result.action === "exceeded") {
      await deliverFailedChildTurnToParentFn(
        { db, bus, settings, observability, wakeSessionWorkflow },
        input.workspaceId,
        input.sessionId,
        result.turnId,
      );
      return {
        action: "exceeded",
        turnId: result.turnId,
        redispatches: result.redispatches,
      };
    }
    return {
      action: "recovering",
      turnId: result.turnId,
      redispatches: result.redispatches,
    };
  }

  /**
   * Finish a retryable MCP timeout checkpoint that escaped a recovered turn's
   * activity before any model request. Temporal carries the immutable turn
   * identity in ApplicationFailure details; this activity re-reads and fences
   * every field before mutating the exact still-owned attempt. A checkpoint
   * that committed before event fanout failed is already recovering and
   * therefore returns stale without another event or child callback.
   */
  async function recoverEscapedMcpTimeout(
    input: RecoverEscapedMcpTimeoutInput,
  ): Promise<RecoverEscapedMcpTimeoutResult> {
    const { db, bus, observability } = await services();
    const turn = await getSessionTurnForAttemptFn(
      db,
      input.workspaceId,
      input.sessionId,
      input.attemptId,
    );
    if (!turn) return { action: "stale" };
    if (
      turn.id !== input.turnId ||
      turn.triggerEventId !== input.triggerEventId ||
      turn.executionGeneration !== input.executionGeneration ||
      input.executionGeneration <= 1 ||
      input.providerRecoveryCount !== providerRecoveryCountFromMetadata(turn.metadata) + 1 ||
      input.providerRecoveryCount > MAX_AUTOMATIC_PROVIDER_RECOVERIES
    ) {
      return { action: "ineligible" };
    }
    const recovery = await requestSessionTurnRecoveryFn(db, input.workspaceId, {
      sessionId: input.sessionId,
      turnId: input.turnId,
      triggerEventId: input.triggerEventId,
      attemptId: input.attemptId,
      reason: "mcp_transport_timeout",
      providerRecoveryCount: input.providerRecoveryCount,
      retryAfterMs: input.continueDelayMs,
      detail: {
        code: "mcp_transport_timeout",
        retryable: true,
        continueDelayMs: input.continueDelayMs,
        providerRecoveryCount: input.providerRecoveryCount,
        recoverySource: "workflow_activity_failure",
      },
      fromStatuses: ["running"],
    });
    if (recovery.action !== "recovering") {
      return { action: "stale" };
    }
    await publishDurableSessionEventsFn(bus, input.workspaceId, input.sessionId, recovery.events);
    await refreshQueuedTurnsGauge(db, observability, countQueuedTurnsFn, recordTurnsQueuedGaugeFn);
    return { action: "recovering" };
  }

  async function peekSessionWork(input: PeekSessionWorkInput) {
    const { db, bus, observability, inspectSessionAttemptActivity } = await services();
    // Already scheduled activities retain their old input across workflow upgrades.
    // Resolve its workspace scope exactly as the legacy DB path did, then use the
    // observer path so absent rows and a still-owned attempt are observations.
    const observerAccountId =
      input.observerAccountId ?? (await getWorkspaceFn(db, input.workspaceId))?.accountId;
    const unavailable = async () =>
      input.includeDeletion &&
      (await isSessionDefinitivelyDeletedFn(
        db,
        input.workspaceId,
        input.sessionId,
        observerAccountId,
      ))
        ? ({ kind: "deleted" } as const)
        : ({ kind: "unavailable" } as const);
    if (!observerAccountId) return await unavailable();
    let peek = await peekSessionWorkFn(
      db,
      input.workspaceId,
      input.sessionId,
      input.includeAdmissionFence,
      observerAccountId,
    );
    if (peek.kind === "unavailable") return await unavailable();
    if (peek.kind === "admission-blocked" && peek.reason === "sandbox_setup_outcome_unknown") {
      const ref = peek.ref;
      if (ref && "turnId" in ref && "attemptId" in ref) {
        const settled = await reconcileCompletedSandboxSetupFn(db, {
          accountId: observerAccountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: ref.turnId,
          attemptId: ref.attemptId,
        });
        if (settled.events.length > 0)
          await publishDurableSessionEventsFn(
            bus,
            input.workspaceId,
            input.sessionId,
            settled.events,
          );
        if (settled.reconciled)
          peek = await peekSessionWorkFn(
            db,
            input.workspaceId,
            input.sessionId,
            input.includeAdmissionFence,
            observerAccountId,
          );
      }
    }
    if (peek.kind === "attempt-owned") {
      // Observation never revokes a writer or recovers a live owner. In
      // particular, a settled Temporal activity is not physical-writer proof.
      let ownerActivityState: "pending" | "settled" | "unknown" = "unknown";
      if (inspectSessionAttemptActivity) {
        try {
          ownerActivityState = await inspectSessionAttemptActivity(peek.activityRef);
        } catch (error) {
          if (error instanceof CancelledFailure) throw error;
          if (currentActivityContext()?.cancellationSignal.aborted)
            throw new CancelledFailure("Control observation cancelled");
          // This optional metadata observation grants no recovery authority.
          // An unavailable inspector must not pin the control activity in
          // retries and prevent a fresh Pause/owner/visibility observation.
          // Database reads below remain outside this catch and retry normally.
        }
      }
      if (currentActivityContext()?.cancellationSignal.aborted)
        throw new CancelledFailure("Control observation cancelled");
      const current = await peekSessionWorkFn(
        db,
        input.workspaceId,
        input.sessionId,
        input.includeAdmissionFence,
        observerAccountId,
      );
      if (
        current.kind !== "attempt-owned" ||
        current.turnId !== peek.turnId ||
        current.attemptId !== peek.attemptId ||
        current.executionGeneration !== peek.executionGeneration ||
        current.activityRef.workflowId !== peek.activityRef.workflowId ||
        current.activityRef.workflowRunId !== peek.activityRef.workflowRunId ||
        current.activityRef.activityId !== peek.activityRef.activityId
      )
        return current;
      return { ...current, ownerActivityState };
    }
    await refreshQueuedTurnsGauge(db, observability, countQueuedTurnsFn, recordTurnsQueuedGaugeFn);
    return peek;
  }

  async function settleSessionInputWait(
    input: SettleSessionInputWaitInput,
  ): Promise<SettleSessionInputWaitResult> {
    const { db, bus } = await services();
    const result = await settleSessionInputWaitFn(db, input);
    if (result.events.length > 0) {
      await publishDurableSessionEventsFn(bus, input.workspaceId, input.sessionId, result.events);
    }
    return { action: result.action };
  }

  async function expireSessionHumanInput(
    input: ExpireSessionHumanInputInput,
  ): Promise<ExpireSessionHumanInputResult> {
    const { db, bus } = await services();
    const result = await expireSessionHumanInputRequestFn(db, input);
    if (result.action === "not_found") return { action: "not_found" };
    if (result.events.length > 0) {
      await publishDurableSessionEventsFn(bus, input.workspaceId, input.sessionId, result.events);
    }
    return {
      action: result.request.status === "expired" ? "expired" : "stale",
    };
  }

  async function expireSessionInteractionIntervention(
    input: ExpireSessionInteractionInterventionInput,
  ): Promise<ExpireSessionInteractionInterventionResult> {
    const { db, bus, observability } = await services();
    const result = await expireSessionInteractionInterventionFn(db, input);
    if (result.action === "expired" && result.intervention) {
      // The unanswered-handoff timer settles here, never through the API.
      interactionInterventionMetricObserver(observability)({
        kind: result.intervention.kind,
        outcome: "expired",
        waitMs: Date.now() - result.intervention.createdAt.getTime(),
      });
    }
    if (result.events.length > 0) {
      await publishDurableSessionEventsFn(bus, input.workspaceId, input.sessionId, result.events);
    }
    return { action: result.action };
  }

  /** A scheduled run's approval timeout answers for its unanswered human wait. */
  async function expireScheduledRunHumanWait(
    input: ExpireScheduledRunHumanWaitInput,
  ): Promise<ExpireScheduledRunHumanWaitResult> {
    const { db, bus } = await services();
    const result = await expireScheduledRunHumanWaitFn(db, input);
    if (result.events.length > 0) {
      await publishDurableSessionEventsFn(bus, input.workspaceId, input.sessionId, result.events);
    }
    return { action: result.action };
  }

  async function markSessionIdle(input: MarkSessionIdleInput): Promise<void> {
    const { db, bus, settings, observability, wakeSessionWorkflow } = await services();
    // The session's work is settled: finish any of its recent responses whose
    // ledger writes are still owed (for example a turn whose billing failed
    // and whose failure settlement could not finish them either).
    await settleOwedModelUsage(
      { settings, db, observability },
      {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        since: new Date(Date.now() - OWED_MODEL_USAGE_IDLE_WINDOW_MS),
      },
      "session_idle",
    );
    let settled: Awaited<ReturnType<typeof settleSessionIdleWithParentOutbox>>;
    try {
      settled = await settleSessionIdleWithParentOutboxFn(db, input.workspaceId, input.sessionId);
    } catch (error) {
      // Deletion can commit after the last workflow peek, including while this
      // activity is already retrying. Do not parse error text or turn an RLS-
      // hidden row into a terminal result: re-prove absence in worker scope.
      if (await isSessionDefinitivelyDeletedFn(db, input.workspaceId, input.sessionId)) return;
      throw error;
    }
    if (settled.events.length > 0) {
      await publishDurableSessionEventsFn(bus, input.workspaceId, input.sessionId, settled.events);
    }
    await refreshQueuedTurnsGauge(db, observability, countQueuedTurnsFn, recordTurnsQueuedGaugeFn);
    if (settled.action === "stale" || !settled.notifyParent) {
      return;
    }
    // The idle transaction distinguishes parked wait/goal obligations from
    // completed work. Only a terminal idle boundary may notify the parent;
    // workflow closure while waiting retains its durable wake without a result.
    await notifyParentOfChildIdleFn(
      { db, bus, settings, observability, wakeSessionWorkflow },
      input.workspaceId,
      input.sessionId,
      settled.episodeKey,
    );
  }

  async function settleUnlessDeleted<T>(
    input: { workspaceId: string; sessionId: string; accountId?: string },
    deletedResult: T,
    settle: () => Promise<T>,
  ): Promise<T> {
    try {
      return await settle();
    } catch (error) {
      const { db } = await services();
      if (
        await isSessionDefinitivelyDeletedFn(
          db,
          input.workspaceId,
          input.sessionId,
          input.accountId,
        )
      )
        return deletedResult;
      throw error;
    }
  }

  /**
   * An archived (or archiving) or imported session refuses every turn,
   * attempt and wake write in the database, so a control write that failed
   * against one fails identically on every Temporal retry. Re-prove that state
   * in worker scope (never from error text), log what the database refused,
   * and end the activity with a non-retryable failure the session workflow
   * handles by closing. Any other failure is rethrown unchanged and retries.
   */
  async function failNonRetryableIfReadOnly<T>(
    input: { accountId: string; workspaceId: string; sessionId: string },
    activityName: string,
    settle: () => Promise<T>,
  ): Promise<T> {
    try {
      return await settle();
    } catch (error) {
      if (error instanceof CancelledFailure) throw error;
      const { db, observability } = await services();
      // A failed proof read is no proof: keep the original failure (and its
      // ordinary retry) rather than replacing it with the probe's error.
      const readOnly = await isSessionExecutionReadOnlyFn(db, input).catch(() => false);
      if (!readOnly) throw error;
      try {
        observability.warn(sessionReadOnlyRefusalLog(activityName, error), {
          "opengeni.session_id": input.sessionId,
        });
      } catch {
        // Logging must not turn a terminal outcome back into a retry.
      }
      throw ApplicationFailure.create({
        message: SESSION_READ_ONLY_FAILURE_MESSAGE,
        type: SESSION_READ_ONLY_FAILURE_TYPE,
        nonRetryable: true,
      });
    }
  }

  return {
    failSessionAttempt,
    // These can already be scheduled when quiescent deletion commits. In
    // particular, a late proof signal must not pin the workflow before its peek.
    settleSessionInterruptions: (input: SettleSessionInterruptionsInput) =>
      settleUnlessDeleted(input, { action: "stale" as const }, () =>
        settleSessionInterruptions(input),
      ),
    readAppliedSessionInterruption: (input: SettleSessionInterruptionsInput) =>
      settleUnlessDeleted(input, { applied: null }, () => readAppliedSessionInterruption(input)),
    // A late proof can also reach a session archived after its turn was
    // cancelled; its receipt can then never commit (see above).
    persistSessionAttemptQuiescence: (input: PersistSessionAttemptQuiescenceInput) =>
      failNonRetryableIfReadOnly(input, "persistSessionAttemptQuiescence", () =>
        settleUnlessDeleted(input, undefined, () => persistSessionAttemptQuiescence(input)),
      ),
    reconcileSessionAttemptQuiescence: (input: ReconcileSessionAttemptQuiescenceInput) =>
      failNonRetryableIfReadOnly(input, "reconcileSessionAttemptQuiescence", () =>
        reconcileSessionAttemptQuiescenceActivity(input),
      ),
    reconcileSettledSessionAttempt: reconcileSettledSessionAttemptActivity,
    recoverDispatch: (input: RecoverDispatchInput) =>
      settleUnlessDeleted(input, { action: "stale" as const }, () => recoverDispatch(input)),
    recoverEscapedMcpTimeout,
    peekSessionWork,
    settleSessionInputWait: (input: SettleSessionInputWaitInput) =>
      settleUnlessDeleted(input, { action: "stale" as const }, () => settleSessionInputWait(input)),
    expireSessionHumanInput,
    expireSessionInteractionIntervention,
    expireScheduledRunHumanWait,
    markSessionIdle,
  };
}

/** A constant reason our own PL/pgSQL raised (for example
 * `SESSION_ARCHIVED_READ_ONLY`), never driver prose that can quote data. */
const DATABASE_REASON_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

/** One operator-readable line naming what the database refused: the error
 * class, SQLSTATE, the fixed reason and the database functions that raised
 * it. Never SQL text, parameters or free-form messages. */
export function sessionReadOnlyRefusalLog(activityName: string, error: unknown): string {
  const sqlState = nestedPostgresSqlState(error);
  const reason = nestedPostgresMessage(error);
  const functions = safeDatabaseErrorFacts(error).plpgsql?.join(",");
  const name =
    error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name)
      ? error.name
      : "unknown";
  return (
    `Session control activity refused, session is read-only: activity=${activityName} error=${name}` +
    ` sqlState=${sqlState ?? "none"}` +
    (reason && DATABASE_REASON_CODE.test(reason) ? ` reason=${reason}` : "") +
    (functions ? ` functions=${functions}` : "")
  );
}

async function refreshQueuedTurnsGauge(
  db: ControlActivityServices["db"],
  observability: ControlActivityServices["observability"],
  countQueuedTurnsFn: typeof countQueuedTurns,
  recordTurnsQueuedGaugeFn: typeof recordTurnsQueuedGauge,
): Promise<void> {
  try {
    recordTurnsQueuedGaugeFn(observability, await countQueuedTurnsFn(db));
  } catch {
    // Best-effort telemetry; session state transitions remain authoritative.
  }
}
