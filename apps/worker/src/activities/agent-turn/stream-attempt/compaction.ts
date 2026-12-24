import { contextInputBudgetTokens } from "@opengeni/config";
import { sessionCompactionRequestTrigger } from "@opengeni/db";
import {
  ANTHROPIC_REQUEST_MAX_BYTES,
  type AnthropicRequestSizeError,
  AnthropicSizeRecoveryExhaustedError,
  compactionProviderRejection,
  findAnthropicRequestSizeError,
  findCompactionNeededError,
} from "@opengeni/runtime";
import { recordContextCompaction } from "../../../observability-metrics/compaction";
import {
  maybeCompactContext,
  settleFailedContextCompactionLandmark,
} from "../../context-compaction";
import { TurnAttemptFencedError } from "../../turn-attempt-fenced";
import type { RunAgentTurnResult } from "../../types";
import {
  logContextCompactionFailure,
  logContextCompactionRequest,
} from "../compaction-diagnostics";
import {
  isContextCompactionInterruption,
  settleContextCompactionInterruption,
} from "../compaction-interruption";
import {
  compactionFailureProviderMessage,
  compactionFailureReason,
  compactionFailureReasonFromError,
  compactionFailureTurnEventPayload,
  isCompactionSummaryFailure,
} from "../errors/compaction";
import { shouldRecoverCompactionProviderFailure } from "../errors/compaction-recovery";
import { classifyContextWindowOverflowError } from "../errors/provider-errors";
import {
  ProvidedSandboxSessionChangedError,
  compactionFirstPreparationEventPayload,
  isProvidedSessionManifestRefusal,
} from "../errors/sandbox-failures";
import { resolveCompactionRequestLabel } from "../idle-compaction-request";
import { waitForTurnOperation } from "../sandbox-provision";
import { flushHeldSessionUsageReceipts } from "../session-usage-custody";
import { isCoreSourceLifecycleError } from "../subscription-core-capacity";
import { prepareRunAttemptInput } from "./model-input";
import { makeRoomWithImageNotes } from "./request-size";
import { finishParallelSessionTitle } from "./session-title";
import type { TurnStream } from "./turn-stream";

async function forceContextCompaction(
  run: TurnStream,
  triggerLabel: "overflow" | "proactive" | "operator",
  recoverySignalTokens: number | null,
  requestSizeError?: AnthropicRequestSizeError | null,
) {
  const {
    input,
    db,
    observability,
    cancellationSignal,
    attempt,
    eventing,
    media,
    publishCompactionOutcomeEvents,
    compactSummarizer,
    compactionModelHistoryProjector,
    compactionModeOptions,
  } = run.deps;

  // "operator" here means the compaction consumes the durable request. Its
  // event and metric label is whoever asked: /compact, or the worker's own
  // idle checkpoint request (proactive). A request that vanished keeps the
  // operator label; the replacement transaction still requires it. The
  // label is display truth only, so a failed read never fails compaction.
  const label =
    triggerLabel === "operator"
      ? await resolveCompactionRequestLabel(() =>
          sessionCompactionRequestTrigger(db, input.workspaceId, input.sessionId),
        )
      : triggerLabel;
  // The idle checkpoint request (labelled proactive) is automatic: it
  // compacts only when enough history is new. The per-request token
  // threshold was already measured that way by the request guard before it
  // asked; stored-size and image triggers, overflow and /compact are not
  // gated.
  const tokenThresholdTrigger = triggerLabel === "operator" && label === "proactive";
  const outcome = await waitForTurnOperation(
    maybeCompactContext(
      db,
      eventing.modelRunSettings,
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: run.activeTurnId,
        executionGeneration: attempt.executionGeneration,
        attemptId: input.attemptId,
      },
      // Never reuse the persisted prior-turn signal for recovery. Proactive
      // guards provide their exact current provider-based signal; provider
      // overflows do not, so their diagnostic signal stays unknown/zero.
      // Forced recovery proves progress separately by comparing the
      // replacement with the current active-history estimate.
      recoverySignalTokens,
      compactSummarizer,
      {
        force: true,
        ...(triggerLabel === "operator" ? { clearRequestedCompaction: true } : {}),
        trigger: label,
        ...(tokenThresholdTrigger ? { tokenThresholdTrigger: true } : {}),
        ...(requestSizeError
          ? {
              requestSizeRecovery: {
                // Our own limit is known, so the summary may fill it. A proxy
                // may reject below the documented API maximum; after its 413
                // the summary reads at most half the rejected payload size.
                maxBytes:
                  requestSizeError.rejection === "preflight"
                    ? ANTHROPIC_REQUEST_MAX_BYTES
                    : Math.min(
                        ANTHROPIC_REQUEST_MAX_BYTES,
                        Math.floor(requestSizeError.requestSize.requestBytes / 2),
                      ),
                size: requestSizeError.requestSize,
              },
            }
          : {}),
        materializeHistory: media.materializeScreenshotHistory,
        projectModelInput: compactionModelHistoryProjector,
        ...compactionModeOptions,
      },
    ),
    cancellationSignal,
    undefined,
  );
  if (outcome.events.length > 0) {
    if (outcome.compacted) {
      recordContextCompaction(observability, label);
    }
    await publishCompactionOutcomeEvents(outcome.events);
  }
  return outcome;
}

