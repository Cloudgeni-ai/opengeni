import {
  CONTINUATION_FAILED_GOAL_PAUSED_REASON,
  goalContinuationFailedRationale,
} from "@opengeni/contracts";
import {
  appendSessionHistoryItems,
  countLatestTurnsWithMessagePrefix,
  getSessionTurnHistoryTail,
  nextSessionHistoryPosition,
  recordUsageEvent,
  sessionTurnFinalReplyFacts,
  sessionTurnHasFinalReplyNudge,
} from "@opengeni/db";
import {
  TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS,
  compactionThresholdTokens,
  isHostedSearchEvidenceEchoText,
  toolFailureStopMessage,
} from "@opengeni/runtime";
import { TurnAttemptFencedError } from "../../turn-attempt-fenced";
import type { RunAgentTurnResult } from "../../types";
import { finalReplyNudge, needsFinalReply } from "../final-reply";
import { requestIdleCompactionAfterCompletedTurn } from "../idle-compaction-request";
import {
  TOOL_FAILURE_STOP_MESSAGE_ID,
  goalCompleteReplyMessage,
  inputWaitReply,
  inputWaitReplyMessage,
  isToolFailureStopHistoryItem,
  latestDurableTurnMessageText,
  toolFailureStopHistoryItem,
  toolFailureStopReplyMessage,
} from "../input-wait-reply";
import { requireAgentStreamFinalOutput } from "../quiescence";
import { flushHeldSessionUsageReceipts } from "../session-usage-custody";
import { subscriptionCoreTurnOf } from "../turn-context";
import { prepareRunAttemptInput } from "./model-input";
import type { StreamAttempt } from "./model-stream";
import { finishParallelSessionTitle } from "./session-title";

