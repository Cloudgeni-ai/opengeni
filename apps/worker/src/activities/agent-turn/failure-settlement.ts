import {
  FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE,
  OBJECT_STORAGE_UNAVAILABLE_CODE,
  isDependencyWait,
} from "./provider-recovery-policy";
import { attributedTurnRecoveryCause } from "./failure-attribution";
import {
  findJsonStringifyRefusal,
  unsupportedProtocolValueFailure,
} from "./protocol-value-failure";
import { recordSessionUsageLimitEvent } from "@opengeni/core";
import { reportSessionPersistenceFailure } from "./persistence-diagnostic";
import { shouldFallbackModelSocket } from "./persistent-transport-recovery";
import {
  requestSessionTurnRecovery as persistSessionTurnRecovery,
  readSessionTurnSandboxBoxNotSaved,
  recordUsageEvent,
  getActiveSessionHistoryItemsPaged,
  readLease,
  SandboxLeaseSupersededError,
  isSessionEventPersistenceError,
  SANDBOX_SETUP_RECOVERY_LIMIT,
  SubscriptionCoreCodexAccessLostError,
  SubscriptionCoreCodexSourceDisconnectedError,
  SubscriptionCoreCodexSourceUnavailableError,
  SubscriptionCoreCodexRequestOutcomeUnknownError,
  isSubscriptionCoreCodexSourceDisconnected,
  SubscriptionCoreCodexLeaseLostError,
  readSessionTurnToolProgressRecoveryState,
  isSessionCompactionRequested,
  getSession,
  recordCapacityReleaseRefusal,
  sandboxCapacityLine,
  slowCapacityReleaseLine,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import {
  maxTurnsExceededRunState,
  isCustomerMcpServerFailure,
  isModalTaskExecStartPreDispatchUnavailableError,
  isModalCommandStartOutcomeUnknownError,
  isProviderCommandObservationUnavailableError,
  isRoutingMutationOutcomeUnknownError,
  toolCallCommandNotStartedCallIds,
  UnsupportedProtocolJsonValueError,
} from "@opengeni/runtime";
import { ApplicationFailure, CancelledFailure } from "@temporalio/activity";

import { TurnExecutionPolicyDefinitionMismatchError, type Settings } from "@opengeni/config";
import {
  CodexReloginRequired,
  CodexStreamingTerminalError,
  classifyCodexEncryptedArtifactRejection,
  classifyCodexEntitlementRejection,
  classifyCodexUsageLimitError,
  isCodexTransportError,
} from "@opengeni/codex";

import { TurnAttemptFencedError } from "../turn-attempt-fenced";
import { deliverFailedChildTurnToParent } from "../parent-wake";
import type {
  TurnActivityServices as ActivityServices,
  PreClaimFailureDetail,
  RunAgentTurnInput,
  RunAgentTurnResult,
} from "../types";
import { CodexCredentialLeaseLostError, createTurnCredentialLeases } from "./credential-leases";
import {
  SubscriptionCoreCodexTurnError,
  subscriptionCoreAccountRefusedFailure,
  subscriptionCoreLeaseBusyChain,
  subscriptionCoreLeaseBusyDelayMs,
  subscriptionCoreLeaseBusyExhaustedFailure,
} from "./codex-core-errors";
import { recordCoreCodexRefusal } from "./codex-core-settlement";
import { failOverCoreCodexTurn } from "./codex-core-failover";
import { createTurnHistorySink } from "./history-sink";
import { SandboxBoxNotSavedError } from "./sandbox-setup-agent-failure";

import { BudgetExhaustedError, sessionUsageLimitStopEvents } from "./admission";
import { codedUnstartedTurnFailure, unstartedTurnFailureDetail } from "./unstarted-turn-failure";
import {
  SESSION_USAGE_CUSTODY_PENDING,
  SESSION_USAGE_CUSTODY_RECHECK_MS,
  sessionUsageCustodyPending,
} from "./session-usage-custody";
import {
  automaticRecoveryUnavailableFailure,
  providerRecoveryExhaustedFailure,
  withModelRoutePresentation,
  postClaimDatabaseRecoveryFailure,
  providerRecoveryResult,
  providerRecoveryCode,
  isProviderUnreachableFailure,
  providerRecoveryLimit,
  PROVIDER_OVERLOAD_RECOVERY_CODE,
  modelSocketFallbackRecoveryLimit,
  providerRetryAfterMs,
  sandboxCapacityRefusal,
  SANDBOX_CAPACITY_UNAVAILABLE_CODE,
  escapedMcpTimeoutRecoveryFailure,
  preClaimAdmissionFailure,
  isWorkerShutdownCancellation,
  isSandboxMachineReplacing,
  sandboxLifecycleTransitionDiagnostic,
  sandboxRouteTransitionCode,
  safeErrorDiagnostic,
  agentRunFailurePayload,
  agentRunRecoveryFailurePayload,
  classifyCodexCredentialFailure,
  codexUsageLimitFailurePayload,
  compactionFailureTurnEventPayload,
  compactionFailureReason,
  compactionFailureReasonFromError,
} from "./errors";
import { workerConnectivity } from "./worker-connectivity";
import { selectRejectedProviderArtifactHistoryIds } from "./history";
import { waitForTurnFinalizerStep, turnFinalizerCancellationSignal } from "./quiescence";
import {
  SandboxDeadlineRotationError,
  turnOperationCancellationFailure,
  ORGANIZATION_SANDBOX_CAPACITY_RETRY_MS,
  sandboxDeadlineRotationRecoveryDelayMs,
} from "./sandbox-provision";
import type {
  AttemptIdentityState,
  BillingState,
  CodexSubscriptionCoreTurn,
  EventingState,
  ProviderTurnState,
  TurnControlState,
} from "./turn-context";
import type { createCoreCodexRequests } from "./codex-core-requests";
import { XAI_CORE_REFUSAL } from "./xai-core";
import { ANTIGRAVITY_CORE_REFUSAL } from "./antigravity-core";
import { settleCoreSubscriptionRefusal } from "./subscription-core-settlement";
import { claudeCoreRefusal } from "./claude-core";
import {
  coreLanesRecoverAfterCheckpoint,
  coreRequestOutcomeUnknownFailure,
} from "./subscription-core-requests";

import {
  providerRecoveryCause,
  recordProviderRecoveryOutcome,
  turnRecoveryCauseForCode,
} from "./provider-recovery-metrics";
import { errorMessage } from "@opengeni/contracts/values";
import { API_KEY_CAPACITY_WAIT_BINDING } from "../subscription-core-codex-waits";
import { parkProviderCapacityTurn } from "./subscription-core-capacity";

export type TurnFailureDeps = {
  error: unknown;
  input: RunAgentTurnInput;
  settings: Settings;
  db: ActivityServices["db"];
  bus: ActivityServices["bus"];
  observability: ActivityServices["observability"];
  wakeSessionWorkflow: ActivityServices["wakeSessionWorkflow"];
  /** Typed capacity-wake signals of core waiters (a refusal's joined observations may wake them). */
  signalCodexCapacityWorkflow?: ActivityServices["signalCodexCapacityWorkflow"];
  cancellationSignal: AbortSignal | undefined;
  sandboxRotationController: AbortController;
  noteCancellationRequested: () => void;
  codexWorkspaceKey: string;
  control: TurnControlState;
  attempt: AttemptIdentityState;
  billingState: BillingState;
  eventing: EventingState;
  providerTurn: ProviderTurnState;
  leases: ReturnType<typeof createTurnCredentialLeases>;
  historySink: ReturnType<typeof createTurnHistorySink>;
  claimedResult: (
    result: Omit<
      Extract<RunAgentTurnResult, { status: Exclude<RunAgentTurnResult["status"], "unclaimed"> }>,
      "turnId" | "attemptId"
    >,
  ) => RunAgentTurnResult;
  flushRuntimeBatcher: () => Promise<void>;
  acknowledgeLostAttemptOwnership: () => void;
  acknowledgeRecoveryQuiescence: () => void;
};

export type CodexDefinitiveFailureDisposition = "failover" | "wait" | "terminal";

export async function settleTurnFailure(deps: TurnFailureDeps): Promise<RunAgentTurnResult> {
  try {
    return await settleTurnFailureInAttempt(deps);
  } catch (error) {
    if (
      deps.control.activityStatus === "recovering" &&
      error instanceof ApplicationFailure &&
      error.type === "OpenGeniPostClaimDatabaseRecovery"
    )
      throw error;
    // Connectivity can disappear while settling an unrelated run error too.
    // Do not overwrite a possibly committed settlement; the control lane
    // re-reads exact ownership and becomes a stale no-op if it already closed.
    if (deps.attempt.turnId && deps.attempt.triggerEventId) {
      const recovery = postClaimDatabaseRecoveryFailure({
        // A failed rollback/terminal write must not erase no-replay evidence
        // from the failure we were settling (notably unknown tool effects).
        error: new AggregateError([error, deps.error], "Turn failure settlement failed"),
        turnId: deps.attempt.turnId,
        triggerEventId: deps.attempt.triggerEventId,
        executionGeneration: deps.attempt.executionGeneration,
        requireDatabaseProvenance: true,
      });
      if (recovery) {
        deps.control.activityStatus = "recovering";
        deps.control.turnMetricOutcome = "recovering";
        deps.control.turnRecoveryCause = "database";
        deps.control.activityError = error;
        throw recovery;
      }
    }
    throw error;
  }
}

async function settleTurnFailureInAttempt(deps: TurnFailureDeps): Promise<RunAgentTurnResult> {
  if (deps.settings.environment === "local" && deps.error instanceof Error) {
    // Keep local startup failures diagnosable without logging error messages,
    // absolute host paths, prompts, credentials, or provider response bodies.
    const locations = (deps.error.stack ?? "")
      .split("\n")
      .slice(1)
      .flatMap((line) => line.match(/(?:apps|packages)\/[A-Za-z0-9_./-]+:\d+:\d+/g) ?? [])
      .slice(0, 8);
    console.error(JSON.stringify({ message: "Local turn failure source locations", locations }));
  }
  const {
    input,
    settings,
    db,
    bus,
    observability,
    wakeSessionWorkflow,
    cancellationSignal,
    sandboxRotationController,
    noteCancellationRequested,
    codexWorkspaceKey,
    control,
    attempt,
    billingState,
    eventing,
    providerTurn,
    leases,
    historySink,
    claimedResult,
    flushRuntimeBatcher,
    acknowledgeLostAttemptOwnership,
    acknowledgeRecoveryQuiescence,
  } = deps;
  // A turn whose own box replacement cannot be saved stops instead of
  // waiting (see sandboxBoxNotSavedStop).
  const error = await sandboxBoxNotSavedStop(deps);
  // Attribution only: a required tool server the customer attached failed
  // setup. Read by the terminal turn metric; never changes this settlement.
  control.customerToolServerFailure = isCustomerMcpServerFailure(error);
  // A refused socket applies to the entire logical turn, including recovery
  // caused later by a lease, tool, or worker interruption rather than a model.
  const requestTurnRecovery: typeof persistSessionTurnRecovery = (
    database,
    workspaceId,
    recovery,
  ) =>
    persistSessionTurnRecovery(database, workspaceId, {
      ...recovery,
      ...(providerTurn.persistentModelTransportHttpOnly
        ? { persistentModelTransportHttpOnly: true as const }
        : {}),
    });
  // Capture before any recovery/checkpoint DB operation can fail again.
  if (isSessionEventPersistenceError(error)) {
    reportSessionPersistenceFailure(observability, error, {
      sessionId: input.sessionId,
      ...(attempt.turnId ? { turnId: attempt.turnId } : {}),
      attemptId: input.attemptId,
    });
  }
  // Graceful worker shutdown (deploy / rollout restart): checkpoint the
  // same current inference for a new fenced attempt instead of failing the
  // session. Conversation truth is already persisted per model response;
  // the final reconcile bounds loss to the one in-flight model step.
  //
  // The branch deliberately does NOT require turn.started to have been
  // published: a shutdown landing during setup (claim/billing, before the
  // turn visibly started) must also recover, not fail the session. In that
  // early case nothing ran, so the new attempt uses the original trigger.
  // The turn id falls
  // back to the workflow-claimed turn when the local lookup had not
  // finished yet.
  const recoveryTurnId = attempt.turnId;
  // Unlike proven pre-dispatch failure, a genuine SDK Start/Wait uncertainty
  // cannot reconstruct setup on a replacement attempt. The exact command and
  // writer remain retained by sandbox-runtime; the logical turn is parked as
  // recovering with a durable no-replay marker, not failed or completed.
  const observationUnavailable = isProviderCommandObservationUnavailableError(error);
  if (
    (isModalCommandStartOutcomeUnknownError(error) || observationUnavailable) &&
    recoveryTurnId &&
    attempt.triggerEventId &&
    attempt.executionGeneration > 0
  ) {
    let recovery: Awaited<ReturnType<typeof requestTurnRecovery>>;
    try {
      if (eventing.turnStartedPublished) {
        await flushRuntimeBatcher();
        await historySink.reconcileConversationTruth({ requireDurable: true });
      }
      recovery = await requestTurnRecovery(db, input.workspaceId, {
        sessionId: input.sessionId,
        turnId: recoveryTurnId,
        triggerEventId: attempt.triggerEventId,
        attemptId: input.attemptId,
        reason: observationUnavailable
          ? "sandbox_command_observation_unavailable"
          : "sandbox_command_start_outcome_unknown",
        sandboxSetupOutcomeUnknown: true,
        detail: {
          code: observationUnavailable
            ? "sandbox_command_observation_unavailable"
            : "sandbox_command_start_outcome_unknown",
          retryable: false,
          setupOutcome: "unknown",
          replay: "blocked",
          providerRecoveryCount: attempt.providerRecoveryCount,
        },
      });
    } catch (checkpointError) {
      const databaseRecovery = postClaimDatabaseRecoveryFailure({
        error: checkpointError,
        turnId: recoveryTurnId,
        triggerEventId: attempt.triggerEventId,
        executionGeneration: attempt.executionGeneration,
        sandboxSetupOutcomeUnknown: true,
      });
      if (!databaseRecovery) throw checkpointError;
      control.activityStatus = "recovering";
      control.turnMetricOutcome = "recovering";
      control.turnRecoveryCause = "database";
      control.activityError = error;
      throw databaseRecovery;
    }
    if (recovery.action === "stale") {
      acknowledgeLostAttemptOwnership();
      control.activityStatus = "cancelled";
      control.turnMetricOutcome = "cancelled";
      return claimedResult({ status: "cancelled" });
    }
    acknowledgeRecoveryQuiescence();
    await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, recovery.events);
    control.activityStatus = "recovering";
    control.turnMetricOutcome = "recovering";
    control.turnRecoveryCause = "sandbox";
    control.activityError = error;
    return claimedResult({ status: "recovering", deferredUntilWake: true });
  }
  // Call-scoped proof that an in-flight exec_command never dispatched its
  // command: the provider's typed pre-dispatch refusal in the error, or a call
  // whose every operation was still waiting for (or had failed in) sandbox
  // resolution, which settling closes so it never dispatches later. Those
  // calls settle as not started (replay safe), never unknown, whether this
  // turn recovers or fails.
  const commandCallsNotStarted = (): string[] =>
    isRoutingMutationOutcomeUnknownError(error)
      ? []
      : [
          ...new Set([
            ...toolCallCommandNotStartedCallIds(error),
            ...(eventing.toolCancellationFenceRef?.current?.settleCommandCallsNotStarted?.() ?? []),
          ]),
        ];
  // A true epoch supersession and a provider lifecycle transition are both
  // recoverable control-plane states, never session failures. A rotation
  // persists an exact group/epoch wait marker so the workflow parks before
  // another turn-worker dispatch; shorter non-rotation transitions retain
  // their existing paced retry. A command still waiting for the box (for
  // example while setup found it could not start programs and asked for its
  // replacement) never reached it, so it settles as not started.
  const lifecycleTransition = sandboxLifecycleTransitionDiagnostic(error);
  const leaseControlError =
    error instanceof SandboxLeaseSupersededError ? error : lifecycleTransition;
  if (leaseControlError && recoveryTurnId) {
    try {
      const fencedLease = await readLease(
        db,
        input.workspaceId,
        leaseControlError.sandboxGroupId,
      ).catch(() => null);
      const rotationPending =
        fencedLease?.rotationRequestedAt != null ||
        lifecycleTransition?.reason === "rotation_in_progress";
      const transitionPending = lifecycleTransition !== null || rotationPending;
      const deadlineRotationPending =
        rotationPending && fencedLease?.rotationReason === "provider_deadline";
      const sandboxLifecycleWait = rotationPending
        ? {
            version: 1 as const,
            sandboxGroupId: leaseControlError.sandboxGroupId,
            leaseEpoch: fencedLease?.leaseEpoch ?? leaseControlError.leaseEpoch,
            reason: "rotation_in_progress" as const,
          }
        : undefined;
      // The organization already runs as many boxes as its plan allows: the
      // turn waits for one of its own boxes to drain, a designed wait with no
      // retry budget rather than a sandbox fault.
      const organizationLimitPark =
        !sandboxLifecycleWait && lifecycleTransition?.reason === "organization_sandbox_capacity";
      const transitionRetryAfterMs =
        transitionPending && !sandboxLifecycleWait
          ? organizationLimitPark
            ? ORGANIZATION_SANDBOX_CAPACITY_RETRY_MS
            : sandboxDeadlineRotationRecoveryDelayMs(settings)
          : undefined;
      const notStartedToolCallIds = commandCallsNotStarted();
      const recovery = await requestTurnRecovery(db, input.workspaceId, {
        sessionId: input.sessionId,
        turnId: recoveryTurnId,
        triggerEventId: attempt.triggerEventId!,
        attemptId: input.attemptId,
        reason: deadlineRotationPending
          ? "sandbox_deadline_rotation"
          : lifecycleTransition !== null
            ? "sandbox_lifecycle_transition"
            : "sandbox_lease_superseded",
        ...(transitionPending
          ? {
              detail: {
                sandboxGroupId: leaseControlError.sandboxGroupId,
                leaseEpoch: leaseControlError.leaseEpoch,
                ...(rotationPending
                  ? {
                      rotationReason: fencedLease?.rotationReason ?? "operator",
                    }
                  : {}),
                ...(lifecycleTransition ? { transitionReason: lifecycleTransition.reason } : {}),
                ...(lifecycleTransition?.organizationBoxLimit !== undefined
                  ? { organizationBoxLimit: lifecycleTransition.organizationBoxLimit }
                  : {}),
              },
            }
          : {}),
        ...(sandboxLifecycleWait ? { sandboxLifecycleWait } : {}),
        ...(transitionRetryAfterMs !== undefined ? { retryAfterMs: transitionRetryAfterMs } : {}),
        ...(notStartedToolCallIds.length > 0 ? { notStartedToolCallIds } : {}),
      });
      if (recovery.action === "stale") {
        acknowledgeLostAttemptOwnership();
        control.activityStatus = "cancelled";
        control.turnMetricOutcome = "cancelled";
        return claimedResult({ status: "cancelled" });
      }
      acknowledgeRecoveryQuiescence();
      await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, recovery.events);
      control.activityStatus = "recovering";
      control.turnMetricOutcome = "recovering";
      control.turnRecoveryCause = organizationLimitPark ? "organization_limit" : "sandbox";
      return claimedResult({
        status: "recovering",
        ...(transitionRetryAfterMs !== undefined
          ? { continueDelayMs: transitionRetryAfterMs }
          : {}),
      });
    } catch (recoveryError) {
      console.error("sandbox lifecycle recovery failed", safeErrorDiagnostic(recoveryError));
      throw recoveryError;
    }
  }
  // A route change can require a different home, filesystem root, or native
  // capability set than this attempt established. Preserve the completed attach
  // and every preceding model/tool receipt, close only the unresolved suffix,
  // and continue the SAME logical turn in a fresh attempt. That next attempt
  // starts from the committed pointer and establishes its route normally.
  const routeTransitionCode = sandboxRouteTransitionCode(error);
  // An earlier single model call in this task still owes its usage receipt
  // (a fenced custody marker, or an open one past the overdue window). This
  // is a wait for the owner to fill it or for maintenance to disclose it as
  // unpriced, never a turn failure: keep the turn and its durable history,
  // park it as recovering, and let the replacement attempt re-check
  // admission (database reads only) with the workflow's bounded backoff.
  // The blocked request was never sent, so nothing is replayed.
  if (
    sessionUsageCustodyPending(error) &&
    recoveryTurnId &&
    attempt.triggerEventId &&
    eventing.publish &&
    eventing.turnStartedPublished
  ) {
    recordSessionUsageLimitEvent(observability, "between_calls", "unavailable");
    let recovery: Awaited<ReturnType<typeof requestTurnRecovery>>;
    try {
      await flushRuntimeBatcher();
      await historySink.reconcileConversationTruth({ requireDurable: true });
      recovery = await requestTurnRecovery(db, input.workspaceId, {
        sessionId: input.sessionId,
        turnId: recoveryTurnId,
        triggerEventId: attempt.triggerEventId,
        attemptId: input.attemptId,
        reason: SESSION_USAGE_CUSTODY_PENDING,
        retryAfterMs: SESSION_USAGE_CUSTODY_RECHECK_MS,
        detail: {
          code: SESSION_USAGE_CUSTODY_PENDING,
          retryable: true,
          continueDelayMs: SESSION_USAGE_CUSTODY_RECHECK_MS,
        },
      });
    } catch (recoveryError) {
      const postClaimRecovery = postClaimDatabaseRecoveryFailure({
        error: recoveryError,
        turnId: recoveryTurnId,
        triggerEventId: attempt.triggerEventId,
        executionGeneration: attempt.executionGeneration,
      });
      if (postClaimRecovery) {
        control.activityStatus = "recovering";
        control.turnMetricOutcome = "recovering";
        control.turnRecoveryCause = "database";
        control.activityError = error;
        throw postClaimRecovery;
      }
      throw recoveryError;
    }
    if (recovery.action === "stale") {
      acknowledgeLostAttemptOwnership();
      control.activityStatus = "cancelled";
      control.turnMetricOutcome = "cancelled";
      return claimedResult({ status: "cancelled" });
    }
    if (recovery.action === "recovering") {
      acknowledgeRecoveryQuiescence();
      await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, recovery.events);
      control.activityStatus = "recovering";
      control.turnMetricOutcome = "recovering";
      control.turnRecoveryCause = "control";
      control.activityError = error;
      return claimedResult({
        status: "recovering",
        continueDelayMs: SESSION_USAGE_CUSTODY_RECHECK_MS,
      });
    }
  }
  if (routeTransitionCode && recoveryTurnId && eventing.publish && eventing.turnStartedPublished) {
    try {
      await flushRuntimeBatcher();
      await historySink.reconcileConversationTruth({ requireDurable: true });
      const recovery = await requestTurnRecovery(db, input.workspaceId, {
        sessionId: input.sessionId,
        turnId: recoveryTurnId,
        triggerEventId: attempt.triggerEventId!,
        attemptId: input.attemptId,
        reason: "sandbox_route_transition",
        detail: {
          code: routeTransitionCode,
          effectiveBoundary: "next_attempt",
        },
      });
      if (recovery.action === "stale") {
        acknowledgeLostAttemptOwnership();
        control.activityStatus = "cancelled";
        control.turnMetricOutcome = "cancelled";
        return claimedResult({ status: "cancelled" });
      }
      if (recovery.action !== "recovering") {
        throw new Error("Sandbox route transition could not recover the current turn");
      }
      acknowledgeRecoveryQuiescence();
      await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, recovery.events);
      control.activityStatus = "recovering";
      control.turnMetricOutcome = "recovering";
      // A swap or detach moved the active sandbox mid-turn: continuing on the
      // new route is the designed boundary, not a fault. Only a home backend
      // that still needs recovery is a sandbox problem.
      control.turnRecoveryCause =
        routeTransitionCode === "home_backend_recovery_pending" ? "sandbox" : "route_change";
      control.activityError = error;
      return claimedResult({ status: "recovering" });
    } catch (recoveryError) {
      console.error("sandbox route-transition recovery failed", safeErrorDiagnostic(recoveryError));
      throw recoveryError;
    }
  }
  if (
    sandboxRotationController.signal.aborted &&
    sandboxRotationController.signal.reason instanceof SandboxDeadlineRotationError &&
    !cancellationSignal?.aborted &&
    recoveryTurnId
  ) {
    try {
      await flushRuntimeBatcher();
      await historySink.reconcileConversationTruth({ requireDurable: true });
      const rotation = sandboxRotationController.signal.reason;
      const recovery = await requestTurnRecovery(db, input.workspaceId, {
        sessionId: input.sessionId,
        turnId: recoveryTurnId,
        triggerEventId: attempt.triggerEventId!,
        attemptId: input.attemptId,
        reason: "sandbox_deadline_rotation",
        detail: {
          sandboxGroupId: rotation.sandboxGroupId,
          leaseEpoch: rotation.leaseEpoch,
        },
        sandboxLifecycleWait: {
          version: 1,
          sandboxGroupId: rotation.sandboxGroupId,
          leaseEpoch: rotation.leaseEpoch,
          reason: "rotation_in_progress",
        },
      });
      if (recovery.action === "stale") {
        acknowledgeLostAttemptOwnership();
        control.activityStatus = "cancelled";
        control.turnMetricOutcome = "cancelled";
        return claimedResult({ status: "cancelled" });
      }
      acknowledgeRecoveryQuiescence();
      await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, recovery.events);
      control.activityStatus = "recovering";
      control.turnMetricOutcome = "recovering";
      control.turnRecoveryCause = "sandbox";
      return claimedResult({ status: "recovering" });
    } catch (recoveryError) {
      console.error(
        "sandbox deadline rotation recovery failed",
        safeErrorDiagnostic(recoveryError),
      );
      throw recoveryError;
    }
  }
  const cancellationFailure = turnOperationCancellationFailure(error);
  if (cancellationFailure && isWorkerShutdownCancellation(cancellationFailure) && recoveryTurnId) {
    try {
      await flushRuntimeBatcher();
      await historySink.reconcileConversationTruth();
      // An approval-decision rerun always replays its original trigger. The
      // decision is applied through the exact durable open-suffix receipt and
      // its paired history, so swapping the trigger for a resume notice could
      // drop the user's decision. Re-applying an already-consumed approval
      // re-enters at most the single approved step. Every approval-gated MCP
      // action crosses the durable execution-admission fence before provider
      // invocation, so a consumed step resumes as already-executed or
      // outcome-unknown rather than calling MCP again.
      const recovery = await requestTurnRecovery(db, input.workspaceId, {
        sessionId: input.sessionId,
        turnId: recoveryTurnId,
        triggerEventId: attempt.triggerEventId!,
        attemptId: input.attemptId,
        reason: "worker_shutdown",
      });
      if (recovery.action === "stale") {
        acknowledgeLostAttemptOwnership();
        control.activityStatus = "cancelled";
        control.turnMetricOutcome = "cancelled";
        return claimedResult({ status: "cancelled" });
      }
      acknowledgeRecoveryQuiescence();
      await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, recovery.events);
      control.activityStatus = "recovering";
      control.turnMetricOutcome = "recovering";
      control.turnRecoveryCause = "worker";
      return claimedResult({ status: "recovering" });
    } catch (recoveryError) {
      // The database transition is atomic. If it could not commit, surface
      // the failure so Temporal can retry on a healthy worker; never mutate
      // the turn through a second cancellation path.
      console.error(
        "worker-shutdown recovery checkpoint failed",
        safeErrorDiagnostic(recoveryError),
      );
      throw recoveryError;
    }
  }
  if (error instanceof TurnAttemptFencedError) {
    control.activityStatus = "cancelled";
    control.activityError = error;
    control.acknowledgeQuiescence = true;
    noteCancellationRequested();
    await waitForTurnFinalizerStep(
      flushRuntimeBatcher(),
      turnFinalizerCancellationSignal(cancellationSignal, control.activityStatus),
    );
    // Ownership already moved to a newer attempt or an authoritative
    // control transaction. Surface the exact transport cancellation rather
    // than a normal result. Temporal terminalization remains diagnostic
    // only; replacement admission waits for the activity-owned durable
    // quiescence receipt written from the hard tool fence below.
    control.turnMetricOutcome = "cancelled";
    throw new CancelledFailure("TURN_ATTEMPT_FENCED", [], error);
  }
  if (cancellationFailure) {
    control.activityStatus = "cancelled";
    control.activityError = error;
    control.acknowledgeQuiescence = true;
    noteCancellationRequested();
    await waitForTurnFinalizerStep(
      flushRuntimeBatcher(),
      turnFinalizerCancellationSignal(cancellationSignal, control.activityStatus),
    );
    // The workflow owns cancellation settlement: Pause/Steer controls use
    // settleSessionControl, and heartbeat timeouts use worker-death
    // recovery. A dying activity must never append a
    // competing cancellation or mutate the turn/session on its own.
    control.turnMetricOutcome = "cancelled";
    throw cancellationFailure;
  }
  if (attempt.turnId && attempt.triggerEventId && attempt.executionGeneration > 0) {
    const recoveryFailure = postClaimDatabaseRecoveryFailure({
      error,
      turnId: attempt.turnId,
      triggerEventId: attempt.triggerEventId,
      executionGeneration: attempt.executionGeneration,
      requireDatabaseProvenance: eventing.turnStartedPublished || attempt.modelRequestStarted,
    });
    if (recoveryFailure) {
      // Stop this non-retryable activity without terminal logical settlement.
      // Do not retry a delta/tool-ledger mutation with an unknown commit, nor
      // claim that DB-down cleanup proved writer exit. Finally still drains
      // the physical writers; the existing DB-only workflow lane closes this
      // exact owner after connectivity returns and admission waits for its
      // ordinary durable quiescence/writer fences.
      control.activityStatus = "recovering";
      control.turnMetricOutcome = "recovering";
      control.turnRecoveryCause = "database";
      control.activityError = error;
      throw recoveryFailure;
    }
  }
  // The SDK's per-segment turn cap is a pacing valve, not a failure: end
  // the turn gracefully and idle the session so an active goal continues
  // via a synthesized continuation turn (or a user message resumes work).
  // The run state captured at the cap keeps full conversation context for
  // that resumption.
  const maxTurns = maxTurnsExceededRunState(error);
  if (maxTurns && eventing.publish && attempt.turnId && eventing.turnStartedPublished) {
    await flushRuntimeBatcher();
    // The SDK attaches the run state at the throw site; persisting it lets
    // the continuation resume with this segment's full context. If capture
    // ever fails, the continuation falls back to the previous snapshot --
    // degraded context, flagged on the event, but still strictly better
    // than a terminal failed session: the sandbox filesystem state
    // persists independently and the agent re-derives from it.
    await historySink.reconcileConversationTruth();
    if (
      !(await eventing.settle!({
        events: [
          {
            type: "turn.completed",
            payload: { output: "", segmentLimit: "max_turns" },
          },
          { type: "session.status.changed", payload: { status: "idle" } },
        ],
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
      }))
    ) {
      return claimedResult({ status: "cancelled" });
    }
    control.turnMetricOutcome = "completed";
    await recordUsageEvent(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      eventType: "agent_run.completed",
      quantity: 1,
      unit: "run",
      sourceResourceType: "session_turn",
      sourceResourceId: attempt.turnId,
      sessionId: input.sessionId,
      turnId: attempt.turnId,
      turnAttemptId: input.attemptId,
      idempotencyKey: `usage:agent_run.completed:${attempt.turnId}`,
    });
    control.activityStatus = "idle";
    return claimedResult({ status: "idle" });
  }
  // A missing/expired/superseded lease is an execution-ownership failure,
  // not a provider failure. Settle it before credential quarantine or the
  // generic terminal path: the DB transaction marks a still-current turn
  // recoverable, but a successor attempt or worker recovery makes this activity
  // stale and unable to clobber the shared turn/session.
  // Codex refusal, quota attribution and failover belong exclusively to the
  // exact core placement and its generation fence.
  const coreCodex = billingState.isCodexTurn ? (providerTurn.codexSubscriptionCore ?? null) : null;
  // At most one provider places the turn. Keep the lane, lease and refusal
  // binding together through every recovery decision.
  const scoped =
    billingState.isXaiTurn && providerTurn.xaiSubscriptionCore
      ? { core: providerTurn.xaiSubscriptionCore, binding: XAI_CORE_REFUSAL }
      : billingState.isAntigravityTurn && providerTurn.antigravitySubscriptionCore
        ? { core: providerTurn.antigravitySubscriptionCore, binding: ANTIGRAVITY_CORE_REFUSAL }
        : billingState.isClaudeTurn && providerTurn.claudeSubscriptionCore
          ? {
              core: providerTurn.claudeSubscriptionCore,
              binding: claudeCoreRefusal(providerTurn.claudeSubscriptionCore.productModelId),
            }
          : null;
  const placedCore = coreCodex ?? scoped?.core;
  // A stream reader that stops on an error event (an overload, a server
  // error) cancels the response without waiting, so the error can arrive
  // here while the transport is still recording that request's outcome.
  // Join this attempt's started settlements before reading any lane: an
  // overload refused before any content, or this attempt's own interrupted
  // request, otherwise looks unsettled and fails the turn for good instead
  // of recovering it.
  await placedCore?.requests?.settlementsRecorded?.();
  // The transport may settle an ambiguous request before the SDK throws a plain
  // HTTP error. That custody evidence must survive classification.
  //
  // When the ambiguity is this attempt's own interrupted request (a stream
  // that dropped or stalled before its terminal event, or a gateway timeout),
  // the same turn recovers from its durable checkpoint within the bounded
  // provider-recovery budget, for every core provider. Function tools only
  // run after a complete response, so a replay can at most repeat
  // provider-hosted work (a hosted web search) and spend more quota. A
  // refusal by the durable admission fence, an unsettled request, or a
  // deterministic provider terminal stays a terminal unknown-outcome failure,
  // as does an interruption combined with a lost lease, lost access or a
  // disconnected source.
  //
  // The parallel session-title request never fences replay: it is a plain,
  // tool-less request whose text only ever becomes the session title, and it
  // is cancelled and joined before settlement. Its custody row keeps its
  // outcome; the replacement attempt's new generation is admitted past it.
  const interruptedCore = coreCodex
    ? { core: coreCodex, displayName: "Codex", leaseLost: leases.codex.lost }
    : scoped
      ? {
          core: scoped.core,
          displayName: scoped.binding.displayName,
          leaseLost: scoped.binding.lease(deps).lost,
        }
      : null;
  const coreUnknownRecoveryFailure =
    interruptedCore &&
    !interruptedCore.leaseLost &&
    !hasErrorInCauseChain(error, CodexCredentialLeaseLostError) &&
    !hasErrorInCauseChain(error, SubscriptionCoreCodexLeaseLostError) &&
    !coreDispatchAuthorityLost(error)
      ? ownInterruptedCoreRequestRecovery(error, interruptedCore.core, {
          displayName: interruptedCore.displayName,
          isCodexTurn: billingState.isCodexTurn,
        })
      : null;
  const coreRequestOutcomeUnknown = coreUnknownRecoveryFailure
    ? null
    : hasErrorInCauseChain(error, SubscriptionCoreCodexRequestOutcomeUnknownError) ||
        coreCodex?.requests?.hasUnknownOutcome()
      ? new SubscriptionCoreCodexRequestOutcomeUnknownError()
      : scoped
        ? coreRequestOutcomeUnknownFailure(error, scoped.core, () =>
            scoped.binding.provider.errors.requestOutcomeUnknown(),
          )
        : null;
  const coreCodexLeaseLost =
    coreCodex !== null &&
    !coreRequestOutcomeUnknown &&
    (leases.codex.lost ||
      error instanceof CodexCredentialLeaseLostError ||
      error instanceof SubscriptionCoreCodexLeaseLostError);
  let coreCodexLeaseRecoverable = false;
  let coreLeaseCheckpointFailed = false;
  if (coreCodexLeaseLost && eventing.publish && attempt.turnId && eventing.turnStartedPublished) {
    try {
      // A completed response still owns a pending reservation until its
      // history commits. Test replay safety after that rendezvous, not before.
      await flushRuntimeBatcher();
      await historySink.reconcileConversationTruth({ requireDurable: true });
      await coreCodex.requests?.checkpoint();
      coreCodexLeaseRecoverable = !coreCodex.requests || coreCodex.requests.canRecover();
    } catch {
      coreLeaseCheckpointFailed = true;
      observability.incrementCounter({
        name: "opengeni_codex_failover_checkpoints_total",
        help: "Durable Codex failover checkpoint attempts by outcome.",
        labels: { workspace_key: codexWorkspaceKey, outcome: "failed" },
      });
    }
  }
  // A scoped subscription recovers a lost lease only once every request it
  // dispatched is settled and its committed responses are checkpointed.
  const scopedLeaseRecoverable =
    scoped &&
    scoped.binding.lease(deps).lost &&
    !coreRequestOutcomeUnknown &&
    eventing.turnStartedPublished &&
    (await coreLanesRecoverAfterCheckpoint(scoped.core, async () => {
      await flushRuntimeBatcher();
      await historySink.reconcileConversationTruth({ requireDurable: true });
    }));
  const scopedLeaseLost =
    scoped && scopedLeaseRecoverable
      ? scoped.binding.provider.adapter.provider
      : coreCodexLeaseRecoverable
        ? "codex"
        : null;
  if (scopedLeaseLost && eventing.publish && attempt.turnId && eventing.turnStartedPublished) {
    if (scopedLeaseLost !== "codex") {
      await flushRuntimeBatcher();
      await historySink.reconcileConversationTruth({ requireDurable: true });
    }
    const recovery = await requestTurnRecovery(db, input.workspaceId, {
      sessionId: input.sessionId,
      turnId: attempt.turnId,
      triggerEventId: attempt.triggerEventId!,
      attemptId: input.attemptId,
      reason: scopedLeaseLost + "_lease_lost",
      detail: {
        provider: scoped?.binding.failover.recoveryProvider ?? "codex-subscription",
      },
    });
    if (recovery.action === "stale") {
      acknowledgeLostAttemptOwnership();
      control.activityStatus = "cancelled";
      control.turnMetricOutcome = "cancelled";
      return claimedResult({ status: "cancelled" });
    }
    acknowledgeRecoveryQuiescence();
    await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, recovery.events);
    control.activityStatus = "recovering";
    control.turnMetricOutcome = "recovering";
    control.turnRecoveryCause = "provider";
    return claimedResult({ status: "recovering" });
  }
  // Definitive Codex credential/account refusals are the only provider
  // errors that may walk the pool. This is an explicit checkpoint + SAME
  // turn recovery, never an SDK/Temporal blind retry. A network break,
  // malformed/partial 200 stream, invalid content, prompt 4xx, or provider
  // 5xx does not classify here and therefore cannot consume another
  // subscription or duplicate a side effect.
  const usageLimit = isCodexTransportError(error) ? classifyCodexUsageLimitError(error) : null;
  // A definitive account refusal on a core turn becomes a typed terminal
  // failure that idles the session (settled below).
  let coreAccountRefusal: SubscriptionCoreCodexTurnError | null = null;
  if (coreCodex && !coreRequestOutcomeUnknown && !coreLeaseCheckpointFailed) {
    // Core turns record the refusal against the leased connection (failure
    // receipt, plus the quota, health or model-cooldown state that keeps
    // placement away from it) and re-place the same turn within the per-turn
    // failover bound (M3 PR 2a). Without a recorded refusal or a durable
    // checkpoint they settle through the typed paths below instead.
    const coreFailure = classifyCodexCredentialFailure(error);
    // Only explicit plan evidence is an entitlement refusal; an unexplained
    // 400 keeps the generic typed "request rejected" copy.
    const planEntitlement =
      !coreFailure && classifyCodexEntitlementRejection(error)?.evidence === "plan_entitlement";
    const refusal =
      coreFailure ??
      (planEntitlement ? { kind: "plan_entitlement" as const, cooldownSeconds: null } : null);
    // Only a pre-dispatch lifecycle fence or a definite refusal can enter
    // graceful recovery. A concurrent disconnect never upgrades a timeout,
    // partial stream, missing response, or failed checkpoint into replay proof.
    const disconnected =
      hasErrorInCauseChain(error, SubscriptionCoreCodexSourceDisconnectedError) ||
      (!!refusal &&
        (await isSubscriptionCoreCodexSourceDisconnected(
          db,
          coreCodex.identity,
          coreCodex.connectionId,
        )));
    // A health quarantine of the leased source (any turn's refusal) met at
    // the pre-dispatch fence leaves this turn's authority intact: re-place.
    const quarantined =
      !disconnected && hasErrorInCauseChain(error, SubscriptionCoreCodexSourceUnavailableError);
    if (disconnected || quarantined) {
      const settled = await failOverCoreCodexTurn(
        deps,
        coreCodex,
        disconnected ? "source_disconnected" : "source_unavailable",
      );
      if (settled) return settled;
    }
    if (refusal && !disconnected && !quarantined) {
      const recorded = await recordCoreCodexRefusal({
        db,
        core: coreCodex,
        lease: leases.codex,
        failure: refusal,
        credentialVersion: providerTurn.effectiveCodexCredentialVersion,
        modelId: providerTurn.codexProductModelId ?? null,
      }).catch(() => ({ receipt: false, health: false }));
      if (recorded.receipt && eventing.publish && attempt.turnId && eventing.turnStartedPublished) {
        const settled = await failOverCoreCodexTurn(deps, coreCodex, refusal);
        if (settled) return settled;
      }
    }
    coreAccountRefusal =
      disconnected ||
      quarantined ||
      hasErrorInCauseChain(error, SubscriptionCoreCodexAccessLostError)
        ? subscriptionCoreAccountRefusedFailure("access_lost")
        : refusal?.kind === "auth" || hasErrorInCauseChain(error, CodexReloginRequired)
          ? subscriptionCoreAccountRefusedFailure("sign_in")
          : refusal?.kind === "forbidden"
            ? subscriptionCoreAccountRefusedFailure("forbidden")
            : refusal?.kind === "plan_entitlement"
              ? subscriptionCoreAccountRefusedFailure("entitlement")
              : null;
  }
  if (scoped && !coreRequestOutcomeUnknown && !scoped.binding.lease(deps).lost) {
    const settled = await settleCoreSubscriptionRefusal(deps, scoped.core, scoped.binding);
    if (settled.result) return settled.result;
    coreAccountRefusal = settled.failure;
  }

  // The leased credential path above normally quarantines quota state and
  // either recovers the same turn or arms a durable capacity wait. This narrow
  // fallback covers failures before a credential lease existed, or a failed
  // durable checkpoint where replay would be unsafe. Keep the session usable,
  // but never synthesize another turn or walk an unfenced legacy pointer.
  // A lease-busy chain that outlived its bound becomes a terminal failure.
  const leaseBusyChain =
    error instanceof SubscriptionCoreCodexTurnError &&
    error.payload.code === "subscription_lease_busy" &&
    error.payload.retryable
      ? subscriptionCoreLeaseBusyChain(
          attempt.subscriptionLeaseBusy,
          attempt.executionGeneration,
          Date.now(),
        )
      : null;
  // An older attempt of this turn still holds its core lease. Retry right
  // after that lease can expire, outside the provider recovery budget: this
  // is ownership handover, not provider backpressure. The chain is bounded
  // above (SUBSCRIPTION_CORE_LEASE_BUSY_MAX_MS).
  let leaseBusyNotRecoverable = false;
  if (
    leaseBusyChain &&
    !leaseBusyChain.exhausted &&
    error instanceof SubscriptionCoreCodexTurnError &&
    eventing.publish &&
    attempt.turnId &&
    eventing.turnStartedPublished
  ) {
    const continueDelayMs = subscriptionCoreLeaseBusyDelayMs(
      error.payload.resetsAt,
      Date.now(),
      Math.random(),
    );
    let recovery: Awaited<ReturnType<typeof requestTurnRecovery>>;
    try {
      await flushRuntimeBatcher();
      await historySink.reconcileConversationTruth({ requireDurable: true });
      recovery = await requestTurnRecovery(db, input.workspaceId, {
        sessionId: input.sessionId,
        turnId: attempt.turnId,
        triggerEventId: attempt.triggerEventId!,
        attemptId: input.attemptId,
        reason: "subscription_lease_busy",
        subscriptionLeaseBusy: {
          startedAt: new Date(leaseBusyChain.startedAt).toISOString(),
          executionGeneration: leaseBusyChain.executionGeneration,
        },
        retryAfterMs: continueDelayMs,
        detail: { ...error.payload, continueDelayMs },
      });
    } catch (recoveryError) {
      // Keep the turn recoverable across a transient database failure, as
      // the provider recovery path does.
      const postClaimRecovery = postClaimDatabaseRecoveryFailure({
        error: recoveryError,
        turnId: attempt.turnId,
        triggerEventId: attempt.triggerEventId!,
        executionGeneration: attempt.executionGeneration,
      });
      if (postClaimRecovery) {
        control.activityStatus = "recovering";
        control.turnMetricOutcome = "recovering";
        control.turnRecoveryCause = "database";
        control.activityError = error;
        throw postClaimRecovery;
      }
      throw recoveryError;
    }
    if (recovery.action === "stale") {
      acknowledgeLostAttemptOwnership();
      control.activityStatus = "cancelled";
      control.turnMetricOutcome = "cancelled";
      return claimedResult({ status: "cancelled" });
    }
    if (recovery.action === "recovering") {
      acknowledgeRecoveryQuiescence();
      await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, recovery.events);
      control.turnMetricOutcome = "recovering";
      control.turnRecoveryCause = "provider";
      control.activityStatus = "recovering";
      control.activityError = error;
      return claimedResult({ status: "recovering", continueDelayMs });
    }
    leaseBusyNotRecoverable = true;
  }
  // A shared-core placement outcome (no capacity, a waiting explicit choice,
  // a paused cutover, or a consumer not yet on the core) or a definitive
  // refusal from the leased account fails this turn with its typed copy and
  // keeps the session usable for the next message.
  const coreTurnFailure =
    leaseBusyChain?.exhausted || leaseBusyNotRecoverable
      ? // The chain exists only for a lease-busy core error: keep its provider.
        subscriptionCoreLeaseBusyExhaustedFailure(
          error instanceof SubscriptionCoreCodexTurnError ? error.displayName : undefined,
        )
      : error instanceof SubscriptionCoreCodexTurnError
        ? error
        : coreAccountRefusal;
  if (
    coreTurnFailure &&
    !coreTurnFailure.payload.retryable &&
    eventing.publish &&
    attempt.turnId &&
    eventing.turnStartedPublished
  ) {
    await flushRuntimeBatcher();
    await historySink.reconcileConversationTruth();
    // An automatic goal continuation pauses its goal when this failure needs
    // a person (no `recoveryHint`, such as the plan block); failures that can
    // recover by themselves carry `recoveryHint: "automatic"` and keep the
    // goal's paced continuation (see `turnFailureRecoveryHint`).
    if (
      !(await eventing.settle!({
        events: [
          {
            type: "turn.failed",
            payload: { ...coreTurnFailure.payload, recovery: "user_message" },
          },
          { type: "session.status.changed", payload: { status: "idle" } },
        ],
        turnStatus: "failed",
        sessionStatus: "idle",
        activeTurnId: null,
      }))
    ) {
      return claimedResult({ status: "cancelled" });
    }
    control.turnMetricOutcome = "failed";
    control.activityStatus = "idle";
    control.activityError = error;
    await deliverFailedChildTurnToParent(
      { db, bus, settings, observability, wakeSessionWorkflow },
      input.workspaceId,
      input.sessionId,
      attempt.turnId,
    );
    return claimedResult({ status: "idle" });
  }
  if (usageLimit && eventing.publish && attempt.turnId && eventing.turnStartedPublished) {
    await flushRuntimeBatcher();
    await historySink.reconcileConversationTruth();
    const failurePayload = codexUsageLimitFailurePayload(usageLimit, errorMessage(error));
    if (
      !(await eventing.settle!({
        events: [
          {
            type: "turn.failed",
            payload: {
              ...failurePayload,
              recovery: "user_message",
            },
          },
          { type: "session.status.changed", payload: { status: "idle" } },
        ],
        turnStatus: "failed",
        sessionStatus: "idle",
        activeTurnId: null,
      }))
    ) {
      return claimedResult({ status: "cancelled" });
    }
    control.turnMetricOutcome = "failed";
    control.activityStatus = "idle";
    control.activityError = error;
    return claimedResult({ status: "idle" });
  }
  // A protocol JSON boundary refused a value this turn prepared. Retrying the
  // same turn refuses it again, so end the turn with a typed failure and keep
  // the session usable for the next message instead of failing it.
  //
  // An unknown core request outcome or a failed lease checkpoint keeps its
  // own terminal handling. After a model request started, this turn's items
  // must be durably saved before the session takes another message; when they
  // cannot be (the same value may be refused again while saving), the generic
  // path below fails the session instead of continuing on a history that lost
  // completed work. The goal does not continue into the same refusal: it waits
  // for new input.
  const protocolValueFailure = unsupportedProtocolValueFailure(
    findInCauseChain(error, UnsupportedProtocolJsonValueError) ?? findJsonStringifyRefusal(error),
  );
  let protocolValueHistorySaved = false;
  if (
    protocolValueFailure &&
    !coreRequestOutcomeUnknown &&
    !coreLeaseCheckpointFailed &&
    eventing.publish &&
    attempt.turnId &&
    eventing.turnStartedPublished
  ) {
    await flushRuntimeBatcher();
    const requireDurable = attempt.modelRequestStarted || coreUnknownRecoveryFailure !== null;
    try {
      await historySink.reconcileConversationTruth(requireDurable ? { requireDurable } : undefined);
      protocolValueHistorySaved = true;
    } catch (saveError) {
      console.error(
        "protocol value failure could not save turn history",
        safeErrorDiagnostic(saveError),
      );
    }
  }
  if (protocolValueFailure && protocolValueHistorySaved && attempt.turnId) {
    if (
      !(await eventing.settle!({
        events: [
          {
            type: "turn.failed",
            payload: { ...protocolValueFailure, recovery: "user_message" },
          },
          { type: "session.status.changed", payload: { status: "idle" } },
        ],
        turnStatus: "failed",
        sessionStatus: "idle",
        activeTurnId: null,
        suppressGoalContinuation: true,
      }))
    ) {
      return claimedResult({ status: "cancelled" });
    }
    control.turnMetricOutcome = "failed";
    control.activityStatus = "idle";
    control.activityError = error;
    await deliverFailedChildTurnToParent(
      { db, bus, settings, observability, wakeSessionWorkflow },
      input.workspaceId,
      input.sessionId,
      attempt.turnId,
    );
    return claimedResult({ status: "idle" });
  }
  // Budget/limit exhaustion between model calls is account state, not an
  // agent failure: idle the session for goal-bearing and goal-less runs
  // alike (a failed session would reject the user's next message after a
  // top-up). An active goal pauses visibly with reason "limits" at the
  // next continuation evaluation, without consuming continuation budget.
  if (
    error instanceof BudgetExhaustedError &&
    eventing.publish &&
    attempt.turnId &&
    eventing.turnStartedPublished
  ) {
    await flushRuntimeBatcher();
    await historySink.reconcileConversationTruth();
    if (error.sessionUsageLimit) {
      recordSessionUsageLimitEvent(observability, "between_calls", "reached");
    }
    if (
      !(await eventing.settle!(
        error.sessionUsageLimit
          ? {
              // the task's usage limit was reached between model
              // calls. Already admitted usage is recorded; history is kept.
              events: sessionUsageLimitStopEvents(error.sessionUsageLimit),
              turnStatus: "completed",
              sessionStatus: "idle",
              activeTurnId: null,
              allowanceGoalPause: {
                rationale: error.sessionUsageLimit.message,
                reason: "session_usage_limit",
              },
            }
          : {
              events: [
                ...(error.allowance
                  ? [{ type: "usage.exhausted" as const, payload: error.allowance }]
                  : []),
                {
                  type: "turn.completed",
                  payload: {
                    output: "",
                    segmentLimit: "budget_exhausted",
                    detail: error.message,
                    ...(error.allowance ?? {}),
                  },
                },
                { type: "session.status.changed", payload: { status: "idle" } },
              ],
              turnStatus: "completed",
              sessionStatus: "idle",
              activeTurnId: null,
              ...(error.allowance
                ? { allowanceGoalPause: { rationale: error.allowance.message } }
                : {}),
            },
      ))
    ) {
      return claimedResult({ status: "cancelled" });
    }
    control.turnMetricOutcome = "completed";
    await recordUsageEvent(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      eventType: "agent_run.completed",
      quantity: 1,
      unit: "run",
      sourceResourceType: "session_turn",
      sourceResourceId: attempt.turnId,
      sessionId: input.sessionId,
      turnId: attempt.turnId,
      turnAttemptId: input.attemptId,
      idempotencyKey: `usage:agent_run.completed:${attempt.turnId}`,
    });
    control.activityStatus = "idle";
    return claimedResult({ status: "idle" });
  }
  // The Codex backend can reject an opaque reasoning artifact that it
  // minted on the immediately preceding successful request, even when the
  // credential-row UUID is unchanged. HTTP 400 + the exact provider
  // semantic proves this request never entered inference. Atomically mark
  // the active opaque artifacts rejected and recover the SAME logical turn
  // from durable history; messages, tool calls/results, readable reasoning,
  // and the original audit rows remain intact. Opaque remote compaction has
  // no portable plaintext representation. If no artifact can be invalidated,
  // fall through to the terminal path rather than resend an equivalent
  // request forever.
  const encryptedArtifactRejection =
    !coreRequestOutcomeUnknown &&
    !coreLeaseCheckpointFailed &&
    billingState.isCodexTurn &&
    providerTurn.effectiveCodexCredentialId
      ? classifyCodexEncryptedArtifactRejection(error)
      : null;
  if (
    encryptedArtifactRejection &&
    providerTurn.effectiveCodexCredentialId &&
    eventing.publish &&
    attempt.turnId &&
    eventing.turnStartedPublished
  ) {
    await flushRuntimeBatcher();
    await historySink.reconcileConversationTruth({ requireDurable: true });
    const activeHistory = await getActiveSessionHistoryItemsPaged(
      db,
      input.workspaceId,
      input.sessionId,
    );
    const rejectedHistoryItemIds = selectRejectedProviderArtifactHistoryIds(
      activeHistory,
      historySink.providerArtifactCandidates,
      providerTurn.lastCodexRequestOpaqueArtifacts,
    );
    const rejectedRunStateId =
      historySink.providerArtifactCandidates.runStateId &&
      providerTurn.lastCodexRequestOpaqueArtifacts.length > 0
        ? historySink.providerArtifactCandidates.runStateId
        : undefined;
    const recovery = await requestTurnRecovery(db, input.workspaceId, {
      sessionId: input.sessionId,
      turnId: attempt.turnId,
      triggerEventId: attempt.triggerEventId!,
      attemptId: input.attemptId,
      reason: encryptedArtifactRejection.kind,
      detail: {
        code: encryptedArtifactRejection.kind,
        retryable: true,
      },
      providerArtifactInvalidation: {
        historyItemIds: rejectedHistoryItemIds,
        ...(rejectedRunStateId ? { runStateId: rejectedRunStateId } : {}),
        reason: encryptedArtifactRejection.kind,
      },
    });
    if (recovery.action === "stale") {
      acknowledgeLostAttemptOwnership();
      control.activityStatus = "cancelled";
      control.turnMetricOutcome = "cancelled";
      return claimedResult({ status: "cancelled" });
    }
    if (recovery.action === "recovering") {
      acknowledgeRecoveryQuiescence();
      await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, recovery.events);
      control.turnMetricOutcome = "recovering";
      control.turnRecoveryCause = "provider";
      control.activityStatus = "recovering";
      control.activityError = error;
      return claimedResult({ status: "recovering" });
    }
  }
  // A retryable provider/MCP failure is transient external backpressure,
  // not a session or goal failure. The in-client retry budget is already
  // exhausted by the time the error reaches here. Checkpoint conversation
  // truth, recover this SAME accepted turn, then let the workflow re-claim
  // it after a pacing delay. This is independent of goal state and never
  // relies on a synthetic continuation prompt.
  // A rolling-deployment definition mismatch is a separate configuration
  // class: only the exact typed setup error can use this checkpoint before
  // eventing exists. No generic setup/credential failure gains retry authority.
  const earlyDefinitionMismatch =
    error instanceof TurnExecutionPolicyDefinitionMismatchError &&
    !attempt.modelRequestStarted &&
    !eventing.turnStartedPublished &&
    !!attempt.turnId &&
    !!attempt.triggerEventId &&
    attempt.executionGeneration > 0;
  const earlyCommandStartUnavailable =
    isModalTaskExecStartPreDispatchUnavailableError(error) &&
    !attempt.modelRequestStarted &&
    !eventing.turnStartedPublished &&
    !!attempt.turnId &&
    !!attempt.triggerEventId &&
    attempt.executionGeneration > 0;
  const earlyRecoverableSetup = earlyDefinitionMismatch || earlyCommandStartUnavailable;
  const notStartedToolCallIds = commandCallsNotStarted();
  // Custody decides whether replay is safe, not what caused the failure. Keep
  // the existing diagnostic in the permission-controlled terminal event;
  // never copy it into logs or use its retry classification for admission.
  let unknownOutcomeDetail: string | undefined;
  if (coreRequestOutcomeUnknown) {
    try {
      const sourceFailure = agentRunFailurePayload(error, {
        isCodexTurn: billingState.isCodexTurn,
      });
      unknownOutcomeDetail = sourceFailure.detail ?? sourceFailure.error;
    } catch {
      // Diagnostic extraction cannot prevent durable failure settlement.
    }
  }
  let failure = withModelRoutePresentation(
    (coreRequestOutcomeUnknown
      ? {
          error: coreRequestOutcomeUnknown.message,
          code: coreRequestOutcomeUnknown.code,
          retryable: false,
          ...(unknownOutcomeDetail && unknownOutcomeDetail !== coreRequestOutcomeUnknown.message
            ? { detail: unknownOutcomeDetail }
            : {}),
        }
      : earlyDefinitionMismatch
        ? { error: error.message, code: error.code, retryable: true }
        : (coreUnknownRecoveryFailure ??
          agentRunFailurePayload(error, {
            isCodexTurn: billingState.isCodexTurn,
          }))) as ReturnType<typeof agentRunFailurePayload>,
    attempt.modelRoutePresentation,
  );
  const coreLaneRecoverable = (lane: ReturnType<typeof createCoreCodexRequests> | undefined) =>
    !lane || lane.canRecover() || (!!coreUnknownRecoveryFailure && lane.unknownIsOwnAndSettled());
  // A core lane holds the answered request that asked for a tool until the
  // next model call checkpoints it, so a retryable failure thrown while a
  // tool runs (a command that never started, an MCP transport failure) or a
  // paused search's refused continuation finds an answered, unsettled
  // request. Commit the history durably and checkpoint first, as the
  // lease-lost and failover paths do, so the failure can recover. Nothing is
  // replayed: a lane without every response stays unrecoverable. This holds
  // for every core provider: a lane's answered request is complete regardless
  // of who serves it.
  if (
    !placedCore &&
    !billingState.isCodexTurn &&
    !billingState.isClaudeTurn &&
    !billingState.isXaiTurn &&
    !billingState.isAntigravityTurn &&
    !coreRequestOutcomeUnknown &&
    failure.code === "provider_quota_exhausted" &&
    failure.quotaScope === "credits" &&
    attempt.turnId &&
    eventing.publish &&
    eventing.settle &&
    eventing.turnStartedPublished &&
    attempt.triggerType !== "session.context.compaction.requested"
  ) {
    // A definitive refusal did not run this model step. Save the already
    // completed prefix; the capacity waiter retries the same accepted turn,
    // never a new turn synthesized from the pending inbox.
    await flushRuntimeBatcher();
    await historySink.reconcileConversationTruth({ requireDurable: true });
    const session = await getSession(db, input.workspaceId, input.sessionId);
    if (session) {
      const parked = await parkProviderCapacityTurn(
        {
          ...deps,
          eventing: { settle: eventing.settle },
          session,
          signalCodexCapacityWorkflow: deps.signalCodexCapacityWorkflow,
        },
        { reason: "api_key_credits_exhausted", earliestResetAt: null, healthRetryAt: null },
        API_KEY_CAPACITY_WAIT_BINDING,
        failure,
      );
      return parked.exit;
    }
  }
  if (
    placedCore &&
    attempt.turnId &&
    !coreRequestOutcomeUnknown &&
    !coreLeaseCheckpointFailed &&
    failure.retryable &&
    eventing.publish &&
    eventing.turnStartedPublished &&
    !coreLaneRecoverable(placedCore.requests)
  ) {
    await coreLanesRecoverAfterCheckpoint(placedCore, async () => {
      await flushRuntimeBatcher();
      await historySink.reconcileConversationTruth({ requireDurable: true });
    });
  }
  if (
    attempt.turnId &&
    !coreRequestOutcomeUnknown &&
    !coreLeaseCheckpointFailed &&
    coreLaneRecoverable(placedCore?.requests) &&
    (earlyRecoverableSetup ||
      (failure.retryable && eventing.publish && eventing.turnStartedPublished))
  ) {
    // Only an unreachable endpoint asks whether this machine is offline.
    const workerOffline = isProviderUnreachableFailure(error, failure)
      ? (await workerConnectivity()) === "offline"
      : false;
    const recoveryCode = providerRecoveryCode(error, failure, { workerOffline });
    const internalMcpWait = recoveryCode === FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE;
    // No sandbox host had room: the turn waits in its backend's capacity line
    // without spending the retry budget, and returns when the line admits it.
    const capacityWait = recoveryCode === SANDBOX_CAPACITY_UNAVAILABLE_CODE;
    // Opengeni's own object storage can't be reached: the turn waits for it
    // the same way, without a retry budget or a deadline.
    const storageWait = recoveryCode === OBJECT_STORAGE_UNAVAILABLE_CODE;
    const dependencyWait = isDependencyWait(recoveryCode);
    const capacityLine = capacityWait
      ? await sandboxCapacityLinePlace(db, error, attempt).catch((lineError: unknown) => {
          // The line only paces; without it the usual backpressure delay does.
          console.warn("sandbox capacity line unavailable", safeErrorDiagnostic(lineError));
          return null;
        })
      : null;
    // A recovery that interrupts a running tool is followed by a successful
    // model response before the tool runs again, which resets the in-memory
    // budget. Count those recoveries since the turn's last tool progress so
    // the same bounded backoff and limit still apply.
    const toolProgress =
      earlyRecoverableSetup || dependencyWait || recoveryCode === PROVIDER_OVERLOAD_RECOVERY_CODE
        ? null
        : await readSessionTurnToolProgressRecoveryState(db, input.workspaceId, {
            sessionId: input.sessionId,
            turnId: attempt.turnId,
          }).catch(() => null);
    const nextProviderRecoveryCount =
      (toolProgress?.toolCallInFlight
        ? Math.max(attempt.providerRecoveryCount, toolProgress.toolInterruptedRecoveries)
        : attempt.providerRecoveryCount) + 1;
    const recoveryResult = providerRecoveryResult({
      failureCode: recoveryCode,
      attemptNumber: nextProviderRecoveryCount,
      recoveryStartedAt:
        attempt.providerRecoveryCount > 0 ? attempt.providerRecoveryStartedAt : undefined,
      dependencyWaitStartedAt: attempt.dependencyWaitStartedAt,
      retryAfterMs: capacityLine ? capacityLine.holdMs : providerRetryAfterMs(error),
      jitterSample: Math.random(),
    });
    if (
      shouldFallbackModelSocket({
        error,
        recovery: recoveryResult,
        httpOnly: providerTurn.persistentModelTransportHttpOnly === true,
        nextRecoveryCount: nextProviderRecoveryCount,
        recoveryLimit: modelSocketFallbackRecoveryLimit(recoveryCode),
      })
    ) {
      providerTurn.persistentModelTransportHttpOnly = true;
    }
    const setupRecoveryExhausted =
      earlyCommandStartUnavailable &&
      recoveryResult.status === "exhausted" &&
      attempt.providerRecoveryCount === SANDBOX_SETUP_RECOVERY_LIMIT;
    try {
      if (setupRecoveryExhausted) {
        // This is positive pre-dispatch proof, not an ambiguous command. Park
        // the SAME accepted turn without resetting or advancing its budget.
        const recovery = await requestTurnRecovery(db, input.workspaceId, {
          sessionId: input.sessionId,
          turnId: attempt.turnId,
          triggerEventId: attempt.triggerEventId!,
          attemptId: input.attemptId,
          reason: "sandbox_command_start_recovery_exhausted",
          sandboxSetupRecoveryExhausted: true,
          detail: {
            code: failure.code,
            error:
              "Automatic sandbox setup recovery exhausted after five retries; the accepted turn remains parked without starting a command.",
            retryable: false,
            setupOutcome: "not_started",
            replay: "blocked",
            recoveryExhausted: true,
            providerRecoveryCount: SANDBOX_SETUP_RECOVERY_LIMIT,
          },
        });
        if (recovery.action === "stale") {
          acknowledgeLostAttemptOwnership();
          control.activityStatus = "cancelled";
          control.turnMetricOutcome = "cancelled";
          return claimedResult({ status: "cancelled" });
        }
        acknowledgeRecoveryQuiescence();
        await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, recovery.events);
        control.turnMetricOutcome = "recovering";
        control.turnRecoveryCause = "sandbox";
        control.activityStatus = "recovering";
        control.activityError = error;
        return claimedResult({ status: "recovering" });
      }
      if (recoveryResult.status === "recovering") {
        if (!earlyRecoverableSetup) {
          await flushRuntimeBatcher();
          await historySink.reconcileConversationTruth({ requireDurable: true });
        }
        const recovery = await requestTurnRecovery(db, input.workspaceId, {
          sessionId: input.sessionId,
          turnId: attempt.turnId,
          triggerEventId: attempt.triggerEventId!,
          attemptId: input.attemptId,
          reason: recoveryCode ?? "provider_unavailable",
          // Dependency waits do not spend or reset the model-provider budget.
          ...(!dependencyWait ? { providerRecoveryCount: nextProviderRecoveryCount } : {}),
          retryAfterMs: recoveryResult.continueDelayMs,
          ...(capacityLine
            ? {
                sandboxCapacityWait: {
                  backend: capacityLine.backend,
                  ...(capacityLine.size ? { size: capacityLine.size } : {}),
                  ticket: capacityLine.ticket,
                  ...(capacityLine.slowedAt !== undefined
                    ? { slowedAt: capacityLine.slowedAt }
                    : {}),
                  ...(capacityLine.slows !== undefined ? { slows: capacityLine.slows } : {}),
                },
              }
            : {}),
          ...(notStartedToolCallIds.length > 0 ? { notStartedToolCallIds } : {}),
          detail: {
            ...agentRunRecoveryFailurePayload(error, failure),
            continueDelayMs: recoveryResult.continueDelayMs,
            ...(internalMcpWait
              ? {
                  code: FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE,
                  error:
                    "Opengeni's tool service is temporarily unavailable. This turn will continue automatically when it returns.",
                }
              : capacityWait || storageWait
                ? {}
                : {
                    providerRecoveryCount: nextProviderRecoveryCount,
                    maxProviderRecoveryCount: providerRecoveryLimit(recoveryCode),
                  }),
          },
        });
        if (recovery.action === "stale") {
          acknowledgeLostAttemptOwnership();
          control.activityStatus = "cancelled";
          control.turnMetricOutcome = "cancelled";
          return claimedResult({ status: "cancelled" });
        }
        acknowledgeRecoveryQuiescence();
        await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, recovery.events);
        control.turnMetricOutcome = "recovering";
        control.turnRecoveryCause = attributedTurnRecoveryCause(
          turnRecoveryCauseForCode(recoveryCode),
          control,
        );
        control.activityStatus = "recovering";
        control.activityError = error;
        const recoveryCause = providerRecoveryCause(recoveryCode);
        if (recoveryCause) {
          recordProviderRecoveryOutcome(observability, {
            route: attempt.modelMetricRoute,
            cause: recoveryCause,
            outcome: "scheduled",
            delayMs: recoveryResult.continueDelayMs,
          });
        }
        return claimedResult(recoveryResult);
      }
      failure = providerRecoveryExhaustedFailure(failure, recoveryResult);
      const recoveryCause = providerRecoveryCause(recoveryCode);
      if (recoveryCause) {
        recordProviderRecoveryOutcome(observability, {
          route: attempt.modelMetricRoute,
          cause: recoveryCause,
          outcome: "exhausted",
          ...(attempt.providerRecoveryObservation
            ? { elapsedMs: Date.now() - attempt.providerRecoveryObservation.startedAt }
            : {}),
        });
      }
      if (earlyRecoverableSetup) {
        // Setup has no eventing sink yet. Carry only the fixed, safe diagnostic
        // through Temporal into exact-attempt workflow failure settlement.
        control.activityStatus = "failed";
        control.turnMetricOutcome = "failed";
        control.activityError = error;
        throw ApplicationFailure.create({
          message: earlyDefinitionMismatch
            ? `${error.message}. Automatic same-turn configuration recovery exhausted after ${recoveryResult.providerRecoveryCount} retries.`
            : failure.error,
          type: earlyDefinitionMismatch
            ? "TurnExecutionPolicyDefinitionMismatchError"
            : "SandboxCommandStartUnavailableError",
          nonRetryable: true,
          ...(earlyDefinitionMismatch
            ? { details: [unstartedTurnFailureDetail(error)].filter(Boolean) }
            : {}),
        });
      }
    } catch (recoveryError) {
      const escaped =
        recoveryResult.status === "recovering"
          ? escapedMcpTimeoutRecoveryFailure({
              failureCode: failure.code,
              modelRequestStarted: attempt.modelRequestStarted,
              detail: {
                turnId: attempt.turnId,
                triggerEventId: attempt.triggerEventId!,
                executionGeneration: attempt.executionGeneration,
                providerRecoveryCount: nextProviderRecoveryCount,
                continueDelayMs: recoveryResult.continueDelayMs,
              },
            })
          : null;
      if (escaped) {
        control.activityStatus = "recovering";
        control.turnMetricOutcome = "recovering";
        control.turnRecoveryCause = attributedTurnRecoveryCause("tool", control);
        control.activityError = error;
        throw escaped;
      }
      const postClaimRecovery =
        recoveryResult.status === "recovering"
          ? postClaimDatabaseRecoveryFailure({
              error: recoveryError,
              turnId: attempt.turnId,
              triggerEventId: attempt.triggerEventId!,
              executionGeneration: attempt.executionGeneration,
              providerRecovery: {
                failureCode: recoveryCode ?? "provider_unavailable",
                providerRecoveryCount: nextProviderRecoveryCount,
                // Workers from before the storage wait reject a delay on any
                // other code and would fail or strand the turn mid-rollout. A
                // storage wait sent without one retries on the workflow's own
                // backoff, which every version accepts.
                ...(recoveryCode === PROVIDER_OVERLOAD_RECOVERY_CODE ||
                recoveryCode === FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE
                  ? { continueDelayMs: recoveryResult.continueDelayMs }
                  : {}),
              },
            })
          : setupRecoveryExhausted
            ? postClaimDatabaseRecoveryFailure({
                error: recoveryError,
                turnId: attempt.turnId,
                triggerEventId: attempt.triggerEventId!,
                executionGeneration: attempt.executionGeneration,
                sandboxSetupRecoveryExhausted: true,
              })
            : null;
      if (postClaimRecovery) {
        control.activityStatus = "recovering";
        control.turnMetricOutcome = "recovering";
        control.turnRecoveryCause = "database";
        control.activityError = error;
        throw postClaimRecovery;
      }
      throw recoveryError;
    }
  }
  control.activityStatus = "failed";
  control.activityError = error;
  if (!attempt.turnId) {
    const admissionFailure = preClaimAdmissionFailure(error);
    // The wire detail carries only safe classified facts; log the same facts
    // so the cause survives even where activity spans are not exported.
    const detail = admissionFailure.details?.[0] as PreClaimFailureDetail | undefined;
    const attributes = {
      "opengeni.session_id": input.sessionId,
      "opengeni.attempt_id": input.attemptId,
      "opengeni.admission.disposition": detail?.disposition ?? "unknown",
      "opengeni.admission.code": detail?.code ?? "unknown",
      ...(detail?.errorClass ? { "opengeni.admission.error_class": detail.errorClass } : {}),
      ...(detail?.sqlState ? { "opengeni.admission.sql_state": detail.sqlState } : {}),
    };
    if (detail?.disposition === "permanent") {
      observability.error("turn admission failed before attempt claim", attributes);
    } else {
      observability.warn("turn admission failed before attempt claim", attributes);
    }
    throw admissionFailure;
  }
  if (!eventing.publish || !eventing.turnStartedPublished) {
    // Nothing recorded this turn yet: the workflow writes its `turn.failed`.
    // A typed refusal keeps its code and origin on the way there.
    const unstarted = error instanceof Error ? unstartedTurnFailureDetail(error) : null;
    if (unstarted) {
      control.turnFailureOrigin = unstarted.failureOrigin;
      throw codedUnstartedTurnFailure(error as Error, unstarted);
    }
    throw error;
  }
  // Automatic recovery was not authorized for this attempt. A terminal record
  // never promises a retry that will not happen.
  if (failure.retryable === true) failure = automaticRecoveryUnavailableFailure(failure);
  // A partial/malformed stream may have emitted assistant/tool items (and
  // external side effects) before its terminal error. Persist every item the
  // SDK state observed before marking the turn failed so a later user revive
  // never replays work from an incomplete history. This does not retry or
  // rotate the ambiguous request.
  await flushRuntimeBatcher();
  if (coreRequestOutcomeUnknown || coreUnknownRecoveryFailure) {
    await historySink.reconcileConversationTruth({ requireDurable: true });
  } else {
    await historySink.reconcileConversationTruth();
  }
  if (attempt.triggerType === "session.context.compaction.requested") {
    return await settleFailedCompactionCheckpoint(deps, error, failure.code, notStartedToolCallIds);
  }
  if (
    !(await eventing.settle!({
      events: [
        { type: "turn.failed", payload: failure },
        { type: "session.status.changed", payload: { status: "failed" } },
      ],
      turnStatus: "failed",
      sessionStatus: "failed",
      activeTurnId: null,
      ...(notStartedToolCallIds.length > 0 ? { notStartedToolCallIds } : {}),
    }))
  ) {
    return claimedResult({ status: "cancelled" });
  }
  control.turnMetricOutcome = "failed";
  // The common failure path ends here: runAgentTurn marks the session
  // failed and returns "failed", and the session workflow then exits
  // WITHOUT calling failSession/markSessionIdle. Wake a spawned worker's
  // parent here too, so a manager learns of a worker that died inside its
  // turn (not just one failed by the workflow's failSession path). Turn
  // settlement already owns the durable outbox payload; this call only
  // delivers that exact turn-scoped row.
  await deliverFailedChildTurnToParent(
    { db, bus, settings, observability, wakeSessionWorkflow },
    input.workspaceId,
    input.sessionId,
    attempt.turnId,
  );
  return claimedResult({ status: "failed" });
}