/** Compacts the history when a request no longer fits, so the same turn can go on. A result ends this attempt; any other failure is thrown on. */
export async function recoverByCompacting(
  run: TurnStream,
  attemptError: unknown,
): Promise<RunAgentTurnResult | undefined> {
  const {
    input,
    db,
    observability,
    cancellationSignal,
    control,
    attempt,
    eventing,
    historySink,
    claimedResult,
    flushRuntimeBatcher,
    publishCompactionLiveEvents,
    turn,
    settleDeferredSteerAfterCompaction,
  } = run.deps;
  // Only a refusal on a real backend other than the first one this
  // attempt reached is a move. Any other refusal is the agent's own
  // conflict with the box and fails the turn as before, so each recovery
  // needs a new move and a fresh attempt never repeats it.
  if (
    isProvidedSessionManifestRefusal(attemptError) &&
    run.providedSessionMoves.movedUnderAttempt()
  ) {
    throw new ProvidedSandboxSessionChangedError(attemptError);
  }
  const requestSizeError = findAnthropicRequestSizeError(attemptError);
  const overflow = classifyContextWindowOverflowError(attemptError);
  const compactionNeeded = findCompactionNeededError(attemptError);
  const recoveryKind = compactionNeeded
    ? compactionNeeded.trigger === "operator"
      ? "operator"
      : "proactive"
    : overflow || requestSizeError
      ? "overflow"
      : null;
  if (!recoveryKind || !eventing.publish || !eventing.turnStartedPublished) {
    throw attemptError;
  }
  await flushRuntimeBatcher();
  await historySink.reconcileConversationTruth({ skipInputOnlyRows: true });
  logContextCompactionRequest(observability, {
    sessionId: input.sessionId,
    turnId: run.activeTurnId,
    reason: recoveryKind,
    compactionNeeded,
    requestSizeError,
  });
  // When compaction is needed before the turn's first model request,
  // preparation is still open. Settle it as an expected transition and
  // reopen it for the retried request, whose real dispatch then records
  // the preparation landmark and its startup sample.
  if (
    !eventing.firstModelRequestPreparationRecorded &&
    eventing.firstModelRequestPreparationStartedAt !== null
  ) {
    const durationMs = performance.now() - eventing.firstModelRequestPreparationStartedAt;
    eventing.firstModelRequestPreparationStartedAt = null;
    eventing.firstModelRequestCheckpointAt = null;
    await eventing.publish([
      {
        type: "turn.startup.phase.failed",
        payload: compactionFirstPreparationEventPayload(durationMs),
      },
    ]);
  }
  let compacted = false;
  let compactionHandled = false;
  let compactionFailureMessage: string | null = null;
  let compactionFailureError: unknown = null;
  let compactionRequestCleared = false;
  // Raised only because the provider-reported request reached the
  // automatic token threshold (not stored size, images or /compact).
  const tokenThreshold =
    recoveryKind === "proactive" &&
    compactionNeeded?.signalSource === "provider" &&
    compactionNeeded.trigger === "threshold";
  // Pictures fill a request that is too large in bytes, not text: replace them
  // by notes first, and make a checkpoint only when that isn't enough.
  const imageRoom = requestSizeError && turn.source !== "compaction" ? requestSizeError : null;
  const imagesNoted =
    imageRoom !== null && (await makeRoomWithImageNotes(run, imageRoom, "before_checkpoint"));
  try {
    // Null when image notes made room instead of a checkpoint.
    const outcome = imagesNoted
      ? null
      : await forceContextCompaction(
          run,
          recoveryKind,
          compactionNeeded?.signalTokens ?? null,
          requestSizeError,
        ).catch(async (error: unknown) => {
          if (
            imageRoom &&
            error instanceof AnthropicSizeRecoveryExhaustedError &&
            (await makeRoomWithImageNotes(run, imageRoom, "after_checkpoint"))
          )
            return null;
          throw error;
        });
    compacted = outcome?.compacted === true;
    if (!outcome) {
      compactionHandled = true;
    } else if (outcome.compacted) {
      compactionHandled = true;
      run.automaticCompaction.declinedAt = null;
    } else if (
      tokenThreshold &&
      compactionNeeded &&
      compactionNeeded.signalTokens < contextInputBudgetTokens(eventing.modelRunSettings)
    ) {
      // An automatic checkpoint that could not shrink the request (a
      // replacement no smaller than, or the same as, the last one)
      // leaves history as it is. The request still fits the model's
      // real window, so the turn continues; the guard waits for more
      // new history before asking again, and a real provider overflow
      // still compacts through its own recovery.
      compactionHandled = true;
      if (compactionNeeded.newHistoryTokens !== null) {
        run.automaticCompaction.declinedAt = compactionNeeded.newHistoryTokens;
      }
    } else {
      compactionHandled = recoveryKind === "operator" && outcome.requestConsumed;
      if (!compactionHandled) {
        compactionFailureMessage = compactionFailureReason(outcome.reason);
      }
    }
  } catch (compactError) {
    // Transient checkpoint-provider failures recover this same accepted
    // turn through the normal provider/capacity path. They are not an
    // empty summary and must not create a new goal continuation.
    if (
      shouldRecoverCompactionProviderFailure(compactError) ||
      isCoreSourceLifecycleError(compactError)
    )
      throw compactError;
    if (compactError instanceof TurnAttemptFencedError) throw compactError;
    // Refused before a checkpoint started, so no failed checkpoint is shown.
    if (compactError instanceof AnthropicSizeRecoveryExhaustedError) throw compactError;
    if (isContextCompactionInterruption(compactError, cancellationSignal)) {
      // Graceful worker shutdown (or a control's activity cancellation)
      // aborted the in-flight checkpoint request. That is not a
      // summarization failure: record it truthfully, keep any operator
      // request pending, and let the same-turn recovery path run.
      await settleContextCompactionInterruption(
        db,
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: run.activeTurnId!,
          executionGeneration: attempt.executionGeneration,
          attemptId: input.attemptId,
        },
        { publishLiveEvents: publishCompactionLiveEvents, observability },
      );
      throw compactError;
    }
    const landmark = await settleFailedContextCompactionLandmark(
      db,
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: run.activeTurnId!,
        executionGeneration: attempt.executionGeneration,
        attemptId: input.attemptId,
      },
      {
        clearRequestedCompaction: recoveryKind === "operator",
        publishLiveEvents: publishCompactionLiveEvents,
        providerRejection: compactionProviderRejection(compactError),
        providerMessage: compactionFailureProviderMessage(compactError),
      },
    );
    compactionRequestCleared = landmark.requestConsumed;
    if (!isCompactionSummaryFailure(compactError)) throw compactError;
    await finishParallelSessionTitle(run);
    const deferredSteer = await settleDeferredSteerAfterCompaction();
    if (deferredSteer) return deferredSteer;
    compactionFailureError = compactError;
    compactionFailureMessage = String(compactionFailureReasonFromError(compactError));
    logContextCompactionFailure(observability, {
      sessionId: input.sessionId,
      turnId: run.activeTurnId,
      error: compactError,
    });
  }
  if (
    !compactionHandled &&
    imageRoom &&
    (await makeRoomWithImageNotes(run, imageRoom, "after_checkpoint"))
  ) {
    compactionHandled = true;
  }
  if (!compactionHandled) {
    const errorMessage =
      compactionFailureMessage ??
      "compaction summarization failed: compaction produced no replacement history";
    await finishParallelSessionTitle(run);
    if (
      !(await eventing.settle!({
        events: [
          {
            type: "turn.failed",
            payload: compactionFailureTurnEventPayload(compactionFailureError, {
              error: errorMessage,
            }),
          },
          {
            type: "session.status.changed",
            payload: { status: "idle" },
          },
        ],
        turnStatus: "failed",
        sessionStatus: "idle",
        activeTurnId: null,
        ...(recoveryKind === "operator" && !compactionRequestCleared
          ? { consumeRequestedCompactionFailure: true }
          : {}),
      }))
    ) {
      return claimedResult({
        status: "cancelled",
        exitReason: "compaction_failure_settlement_refused",
      });
    }
    control.turnMetricOutcome = "failed";
    control.activityStatus = "idle";
    control.activityError = attemptError;
    // The failed turn settlement already defers ordinary internal
    // updates and makes the delivered goal-continuation receipt
    // terminal. End this workflow run as well: returning plain idle
    // would immediately synthesize another goal continuation against
    // the unchanged active history and repeat the same failed
    // compaction. A new human/API prompt, Steer, or explicitly requested
    // Compact remains a durable explicit wake and may retry; ordinary
    // machine updates stay pending for that actionable wake.
    return claimedResult({ status: "idle", deferredUntilWake: true });
  }
  await finishParallelSessionTitle(run);
  const deferredSteer = await settleDeferredSteerAfterCompaction();
  if (deferredSteer) return deferredSteer;
  if (turn.source === "compaction") {
    await flushHeldSessionUsageReceipts(db, input.sessionId);
    const settled = await eventing.settle!({
      events: [
        {
          type: "turn.completed",
          payload: {
            maintenance: "context_compaction",
            result: compacted ? "compacted" : "already_applied",
          },
        },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
    });
    if (!settled)
      return claimedResult({ status: "cancelled", exitReason: "compaction_settlement_refused" });
    control.turnMetricOutcome = "completed";
    control.activityStatus = "idle";
    return claimedResult({ status: "idle" });
  }
  // Codex parity: compaction remains inside the same logical turn and
  // the same activity. Rebuild the model-visible history from the
  // durable replacement and continue the sampling loop; do not create
  // a recovery event, a queue row, a fake user message, or a sandbox.
  observability.info("context compaction recovery retrying turn after compaction", {
    sessionId: input.sessionId,
    turnId: run.activeTurnId,
    reason: recoveryKind,
    compacted,
  });
  await prepareRunAttemptInput(run);
  return undefined;
}
