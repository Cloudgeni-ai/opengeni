import {
  RunItemStreamEvent,
  type RunStreamEvent,
  RunToolCallOutputItem,
  ToolCallError,
} from "@openai/agents-core";
import { type SessionEventMutation } from "@opengeni/db";
import { recordBatchFlush } from "../../observability-metrics/streaming";
import { createRuntimeBatcher, nextStreamEvent } from "../streaming";
import type { RunAgentTurnResult } from "../types";
import { PostCompactionContinuationEmptyError } from "./errors/compaction";
import { safeErrorDiagnostic } from "./errors/diagnostics";
import {
  followsResponseUsageCommit,
  repeatsTerminalResponse,
  responseSettlementOverlaps,
} from "./model-call-admission";
import { assertAgentStreamNotCancelled, assertSuccessfulAgentStreamCompletion } from "./quiescence";
import { runningTurnChecks } from "../running-turn-checks";
import { startSteerWatch } from "./steer-watch";
import { revalidateModelCallAdmission } from "./stream-attempt/call-admission";
import { recoverByCompacting } from "./stream-attempt/compaction";
import { completeTurn } from "./stream-attempt/completion";
import { handleStreamEvent, reportStreamFailure } from "./stream-attempt/events";
import { handOverToSteer, takeInAdditions } from "./stream-attempt/handovers";
import { runStreamOnce } from "./stream-attempt/model-request";
import {
  StreamAttempt,
  awaitResponseSettlement,
  closeResponseItems,
  enterModelRequestStage,
  openStreamAttempt,
  recordStreamBootstrap,
} from "./stream-attempt/model-stream";
import { guardWaitReplies, settlePendingApprovals } from "./stream-attempt/open-waits";
import {
  assertServedLatencyMode,
  recordAggregateUsage,
} from "./stream-attempt/response-settlement";
import {
  cancelParallelSessionTitle,
  finishParallelSessionTitle,
  startSessionTitle,
} from "./stream-attempt/session-title";
import { resumeStoredWork } from "./stream-attempt/stored-work";
import { TurnStream, type TurnStreamAttemptDeps } from "./stream-attempt/turn-stream";
import { isCoreSourceLifecycleError } from "./subscription-core-capacity";

// The SDK errors its stream instead of returning the batch if one function
// throws. Drain only this response's finalized peers through the same event,
// redaction and fenced receipt path. Only a successful drain rethrows the
// original failure: a lost fence or a failed write must still stop the attempt.
async function* completedPeersBeforeFailure(
  error: ToolCallError,
  pending: ReadonlySet<string>,
  completed: ReadonlySet<string>,
): AsyncGenerator<RunStreamEvent> {
  const items: unknown = Reflect.get(error, Symbol.for("opengeni.toolCall.completedPeers"));
  if (Array.isArray(items)) {
    for (const item of items) {
      if (!(item instanceof RunToolCallOutputItem) || item.rawItem.type !== "function_call_result")
        continue;
      const id = item.rawItem.callId;
      if (pending.has(id) && !completed.has(id)) yield new RunItemStreamEvent("tool_output", item);
    }
  }
  throw error;
}

async function runStreamAttempt(
  run: TurnStream,
  options: {
    requireTerminalModelResponse: boolean;
  },
): Promise<
  | RunAgentTurnResult
  | "reply_nudge"
  | "resume_after_withdrawn_handover"
  | "resume_after_turn_addition"