/**
 * A compaction checkpoint (the idle one after a person's turn, or `/compact`)
 * is maintenance: when it fails for any reason, the chat itself is still fine.
 * Settle it as a failed compaction, exactly as a failed summary is: the
 * session returns to idle instead of failed, and a still-pending request is
 * consumed with its `skipped` landmark so it is not claimed again. The
 * person's next turn compacts at its usual threshold.
 */
async function settleFailedCompactionCheckpoint(
  deps: TurnFailureDeps,
  error: unknown,
  failureCode: string | undefined,
  notStartedToolCallIds: readonly string[],
): Promise<RunAgentTurnResult> {
  const { input, db, control, eventing, claimedResult, observability } = deps;
  // The turn records a short reason; the classification goes to telemetry.
  // Error class names only: never the message, which may hold content.
  const diagnostic = safeErrorDiagnostic(error);
  // Many error subclasses keep the inherited name "Error"; their class name
  // says more.
  const errorName =
    error instanceof Error ? error.constructor.name || error.name || "Error" : typeof error;
  observability.warn("Compaction checkpoint failed", {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    attemptId: input.attemptId,
    failureCode: failureCode ?? "unknown",
    errorName,
    ...(diagnostic.status !== undefined ? { status: diagnostic.status } : {}),
  });
  // A provider, quota or summary failure keeps its own reason. Anything else
  // happened before or around the summary, so say the checkpoint could not run
  // and name the error class rather than a bare "unexpected Error".
  const unclassifiedReason = compactionFailureReason(
    `unexpected ${error instanceof Error && error.name ? error.name : "unknown error"}`,
  );
  const payload =
    compactionFailureReasonFromError(error) === unclassifiedReason
      ? compactionFailureTurnEventPayload(error, {
          error: compactionFailureReason(`the checkpoint could not run (${errorName})`),
        })
      : compactionFailureTurnEventPayload(error);
  // Consuming needs the request to still be pending (settlement is stale
  // otherwise); a checkpoint that already started has consumed it. A failed
  // read throws into the post-claim database recovery like any settlement
  // error: settling idle with the request pending would claim it again.
  const requestPending = await isSessionCompactionRequested(db, input.workspaceId, input.sessionId);
  if (
    !(await eventing.settle!({
      events: [
        { type: "turn.failed", payload },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
      ...(requestPending ? { consumeRequestedCompactionFailure: true } : {}),
      ...(notStartedToolCallIds.length > 0 ? { notStartedToolCallIds } : {}),
    }))
  ) {
    return claimedResult({ status: "cancelled" });
  }
  control.turnMetricOutcome = "failed";
  control.activityStatus = "idle";
  return claimedResult({ status: "idle" });
}

/**
 * The turn's place in its sandbox backend's capacity line after this refusal:
 * the ticket its previous attempt parked with when the line has not reached
 * it yet (a person's message released it early), otherwise a new one at the
 * back, after the line slowed if this refusal is news about its pace. Null
 * when the failure names no backend. A large box needs more room than a
 * standard one, so its refusal waits in its own line and never holds standard
 * turns back; the refused box's size decides (sandboxCapacityRefusal). A
 * turn whose refusal slowed its line recently does not slow it again, so one
 * box that cannot be placed while others can never holds the line back.
 */
async function sandboxCapacityLinePlace(
  db: Parameters<typeof recordCapacityReleaseRefusal>[0],
  error: unknown,
  attempt: Pick<
    AttemptIdentityState,
    "sandboxCapacityWait" | "subscriptionCapacityRelease" | "executionGeneration"
  >,
): Promise<{
  backend: string;
  size?: "large";
  ticket: number;
  holdMs: number;
  slowedAt?: number;
  slows?: number;
} | null> {
  const refusal = sandboxCapacityRefusal(error);
  if (!refusal) return null;
  const { backend, size } = refusal;
  const held = attempt.sandboxCapacityWait;
  const continuing =
    held !== undefined &&
    held.backend === backend &&
    held.size === size &&
    held.executionGeneration + 1 === attempt.executionGeneration;
  const place = await recordCapacityReleaseRefusal(db, {
    line: sandboxCapacityLine(backend, size),
    ...(continuing
      ? {
          ticket: held.ticket,
          ...(held.slowedAt !== undefined ? { slowedAtMs: held.slowedAt } : {}),
          ...(held.slows !== undefined ? { slows: held.slows } : {}),
        }
      : {}),
  });
  // A turn its subscription pool's line just released found no room: that
  // line slows down too, so the pool's backlog follows the fleet's capacity
  // instead of piling into this line.
  const released = attempt.subscriptionCapacityRelease;
  if (released && released.executionGeneration + 1 === attempt.executionGeneration) {
    await slowCapacityReleaseLine(db, { line: released.line, ticket: released.ticket }).catch(
      (lineError: unknown) => {
        console.warn("subscription release line unavailable", safeErrorDiagnostic(lineError));
      },
    );
  }
  return {
    backend,
    ...(size ? { size } : {}),
    ticket: place.ticket,
    holdMs: place.holdMs,
    ...(place.slowedAtMs !== undefined ? { slowedAt: place.slowedAtMs } : {}),
    ...(place.slows !== undefined ? { slows: place.slows } : {}),
  };
}

/** An error of the given class, directly or anywhere in the cause chain. */
function hasErrorInCauseChain(
  error: unknown,
  type: abstract new (...args: never[]) => Error,
): boolean {
  let current = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (current instanceof type) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function findInCauseChain<T extends Error>(
  error: unknown,
  type: abstract new (...args: never[]) => T,
): T | null {
  let current = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (current instanceof type) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** An error code anywhere in the cause chain. */
function hasErrorCodeInCauseChain(error: unknown, matches: (code: string) => boolean): boolean {
  let current = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && matches(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const CORE_DISPATCH_AUTHORITY_LOST_CODES = new Set([
  "subscription_core_lease_lost",
  "subscription_core_access_lost",
  "subscription_core_source_disconnected",
  "subscription_core_source_unavailable",
]);

/**
 * The core turn lost the authority to dispatch on its account (its lease, its
 * access or its source), for any provider: an interruption alongside it is
 * settled by that path, never by an in-turn replay.
 */
function coreDispatchAuthorityLost(error: unknown): boolean {
  return hasErrorCodeInCauseChain(
    error,
    (code) =>
      CORE_DISPATCH_AUTHORITY_LOST_CODES.has(code) || code.endsWith("_credential_lease_lost"),
  );
}

/**
 * Failure codes that mean the response stream broke (ended without its
 * terminal event, or went silent after it began) rather than a provider
 * answer. Each provider classifies them as terminal on their own; with this
 * attempt's own settled request as the only obstacle they are recovered.
 */
const INTERRUPTED_RESPONSE_CODES = new Set([
  "invalid_sse_terminal",
  "codex_response_timeout",
  "xai_response_stream_idle_timeout",
  "xai_hosted_tool_continuation_stalled",
  "antigravity_stream_interrupted",
  "anthropic_stream_interrupted",
]);

/**
 * Classify a core subscription failure whose
 * only replay obstacle is this attempt's own interrupted request. Returns the
 * retryable failure the bounded provider recovery should use, or null when
 * the unknown outcome must stay terminal.
 */
export function ownInterruptedCoreRequestRecovery(
  error: unknown,
  core: Pick<CodexSubscriptionCoreTurn, "requests">,
  options: { displayName: string; isCodexTurn: boolean },
): ReturnType<typeof agentRunFailurePayload> | null {
  const lane = core.requests;
  if (!lane?.hasUnknownOutcome()) return null;
  if (lane.admissionRefused()) return null;
  if (!lane.unknownIsOwnAndSettled()) return null;
  // A complete provider terminal that is incomplete (for example the output
  // token limit) would end the same way again.
  if (findInCauseChain(error, CodexStreamingTerminalError)?.code === "response_incomplete") {
    return null;
  }
  const interrupted = {
    error: `The ${options.displayName} response was interrupted before it finished`,
    code: "provider_unavailable",
    retryable: true,
  };
  // After an interrupted request the tracker refuses the SDK's own retry with
  // the native unknown-outcome error; the SDK retried, so the cause was
  // transient.
  if (
    hasErrorCodeInCauseChain(
      error,
      (code) =>
        code === "subscription_core_request_outcome_unknown" ||
        INTERRUPTED_RESPONSE_CODES.has(code),
    )
  ) {
    return interrupted;
  }
  let failure: ReturnType<typeof agentRunFailurePayload>;
  try {
    failure = agentRunFailurePayload(error, { isCodexTurn: options.isCodexTurn });
  } catch {
    return null;
  }
  if (failure.code && INTERRUPTED_RESPONSE_CODES.has(failure.code)) return interrupted;
  return failure.retryable === true ? failure : null;
}

/**
 * A turn waiting on the replacement of a Modal box that could not start
 * programs, released because a drain could not save that box (see
 * releaseSandboxProcessStartReplacementWaiters), comes back fenced by the same
 * rotation. It stops with clear copy instead of waiting on saves that keep
 * failing, and so does a person's retry fenced by the same box; the box stays
 * fenced, so no turn reuses it. Any other failure, including the attempt that
 * requested the replacement, is returned as is.
 */
export async function sandboxBoxNotSavedStop(
  deps: Pick<TurnFailureDeps, "error" | "db" | "input"> & {
    attempt: Pick<TurnFailureDeps["attempt"], "turnId">;
  },
  reader: typeof readSessionTurnSandboxBoxNotSaved = readSessionTurnSandboxBoxNotSaved,
): Promise<unknown> {
  const { error, db, input, attempt } = deps;
  const transition = sandboxLifecycleTransitionDiagnostic(error);
  // The box stays fenced by its rotation, or by a drain capture retrying.
  if (
    !transition ||
    transition.reason === "provider_recovery_in_progress" ||
    !attempt.turnId ||
    isSandboxMachineReplacing(error)
  ) {
    return error;
  }
  const replaced = await reader(db, input.workspaceId, {
    sessionId: input.sessionId,
    turnId: attempt.turnId,
  }).catch(() => null);
  return replaced &&
    replaced.sandboxGroupId === transition.sandboxGroupId &&
    replaced.leaseEpoch === transition.leaseEpoch
    ? new SandboxBoxNotSavedError()
    : error;
}
