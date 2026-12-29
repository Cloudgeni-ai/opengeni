import type { SessionEvent } from "@opengeni/contracts";
import { absorbPendingTurnAdditions, getSessionEvent } from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import { TurnAttemptFencedError } from "../../turn-attempt-fenced";
import type { RunAgentTurnResult } from "../../types";
import { safeErrorDiagnostic } from "../errors/diagnostics";
import { SLOW_TURN_SETTLEMENT_MS, createPhaseTimer } from "../phase-timer";
import { flushHeldSessionUsageReceipts } from "../session-usage-custody";
import { subscriptionCoreTurnOf } from "../turn-context";
import { prepareRunAttemptInput } from "./model-input";
import type { StreamAttempt } from "./model-stream";
import { finishParallelSessionTitle } from "./session-title";

/** Ends the turn at this model step so the waiting Steer runs next. */
export async function handOverToSteer(
  modelStream: StreamAttempt,
): Promise<RunAgentTurnResult | "resume_after_withdrawn_handover"> {
  const {
    input,
    db,
    observability,
    runtimeCancellationSignal,
    control,
    eventing,
    providerTurn,
    historySink,
    claimedResult,
    finalizeTurnOpStreamOps,
  } = modelStream.run.deps;
  // Model-call admission found a Steer waiting for this turn and ended
  // the stream before the next request left the worker. Every event of
  // the completed step was consumed above. Hand over at this boundary:
  // the turn ends `superseded`, and the Steer runs next on the same,
  // unchanged history.
  // The replacement waits for every step below; a slow handover is
  // logged with where it spent its time.
  const handoverTiming = createPhaseTimer();
  let handoverOutcome = "failed";
  const settled = await (async () => {
    try {
      await historySink.reconcileConversationTruth({ requireDurable: true });
      handoverTiming.mark("reconcileMs");
      await subscriptionCoreTurnOf(providerTurn)?.requests?.checkpoint();
      handoverTiming.mark("checkpointMs");
      await finalizeTurnOpStreamOps();
      handoverTiming.mark("streamOpsMs");
      await finishParallelSessionTitle(modelStream.run);
      handoverTiming.mark("titleMs");
      await flushHeldSessionUsageReceipts(db, input.sessionId);
      handoverTiming.mark("usageReceiptsMs");
      const result = await eventing.settle!({
        events: [
          {
            type: "turn.superseded",
            payload: {
              reason: "steer",
              atModelStep: true,
              ...(modelStream.run.preemptedCutOffText
                ? { cutOffText: modelStream.run.preemptedCutOffText }
                : {}),
            },
          },
          { type: "session.status.changed", payload: { status: "queued" } },
        ],
        turnStatus: "superseded",
        sessionStatus: "queued",
        activeTurnId: null,
        requirePendingSteer: true,
      });
      handoverTiming.mark("settleMs");
      handoverOutcome =
        result === "pending_steer_withdrawn" ? result : result ? "superseded" : "stale";
      return result;
    } finally {
      // Also when a step throws: a slow failed handover still delays the Steer.
      const totalMs = handoverTiming.elapsedMs();
      if (totalMs >= SLOW_TURN_SETTLEMENT_MS) {
        observability.warn("slow Steer handover", {
          sessionId: input.sessionId,
          turnId: modelStream.run.activeTurnId,
          attemptId: input.attemptId,
          outcome: handoverOutcome,
          ...handoverTiming.phases(),
          totalMs,
        });
      }
    }
  })();
  if (settled === "pending_steer_withdrawn") {
    // The Steer was withdrawn or claimed in between. Keep working:
    // rebuild the input from the durable history and resume sampling.
    modelStream.run.preemptedCutOffText = "";
    modelStream.run.steerWatch?.rearm();
    await prepareRunAttemptInput(modelStream.run);
    return "resume_after_withdrawn_handover";
  }
  if (!settled) return claimedResult({ status: "cancelled", exitReason: "steer_handover_refused" });
  await eventing.preparedTools?.inputWaitYield?.sealForSettlement(runtimeCancellationSignal);
  // Metrics group user-directed supersession with cancellation; the
  // durable turn outcome remains the precise `superseded` truth.
  control.turnMetricOutcome = "cancelled";
  control.activityStatus = "idle";
  return claimedResult({ status: "idle" });
}

/** Adds the waiting `add_or_send` messages to the history and continues the same turn. */
export async function takeInAdditions(
  modelStream: StreamAttempt,
): Promise<"resume_after_turn_addition"> {
  const {
    input,
    db,
    bus,
    observability,
    attempt,
    providerTurn,
    historySink,
    finalizeTurnOpStreamOps,
  } = modelStream.run.deps;
  // Model-call admission found messages sent with `add_or_send` waiting
  // for this turn and ended the stream before the next request left the
  // worker; every event of the completed step was consumed above. Make
  // the step durable as the Steer handover does, then append the messages
  // after it (the cached prefix is unchanged) and continue the same turn.
  // Its approvals, questions and status are untouched.
  await historySink.reconcileConversationTruth({ requireDurable: true });
  await subscriptionCoreTurnOf(providerTurn)?.requests?.checkpoint();
  await finalizeTurnOpStreamOps();
  await flushHeldSessionUsageReceipts(db, input.sessionId);
  const taken = await absorbPendingTurnAdditions(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: modelStream.run.activeTurnId,
    executionGeneration: attempt.executionGeneration,
    attemptId: input.attemptId,
  });
  if (taken.fenced) throw new TurnAttemptFencedError("turn ended before adding a message");
  if (taken.absorbed === 0) modelStream.run.skipNextAdditionRead = true;
  // Live readers (the queue, the chat and callers following the message's
  // own turn) learn now that it joined this turn. The events are durable,
  // so a failed publish is caught up by their next read.
  if (bus && taken.eventIds.length > 0) {
    try {
      const events = (
        await Promise.all(
          taken.eventIds.map((eventId) => getSessionEvent(db, input.workspaceId, eventId)),
        )
      ).filter((event): event is SessionEvent => Boolean(event));
      await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, events);
    } catch (error) {
      observability.warn("turn addition event publish failed", {
        ...safeErrorDiagnostic(error),
        errorClass: "TurnAdditionEventPublishError",
        errorCode: "turn_addition_event_publish_failed",
        origin: "worker",
      });
    }
  }
  await prepareRunAttemptInput(modelStream.run);
  return "resume_after_turn_addition";
}
