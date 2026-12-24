import type { RunStreamEvent } from "@openai/agents-core";
import type { RetainedArtifactMetadata } from "@opengeni/contracts";
import {
  type ReplyItemsAroundCall,
  type SessionEventMutation,
  registerPendingSessionToolCall,
  updatePendingSessionToolCallReply,
} from "@opengeni/db";
import {
  type AgentToolMetricFamily,
  agentToolCallOutcome,
  agentToolMetricFamily,
  measureMcpPhase,
  recordAgentToolCall,
  turnExecutionTelemetryKey,
  withMcpCallIdentity,
} from "@opengeni/observability";
import {
  findCompactionNeededError,
  isOpeningToolLoadResponse,
  isPreemptedModelResponse,
  isProviderStreamFailure,
  normalizeSdkEvent,
  preemptedResponseCutOffText,
  releaseMcpResultCustomDataFromSdkEvent,
  withMcpToolDisplayMetadata,
  withToolCallFamily,
} from "@opengeni/runtime";
import { recordTurnStartupPhase } from "../../../observability-metrics/turn-startup";
import {
  compactGeneratedImageSdkEvent,
  generatedImageFromSdkEvent,
  isCompletedGeneratedImageSdkEvent,
} from "../../generated-images";
import { TurnAttemptFencedError } from "../../turn-attempt-fenced";
import { modelPreparationFailureEventPayload } from "../errors/compaction";
import { agentRunFailurePayload } from "../errors/failure-payload";
import { completedToolCallFromSdkEvent, pendingToolCallFromSdkEvent } from "../history";
import { inputWaitReplyMessage } from "../input-wait-reply";
import { logProviderStreamFailure } from "../provider-stream-failure";
import { turnOperationCancellationFailure } from "../sandbox-provision";
import { withRetainedResultRedaction } from "../secret-output-redaction";
import {
  publishFallbackProviderEvents,
  settleFallbackProviderFirstByte,
} from "./fallback-provider";
import {
  type CollectedResponseItems,
  type StreamAttempt,
  closeResponseItems,
  requestProvider,
} from "./model-stream";
import { settleModelResponse } from "./response-settlement";
import { startRoutedTitle } from "./session-title";
import { recordToolResult, startToolCall } from "./tool-results";
import { servingProductModelId, servingProvider } from "./turn-stream";

/** What recording one SDK event has found out so far: its checkpoint, its retained images and the calls it settles. */
export class StreamEventRecord {
  readonly modelStream: StreamAttempt;
  stableToolCallIdsToClear: string[] | null = null;
  stableToolHistoryCommitted = false;
  newlyDurableToolCallId: string | null = null;
  completedCurrentToolBatch = false;
  retainedScreenshotMetadata: RetainedArtifactMetadata | null = null;
  normalizedSdkEvents: ReturnType<typeof normalizeSdkEvent> | null = null;
  toolCheckpoint!: SessionEventMutation<"event"> | undefined;
  toolCallCollected = false;
  /** An earlier call of the reply whose stored receipt this event changes, with what it holds now. */
  earlierCall: { callId: string; replyItems: ReplyItemsAroundCall } | undefined;

  constructor(modelStream: StreamAttempt) {
    this.modelStream = modelStream;
  }
}