/** Ends an answered or waiting turn, or asks once more for an answer that is missing. */
export async function completeTurn(
  modelStream: StreamAttempt,
): Promise<RunAgentTurnResult | "reply_nudge"> {
  const {
    input,
    settings,
    db,
    observability,
    runtimeCancellationSignal,
    control,
    attempt,
    billingState,
    eventing,
    providerTurn,
    historySink,
    claimedResult,
    finalizeTurnOpStreamOps,
    turn,
  } = modelStream.run.deps;
  // A goal completion that carried a reply ends the turn at the tool
  // boundary like a wait, but that reply is the turn's final answer: it
  // settles exactly like an answered turn, never as a wait.
  // So does a turn the harness stopped because its tool calls kept
  // failing: its notice is the final answer. An active goal keeps going on
  // its paced continuations, and pauses only when this is the
  // TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS-th stopped turn in a row.
  const toolFailureStop =
    eventing.preparedTools?.inputWaitYield?.yielded === true
      ? eventing.preparedTools.inputWaitYield.toolFailureStop
      : null;
  const completionReply = toolFailureStop
    ? toolFailureStopMessage(toolFailureStop, {
        suggestAnotherModel: billingState.isByokTurn === true,
      })
    : eventing.preparedTools?.inputWaitYield?.yielded === true
      ? (eventing.preparedTools.inputWaitYield.finalReply ?? null)
      : null;
  if (toolFailureStop) {
    observability.warn("turn stopped after repeated failing tool calls", {
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
      tool: toolFailureStop.toolName,
      rule: toolFailureStop.rule,
      failures: toolFailureStop.failures,
    });
  }
  const pauseGoalForToolFailures =
    toolFailureStop !== null &&
    (await countLatestTurnsWithMessagePrefix(db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      excludeTurnId: modelStream.run.activeTurnId,
      messageIdPrefix: TOOL_FAILURE_STOP_MESSAGE_ID,
      limit: TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS - 1,
      sinceGoalActivated: true,
    }).catch(() => 0)) >=
      TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS - 1;
  const inputWaitYielded =
    eventing.preparedTools?.inputWaitYield?.yielded === true && completionReply === null;
  const streamFinalOutput =
    completionReply ??
    String(requireAgentStreamFinalOutput(eventing.stream!.finalOutput, inputWaitYielded));
  // A copied web-search record is not a reply: treat it as empty so the
  // turn asks for a real answer instead of publishing the copy.
  const suppressedEcho =
    completionReply === null && isHostedSearchEvidenceEchoText(streamFinalOutput);
  const finalOutput = suppressedEcho ? "" : streamFinalOutput;
  const durableReplyFacts =
    !inputWaitYielded && finalOutput.trim().length === 0
      ? await sessionTurnFinalReplyFacts(
          db,
          input.workspaceId,
          input.sessionId,
          modelStream.run.activeTurnId,
        )
      : { toolsExecuted: false, completedGoal: false };
  let emptyFinalReply = false;
  if (
    needsFinalReply({
      output: finalOutput,
      inputWaitYielded:
        inputWaitYielded || eventing.preparedTools?.inputWaitYield?.requested === true,
      interrupted: false, // interruption settlement returned above
      maintenance: turn.source === "compaction",
      toolsExecuted:
        modelStream.run.toolsExecuted ||
        modelStream.run.finalReplyNudged ||
        durableReplyFacts.toolsExecuted,
      completedGoal: durableReplyFacts.completedGoal,
      suppressedEcho,
      contentlessResponse: modelStream.run.contentlessResponseHandover,
    })
  ) {
    await historySink.reconcileConversationTruth({ requireDurable: true });
    await subscriptionCoreTurnOf(providerTurn)?.requests?.checkpoint();
    // Consult retained truth, including inactive compacted rows, so an
    // attempt replacement or compaction cannot spend this bound again.
    if (
      modelStream.run.finalReplyNudged ||
      (await sessionTurnHasFinalReplyNudge(
        db,
        input.workspaceId,
        input.sessionId,
        modelStream.run.activeTurnId,
        finalReplyNudge(modelStream.run.activeTurnId).content[0]!.text,
      ))
    ) {
      // A second empty response is a delivery-quality notice, not failed
      // execution: preserve goal continuation and later machine-input wakes.
      emptyFinalReply = true;
    } else {
      const appended = await appendSessionHistoryItems(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: modelStream.run.activeTurnId,
        expectedExecutionGeneration: attempt.executionGeneration,
        expectedAttemptId: input.attemptId,
        items: [
          {
            position: await nextSessionHistoryPosition(db, input.workspaceId, input.sessionId),
            item: finalReplyNudge(modelStream.run.activeTurnId),
          },
        ],
      });
      if (!appended) throw new TurnAttemptFencedError("turn ended before final reply handoff");
      modelStream.run.finalReplyNudged = true;
      await prepareRunAttemptInput(modelStream.run);
      return "reply_nudge";
    }
  }
  await eventing.preparedTools?.inputWaitYield?.sealForSettlement(runtimeCancellationSignal);
  // The final output is the newest message this stream completed, already
  // durable with its provider identity and phase. A phase-less settlement
  // copy is published only when this stream did not complete that text.
  const finalOutputAlreadyCompleted = modelStream.latestStreamedAssistantText === finalOutput;
  // A wait ends the turn with empty output; a human's message still gets
  // its answer recorded for unread attention and Slack. A wait's own
  // `reply` argument is that answer verbatim, shown as the agent's message.
  const waitReply = eventing.preparedTools?.inputWaitYield?.reply ?? null;
  const waitReplyMessage = inputWaitReplyMessage({
    waitAccepted: inputWaitYielded,
    waitReply,
    latestAssistantMessageText: modelStream.run.latestAssistantMessageText,
    attemptId: input.attemptId,
  });
  const reply = await inputWaitReply({
    inputWaitYielded,
    waitReply,
    turn,
    latestAssistantMessageText: modelStream.run.latestAssistantMessageText,
    readLatestDurableTurnMessage: async () =>
      await latestDurableTurnMessageText(db, {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: turn.id,
      }),
  });
  await historySink.reconcileConversationTruth({ requireDurable: true });
  // The harness's notice ends a stopped turn in history too, so the model's
  // next turn sees how this one ended.
  if (toolFailureStop) {
    const [last] = await getSessionTurnHistoryTail(db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
      limit: 1,
    });
    if (!isToolFailureStopHistoryItem(last, finalOutput)) {
      const appended = await appendSessionHistoryItems(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: modelStream.run.activeTurnId,
        expectedExecutionGeneration: attempt.executionGeneration,
        expectedAttemptId: input.attemptId,
        items: [
          {
            position: await nextSessionHistoryPosition(db, input.workspaceId, input.sessionId),
            item: toolFailureStopHistoryItem(finalOutput),
          },
        ],
      });
      if (!appended)
        return claimedResult({ status: "cancelled", exitReason: "tool_failure_stop_refused" });
    }
  }
  // Op-stream durability fence: the tool outputs are now durably in the
  // history store (a redispatch would NOT re-execute them), so this
  // turn's settled ops may advance their acked frontier — journal persist
  // then wire final ack (licensing the runner to GC its retained
  // frames). Best-effort: a miss leaves the runner's retention TTL to
  // reap, never fails a completed turn.
  await subscriptionCoreTurnOf(providerTurn)?.requests?.checkpoint();
  await finalizeTurnOpStreamOps();
  await finishParallelSessionTitle(modelStream.run);
  // Every task-usage receipt held after a failed write is durable before
  // the turn completes (a persistent failure enters DB-only recovery).
  await flushHeldSessionUsageReceipts(db, input.sessionId);
  if (
    !(await eventing.settle!({
      events: [
        ...(inputWaitYielded || finalOutputAlreadyCompleted
          ? []
          : [
              {
                type: "agent.message.completed" as const,
                payload:
                  completionReply === null
                    ? { text: finalOutput }
                    : toolFailureStop
                      ? toolFailureStopReplyMessage(finalOutput, input.attemptId)
                      : goalCompleteReplyMessage(finalOutput, input.attemptId),
              },
            ]),
        ...(waitReplyMessage
          ? [{ type: "agent.message.completed" as const, payload: waitReplyMessage }]
          : []),
        {
          type: "turn.completed",
          payload: {
            output: finalOutput,
            ...(reply === null ? {} : { reply }),
            ...(emptyFinalReply ? { emptyFinalReply: true } : {}),
          },
        },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      // A live voice call hears the wait's reply from any turn, including
      // one that placed the call: `reply` above is recorded only for a turn
      // that answers a person's message.
      ...(inputWaitYielded && waitReply?.trim() ? { inputWaitReply: waitReply } : {}),
      ...(pauseGoalForToolFailures
        ? {
            allowanceGoalPause: {
              reason: CONTINUATION_FAILED_GOAL_PAUSED_REASON,
              rationale: goalContinuationFailedRationale(
                { error: finalOutput },
                { sessionFailed: false },
              ),
            },
          }
        : {}),
    }))
  ) {
    return claimedResult({ status: "cancelled", exitReason: "turn_completion_refused" });
  }
  control.turnMetricOutcome = "completed";
  await recordUsageEvent(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    eventType: "agent_run.completed",
    quantity: 1,
    unit: "run",
    sourceResourceType: "session_turn",
    sourceResourceId: modelStream.run.activeTurnId,
    sessionId: input.sessionId,
    turnId: modelStream.run.activeTurnId,
    turnAttemptId: input.attemptId,
    idempotencyKey: `usage:agent_run.completed:${modelStream.run.activeTurnId}`,
  });
  // The turn is durably complete. If it left the session at the automatic
  // threshold, ask for the checkpoint now: this workflow's next work peek
  // claims it as standalone maintenance while the prompt cache is warm,
  // instead of the person's next message waiting for it. Best effort.
  await requestIdleCompactionAfterCompletedTurn({
    db,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: modelStream.run.activeTurnId,
    enabled: settings.idleContextCompactionEnabled,
    turn: { source: turn.source ?? "", initiatorKind: turn.initiator.kind },
    thresholdTokens: compactionThresholdTokens(eventing.modelRunSettings),
    automaticCompactionDeferred: modelStream.run.automaticCompaction.deferredAtLastCheck,
    logger: observability,
  });
  control.activityStatus = "idle";
  return claimedResult({ status: "idle" });
}