> {
  const {
    observability,
    cancellationSignal,
    runtimeCancellationSignal,
    activityContext,
    billingState,
    eventing,
    leases,
    throwIfWorkerShuttingDown,
    throwIfTurnCancelled,
    withProviderRequestContext,
  } = run.deps;

  await openStreamAttempt(run, options);
  eventing.batcher = null;
  throwIfWorkerShuttingDown();
  throwIfTurnCancelled();
  const modelStream = new StreamAttempt(run);

  eventing.enterModelRequestStage = (stage) => enterModelRequestStage(modelStream, stage);

  if (billingState.isCodexTurn) {
    leases.codex.assertUsable();
  } else if (leases.codex.lost) {
    throw new Error("Codex credential lease expired before the model run");
  }
  if (leases.xai.lost) {
    throw new Error("xAI credential lease expired before the model run");
  }
  if (billingState.isAntigravityTurn) leases.antigravity.assertUsable();
  if (billingState.isCursorTurn) leases.cursor.assertUsable();
  try {
    eventing.stream = await withProviderRequestContext(() => runStreamOnce(modelStream));
    guardWaitReplies(modelStream);
  } catch (error) {
    modelStream.modelCallAdmission.fail(error);
    modelStream.modelCallAdmission.close();
    throw error;
  }
  eventing.batcher = createRuntimeBatcher<SessionEventMutation<"event">>(
    async (events, mutations = []) => {
      await eventing.publish!(
        events,
        false,
        mutations.length === 0
          ? undefined
          : async (tx, fence) => {
              for (const mutate of mutations) {
                if (!(await mutate(tx, fence))) return false;
              }
              return true;
            },
      );
    },
    {
      onFlush: ({ events, durationSeconds }) =>
        recordBatchFlush(observability, { events, durationSeconds }),
    },
  );

  modelStream.streamBootstrapStartedAt = performance.now();

  const sdkIterator = eventing.stream.toStream()[Symbol.asyncIterator]();
  let iterator: AsyncIterator<RunStreamEvent> = sdkIterator;
  const closeStreamWaitAdmission = eventing.preparedTools?.inputWaitYield?.captureStreamClose();
  let streamDone = false;

  try {
    while (true) {
      const read = nextStreamEvent(iterator, activityContext);
      // A settlement failure ends the attempt now, as when it was awaited
      // inline, rather than after the response's tools finish. The read it
      // abandons may still reject; that rejection is already handled.
      if (modelStream.responseSettlement) void read.catch(() => undefined);
      let next: IteratorResult<RunStreamEvent>;
      try {
        next = await (modelStream.responseSettlement
          ? Promise.race([read, modelStream.responseSettlement.failed])
          : read);
      } catch (error) {
        if (
          iterator !== sdkIterator ||
          !(error instanceof ToolCallError) ||
          error.state !== eventing.stream.state ||
          error !== eventing.stream.error
        ) {
          throw error;
        }
        iterator = completedPeersBeforeFailure(
          error,
          modelStream.currentToolBatchCallIds,
          modelStream.currentToolBatchCompletedCallIds,
        );
        continue;
      }
      recordStreamBootstrap(modelStream);
      if (next.done) {
        closeResponseItems(modelStream);
        await awaitResponseSettlement(modelStream);
        streamDone = true;
        break;
      }
      // An item of the response whose usage is being prepared commits with
      // that usage. Anything else ends the response's items first.
      const sdkEvent = next.value;
      if (modelStream.openResponseItems?.isOpen() && repeatsTerminalResponse(sdkEvent)) {
        assertServedLatencyMode(modelStream, sdkEvent);
        continue;
      }
      const responseItems =
        modelStream.openResponseItems?.isOpen() && responseSettlementOverlaps(sdkEvent)
          ? modelStream.openResponseItems
          : null;
      if (!responseItems) closeResponseItems(modelStream);
      if (modelStream.responseSettlement && !responseSettlementOverlaps(sdkEvent)) {
        if (followsResponseUsageCommit(sdkEvent)) await modelStream.responseSettlement.committed;
        else await awaitResponseSettlement(modelStream);
      }
      await handleStreamEvent(modelStream, sdkEvent, responseItems);
    }
  } catch (error) {
    modelStream.modelCallAdmission.fail(error);
    // Event processing can fail while SDK completion is still pending.
    // Close this stream before any failure publication; a legitimate
    // compaction retry may start a new, independently fenced generation.
    closeStreamWaitAdmission?.();
    await reportStreamFailure(modelStream, error);
    throw error;
  } finally {
    modelStream.modelCallAdmission.close();
    if (!streamDone) {
      // ReadableStream cancellation synchronously trips the Agents SDK's
      // abort controller, but its returned promise may wait for an
      // uncooperative provider producer. Once this attempt is fenced,
      // awaiting that provider-side cleanup pins the Temporal activity
      // (and therefore Pause) even though every late write is already
      // rejected. Start cancellation and detach only its cleanup wait;
      // the SDK abort signal stops the producer and the durable attempt
      // fence remains the authority for every callback that arrives late.
      void iterator.return?.().catch(() => undefined);
    }
  }
  await assertSuccessfulAgentStreamCompletion({
    batcherFlush: eventing.batcher.flush(),
    stream: eventing.stream,
    temporalCancellationSignal: cancellationSignal,
    runtimeCancellationSignal,
  });
  // SDK handover preserves queued events; only compact once their outputs
  // and receipts have crossed the ordinary durable publication boundary.
  if (modelStream.compactionHandover) throw modelStream.compactionHandover;
  // External Codemode stays reachable until finalization. Close wait
  // admission before any terminal output/history decision, and drain an
  // already-admitted wait before consulting the actual runner-yield latch.
  // Drain trusted receipts before deciding whether an empty stream may need
  // a handoff. Do not terminally seal the attempt until that decision: the
  // one same-turn stream still uses the ordinary input-wait admission gate.
  await eventing.preparedTools?.inputWaitYield?.drainForHandoff(runtimeCancellationSignal);
  if (
    options.requireTerminalModelResponse &&
    !eventing.preparedTools?.inputWaitYield?.yielded &&
    // A handover to a Steer deliberately ends this stream before its
    // first request; it is settled below, not recovered. So does taking in
    // an added message.
    !run.steerHandover &&
    !run.additionHandover &&
    eventing.stream.interruptions.length === 0 &&
    run.modelResponseState.responseCount === modelStream.responseCountBeforeStream
  ) {
    // A fresh post-compaction stream may be returned already cancelled by
    // the SDK/runtime without yielding an event or terminal response. That
    // is not a completed logical turn: accepting finalOutput's undefined ->
    // empty-string fallback would release the queue and start newer user
    // work. Cancellation retains priority; otherwise checkpoint and recover
    // this exact turn from the durable compacted history. An actual runtime
    // wait yield deliberately needs no subsequent provider response.
    throwIfWorkerShuttingDown();
    throwIfTurnCancelled();
    throw new PostCompactionContinuationEmptyError();
  }
  assertAgentStreamNotCancelled(eventing.stream.cancelled);
  await recordAggregateUsage(modelStream);
  const pausedResult = await settlePendingApprovals(modelStream);
  if (pausedResult) return pausedResult;

  if (run.steerHandover) {
    return await handOverToSteer(modelStream);
  }
  if (run.additionHandover) {
    return await takeInAdditions(modelStream);
  }
  return await completeTurn(modelStream);
}