/** Publishes the event's timeline entries in order, each with the checkpoint it carries. */
async function publishSdkEvents(
  record: StreamEventRecord,
  responseItems: CollectedResponseItems | null,
  pendingToolCall: ReturnType<typeof pendingToolCallFromSdkEvent>,
  normalized: ReturnType<typeof normalizeSdkEvent>,
): Promise<void> {
  const { input, observability, eventing, historySink, runSettings } = record.modelStream.run.deps;
  // A model-written copy of a search record is never shown as chat text.
  for (const event of record.modelStream.providerAnswerMarkup.filter(
    record.modelStream.evidenceEchoGuard.filter(normalized),
  )) {
    let outputFamily: AgentToolMetricFamily = "other";
    if (event.type === "agent.toolCall.created") {
      const preparedServers = eventing.preparedTools?.mcpServers ?? [];
      // Display metadata and the content-free analytics family are
      // event-copy enrichments only; the executable call is unchanged.
      event.payload = withToolCallFamily(
        preparedServers,
        runSettings.mcpServers,
        withMcpToolDisplayMetadata(preparedServers, event.payload),
      );
      const created = event.payload as {
        id?: unknown;
        name?: unknown;
        toolName?: unknown;
        toolFamily?: unknown;
      };
      if (typeof created.id === "string") {
        const family = agentToolMetricFamily(
          typeof created.toolFamily === "string" ? created.toolFamily : null,
          typeof created.name === "string"
            ? created.name
            : typeof created.toolName === "string"
              ? created.toolName
              : null,
        );
        record.modelStream.toolCallMetricStarts.set(created.id, {
          family,
          startedAtMs: performance.now(),
        });
        // The payload id is the SDK call id: one family per call.
        record.modelStream.stepTiming.noteToolCallFamily(created.id, family);
      }
    }
    if (event.type === "agent.toolCall.output") {
      const id = (event.payload as { id?: unknown }).id;
      const started =
        typeof id === "string" ? record.modelStream.toolCallMetricStarts.get(id) : undefined;
      if (typeof id === "string") record.modelStream.toolCallMetricStarts.delete(id);
      if (started) outputFamily = started.family;
      recordAgentToolCall(observability, {
        family: started?.family ?? "other",
        outcome: agentToolCallOutcome(event.payload),
        ...(started ? { durationMs: performance.now() - started.startedAtMs } : {}),
      });
    }
    record.modelStream.streamTiming.onEvent(event.type);
    const checkpoint =
      event.type === "agent.toolCall.created" || event.type === "agent.toolCall.output"
        ? record.toolCheckpoint
        : undefined;
    if (event.type === "agent.toolCall.output") {
      const batcher = eventing.batcher!;
      // An accepted wait's verbatim reply is made durable before the
      // tool result that follows its acceptance, after the response's
      // own text, so an approval pause or a retried activity cannot lose
      // it. Settlement and later activities then find it as the turn's
      // latest message and do not publish it again.
      // A goal completion's reply is the turn's final output instead:
      // settlement publishes it once, with the turn's completion.
      const gate = eventing.preparedTools?.inputWaitYield;
      const acceptedReply = gate?.finalReply === null ? (gate?.reply ?? null) : null;
      if (acceptedReply !== null && !record.modelStream.run.waitReplyPublished) {
        record.modelStream.run.waitReplyPublished = true;
        const message = inputWaitReplyMessage({
          waitAccepted: true,
          waitReply: acceptedReply,
          latestAssistantMessageText: record.modelStream.run.latestAssistantMessageText,
          attemptId: input.attemptId,
        });
        if (message) {
          await batcher.push({ type: "agent.message.completed", payload: message });
          record.modelStream.run.latestAssistantMessageText = message.text;
        }
      }
      const outputPersistenceStartedAt = performance.now();
      await withMcpCallIdentity((event.payload as { id: string }).id, () =>
        measureMcpPhase("event_persistence", async () => {
          if (checkpoint && record.stableToolCallIdsToClear) {
            await historySink.reconcileConversationTruth({
              requireDurable: true,
              completedToolCallIds: record.stableToolCallIdsToClear,
              persist: async (history) => {
                await batcher.push(event, async (tx, fence) => {
                  if (!(await checkpoint(tx, fence))) return false;
                  return history(tx, fence);
                });
                return true;
              },
            });
            record.stableToolHistoryCommitted = true;
          } else {
            await batcher.push(event, checkpoint);
          }
        }),
      );
      record.modelStream.stepTiming.onOutputPersisted(
        outputFamily,
        performance.now() - outputPersistenceStartedAt,
      );
    } else if (responseItems) {
      // Committed with the response's usage (closed below).
      responseItems.events.push(event);
      if (checkpoint) {
        responseItems.mutations.push(checkpoint);
        if (pendingToolCall) record.toolCallCollected = true;
      }
    } else {
      await eventing.batcher!.push(event, checkpoint);
    }
    if (checkpoint) record.toolCheckpoint = undefined;
    if (event.type === "agent.message.completed") {
      // Completed messages are structural: push returns once durable.
      record.modelStream.latestStreamedAssistantText = (event.payload as { text: string }).text;
      record.modelStream.run.latestAssistantMessageText =
        record.modelStream.latestStreamedAssistantText;
    }
  }
}