export async function runTurnStreamAttempt(
  deps: TurnStreamAttemptDeps,
): Promise<RunAgentTurnResult> {
  const {
    input,
    db,
    runtime,
    observability,
    runtimeCancellationSignal,
    eventing,
    turn,
    generateSessionTitleInParallel,
  } = deps;

  const run = new TurnStream(deps);

  const resumedResult = await resumeStoredWork(run);
  if (resumedResult) return resumedResult;
  if (
    turn.source !== "compaction" &&
    generateSessionTitleInParallel &&
    runtime.generateSessionTitle &&
    !runtimeCancellationSignal.aborted
  ) {
    // Preparation may have spent the last allowance on a completed summary.
    // Neither the title sidecar nor ordinary inference may dispatch afterward:
    // the title is admitted here, every request of the stream at model entry.
    await revalidateModelCallAdmission(run);
    if (!runtimeCancellationSignal.aborted) startSessionTitle(run);
  }
  try {
    if (run.yieldsToSteer) {
      run.steerWatch = await startSteerWatch({
        db,
        events: eventing.liveEvents,
        checks: runningTurnChecks(db, observability),
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: run.activeTurnId,
        attemptId: input.attemptId,
        onPending: (pending) =>
          eventing.toolCancellationFenceRef.current?.setForegroundWaitYield(pending),
        onError: (error) =>
          observability.warn("steer watch check failed", {
            sessionId: input.sessionId,
            turnId: run.activeTurnId,
            ...safeErrorDiagnostic(error),
          }),
      });
    }
    let retriedAfterCompaction = false;
    run.finalReplyNudged = await deps.storedWorkReads.finalReplyNudged.take();
    while (true) {
      try {
        const result = await runStreamAttempt(run, {
          requireTerminalModelResponse: retriedAfterCompaction,
        });
        if (
          result === "reply_nudge" ||
          result === "resume_after_withdrawn_handover" ||
          result === "resume_after_turn_addition"
        ) {
          continue;
        }
        if (retriedAfterCompaction) {
          observability.info("context compaction recovery succeeded after in-activity retry", {
            sessionId: input.sessionId,
            turnId: run.activeTurnId,
          });
        }
        return result;
      } catch (attemptError) {
        const compactionResult = await recoverByCompacting(run, attemptError);
        if (compactionResult) return compactionResult;
        retriedAfterCompaction = true;
      }
    }
  } catch (error) {
    // A lifecycle disconnect or quarantine fences the next request, not the
    // already admitted title stream. Join and persist its bounded response
    // before recovery.
    if (isCoreSourceLifecycleError(error)) await finishParallelSessionTitle(run);
    throw error;
  } finally {
    run.steerWatch?.close();
    await cancelParallelSessionTitle(run);
  }
}