/** Makes one settled SDK event durable: the calls it starts, the results it brings and its timeline events. */
async function recordStreamEvent(
  modelStream: StreamAttempt,
  sdkEvent: RunStreamEvent,
  durableSdkEvent: unknown,
  responseItems: CollectedResponseItems | null,
): Promise<void> {
  const {
    input,
    db,
    observability,
    startVideoGenerationWorkflow,
    attempt,
    eventing,
    historySink,
    media,
    finalizeTurnOpStreamOps,
    videoGenerationAcceptancesByCallId,
  } = modelStream.run.deps;

  const record = new StreamEventRecord(modelStream);

  const pendingToolCall = pendingToolCallFromSdkEvent(durableSdkEvent);
  const earlierCall = modelStream.reply.add(durableSdkEvent, pendingToolCall);
  if (earlierCall && !responseItems) {
    // The result of a tool search that ran with the response came between, and
    // the earlier call's receipt was stored before this item was read.
    record.earlierCall = {
      callId: earlierCall.callId,
      replyItems: modelStream.reply.around(earlierCall),
    };
  }
  // A new call's own receipt carries the change; any other item needs a write.
  if (record.earlierCall && !pendingToolCall) {
    const stored = await updatePendingSessionToolCallReply(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
      executionGeneration: attempt.executionGeneration,
      attemptId: input.attemptId,
      ...record.earlierCall,
    });
    if (!stored.accepted)
      throw new TurnAttemptFencedError("turn attempt ended while recording its reply");
  }

  if (pendingToolCall) {
    startToolCall(record, pendingToolCall);
  }
  const completedToolCall = completedToolCallFromSdkEvent(durableSdkEvent);
  if (completedToolCall) {
    await recordToolResult(record, durableSdkEvent, completedToolCall);
  }
  const normalized =
    record.normalizedSdkEvents ??
    normalizeSdkEvent(
      durableSdkEvent as RunStreamEvent,
      withRetainedResultRedaction(
        eventing.secretOutputRedaction,
        record.retainedScreenshotMetadata
          ? {
              messagePhases: modelStream.messagePhases,
              toolOutputOverride: record.retainedScreenshotMetadata,
              retainedOutputEvidence: record.retainedScreenshotMetadata.available
                ? record.retainedScreenshotMetadata
                : {
                    available: false,
                    reason: record.retainedScreenshotMetadata.reason,
                  },
            }
          : { messagePhases: modelStream.messagePhases },
      ),
    );

  await publishSdkEvents(record, responseItems, pendingToolCall, normalized);
  if (record.toolCheckpoint && pendingToolCall) {
    // Internal SDK registration items deliberately have no timeline
    // projection. Preserve their receipt without inventing a UI event.
    const registered = await registerPendingSessionToolCall(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
      executionGeneration: attempt.executionGeneration,
      attemptId: input.attemptId,
      modelToolOutputTruncationTokens: eventing.modelRunSettings.modelToolOutputTruncationTokens,
      callId: pendingToolCall.callId,
      callType: pendingToolCall.callType,
      callItem: pendingToolCall.callItem as Record<string, unknown>,
      replyItems: modelStream.reply.around(pendingToolCall),
      earlierCall: record.earlierCall,
    });
    if (!registered.accepted)
      throw new TurnAttemptFencedError("turn attempt ended while recording an in-flight tool call");
  }
  // Its receipt and created event are committed: the call may run. A
  // collected call runs once the response's usage commit carries it.
  if (pendingToolCall) {
    if (record.toolCallCollected) responseItems!.callIds.push(pendingToolCall.callId);
    else modelStream.modelCallAdmission.toolCallDurable(pendingToolCall.callId);
  }
  if (responseItems && sdkEvent.type === "run_item_stream_event") responseItems.read(sdkEvent.item);
  const videoAcceptance = completedToolCall
    ? videoGenerationAcceptancesByCallId.get(completedToolCall.callId)
    : undefined;
  if (videoAcceptance && startVideoGenerationWorkflow) {
    try {
      await startVideoGenerationWorkflow({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        operationId: videoAcceptance.operationId,
      });
    } catch (error) {
      // The accepted operation and its exact output are durable together.
      observability.warn("Video generation workflow start deferred", {
        operationId: videoAcceptance.operationId,
        errorClass: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }
  // Structural tool-output events await their durable append before
  // push returns. The complete result is now retained in the event
  // row and pending-call recovery receipt, so release only our
  // duplicate live SDK marker before a long turn accumulates it.
  releaseMcpResultCustomDataFromSdkEvent(durableSdkEvent);
  if (record.stableToolCallIdsToClear) {
    if (!record.stableToolHistoryCommitted)
      await historySink.reconcileConversationTruth({
        requireDurable: true,
        completedToolCallIds: record.stableToolCallIdsToClear,
      });
    if (record.completedCurrentToolBatch) {
      modelStream.currentToolBatchCallIds = new Set<string>();
      modelStream.currentToolBatchCompletedCallIds = new Set<string>();
    }
    for (const callId of record.stableToolCallIdsToClear) {
      media.retainedSessionImageCallIds.delete(callId);
      media.retainedSessionImageKindsByCallId.delete(callId);
    }
  }
  if (record.newlyDurableToolCallId) {
    // The exact call/result receipt and structural output event are now
    // durable even when parallel SDK history is still non-monotonic.
    // Release only this result owner's completed foreground ops. A
    // missing/duplicate receipt cannot license new output collection;
    // the complete-turn hook remains its later durability boundary.
    await finalizeTurnOpStreamOps([record.newlyDurableToolCallId]);
  }
}

/** Settles, records and publishes one event the SDK delivered. */
export async function handleStreamEvent(
  modelStream: StreamAttempt,
  sdkEvent: RunStreamEvent,
  responseItems: CollectedResponseItems | null,
): Promise<void> {
  const { media } = modelStream.run.deps;
  if (sdkEvent.type === "raw_model_stream_event") {
    modelStream.openingToolLoadInFlight = isOpeningToolLoadResponse(sdkEvent.data);
    // The fallback holds opening events until this route can no longer
    // switch. Start the title alongside the rest of the response.
    if (!modelStream.openingToolLoadInFlight) startRoutedTitle(modelStream.run);
  }
  if (!modelStream.openingToolLoadInFlight) await settleFallbackProviderFirstByte(modelStream);
  const generatedImage = generatedImageFromSdkEvent(sdkEvent);
  if (isCompletedGeneratedImageSdkEvent(sdkEvent) && !generatedImage) {
    throw new Error("Completed native image item could not cross the retained-artifact boundary");
  }
  const generatedImageReceipt = generatedImage
    ? await media.retainNativeGeneratedImage(generatedImage)
    : null;
  await settleModelResponse(modelStream, sdkEvent);
  if (sdkEvent.type === "raw_model_stream_event" && isPreemptedModelResponse(sdkEvent.data)) {
    // A Steer cut this model request short. The SDK either ends the run
    // with the completed text or asks for another step, which admission
    // then hands over; both settle below as a handover.
    modelStream.run.steerHandover = true;
    modelStream.run.preemptedCutOffText += preemptedResponseCutOffText(sdkEvent.data);
  }
  const durableSdkEvent = generatedImageReceipt
    ? compactGeneratedImageSdkEvent(sdkEvent, generatedImageReceipt)
    : sdkEvent;
  await recordStreamEvent(modelStream, sdkEvent, durableSdkEvent, responseItems);
}

/** Waits for the response still settling, then records and publishes that the stream failed. */
export async function reportStreamFailure(
  modelStream: StreamAttempt,
  error: unknown,
): Promise<void> {
  const {
    input,
    observability,
    cancellationSignal,
    runtimeCancellationSignal,
    dispatchId,
    attempt,
    billingState,
    eventing,
    activeSandboxBackend,
    groupBoxBackend,
    turnExecutionPolicy,
    turnTools,
  } = modelStream.run.deps;
  // A response still settling commits its usage before any failure is
  // published, with the items read so far; its own failure is the error
  // being handled here. Admission already failed, so none of its tools runs.
  closeResponseItems(modelStream);
  await modelStream.responseSettlement?.settled.catch(() => undefined);
  if (modelStream.fallbackProviderRequestLifecycleStartedAt !== null) {
    const failedAt = performance.now();
    const durationMs = Math.max(
      0,
      failedAt - modelStream.fallbackProviderRequestLifecycleStartedAt,
    );
    // The provider's own stream failed after it started answering and
    // before its terminal response (marked at the provider boundary by
    // observeProviderStream). A Stop, Pause or worker shutdown is ours,
    // never the provider failing.
    if (
      isProviderStreamFailure(error) &&
      !cancellationSignal?.aborted &&
      !runtimeCancellationSignal.aborted &&
      turnOperationCancellationFailure(error) === null
    ) {
      logProviderStreamFailure(observability, {
        correlationId: () =>
          turnExecutionTelemetryKey(input.workspaceId, input.sessionId, input.attemptId),
        provider: servingProvider(modelStream.run)?.id ?? modelStream.streamProvider,
        providerKind: servingProvider(modelStream.run)?.kind,
        model: servingProductModelId(modelStream.run),
        durationMs,
        ...(modelStream.fallbackProviderFirstByteAt !== null
          ? { msAfterFirstByte: Math.max(0, failedAt - modelStream.fallbackProviderFirstByteAt) }
          : {}),
        failureCode: () =>
          agentRunFailurePayload(error, { isCodexTurn: billingState.isCodexTurn }).code,
        error,
      });
    }
    modelStream.fallbackProviderRequestStartedAt = null;
    modelStream.fallbackProviderRequestLifecycleStartedAt = null;
    modelStream.fallbackProviderFirstByteAt = null;
    await publishFallbackProviderEvents(modelStream, [
      {
        type: "agent.model.request",
        occurredAt: new Date(),
        payload: {
          phase: "failed",
          provider: requestProvider(modelStream),
          durationMs: Math.round(durationMs),
          turnId: modelStream.run.activeTurnId,
          attemptId: input.attemptId,
          dispatchId,
          executionGeneration: attempt.executionGeneration,
          ...eventing.initialModelWireDispatch.payload({
            provider: modelStream.streamProvider,
            dispatchId,
          }),
        },
      },
    ]);
  }
  if (
    !eventing.firstModelRequestPreparationRecorded &&
    eventing.firstModelRequestPreparationStartedAt !== null &&
    // Compaction needed before the first request is an expected step the
    // in-activity recovery below settles and then reopens; it is not a
    // preparation failure.
    !(findCompactionNeededError(error) && eventing.turnStartedPublished)
  ) {
    eventing.firstModelRequestPreparationRecorded = true;
    const durationMs = Math.max(
      0,
      performance.now() - eventing.firstModelRequestPreparationStartedAt,
    );
    recordTurnStartupPhase(observability, {
      phase: "model_request_preparation",
      provider: turnExecutionPolicy.providerId,
      backend: activeSandboxBackend ?? groupBoxBackend,
      outcome: "failed",
      durationSeconds: durationMs / 1_000,
      count: turnTools.length,
    });
    await eventing.publish!([
      {
        type: "turn.startup.phase.failed",
        payload: modelPreparationFailureEventPayload(error, durationMs),
      },
    ]);
  }
}
