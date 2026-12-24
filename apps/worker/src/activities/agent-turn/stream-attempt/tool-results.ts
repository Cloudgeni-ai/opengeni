import type { RunStreamEvent } from "@openai/agents-core";
import { retainedImageWorkspaceQuotaBytes } from "@opengeni/config";
import type { RetainedArtifactMetadata } from "@opengeni/contracts";
import {
  recordPendingSessionToolCallResultInTransaction,
  registerPendingSessionToolCallInTransaction,
  sendPendingSessionToolCallResultLocks,
  type SessionEventMutation,
} from "@opengeni/db";
import { normalizeSdkEvent, withoutAppendedCommandCompletions } from "@opengeni/runtime";
import {
  retainSessionScreenshot,
  unavailableRetainedSessionImage,
} from "../../retained-screenshots/history";
import {
  inlineImagesFromToolResultItem,
  retainedToolImagesEventOutput,
  sdkEventContainsInlineImage,
  typedScreenshotFromSdkEvent,
} from "../../retained-screenshots/inline-images";
import { compactRetainedScreenshotHistory } from "../../retained-screenshots/run-state";
import { TurnAttemptFencedError } from "../../turn-attempt-fenced";
import {
  type completedToolCallFromSdkEvent,
  type pendingToolCallFromSdkEvent,
  retainableBrowserScreenshotToolCall,
  toolCallProducesRetainableSessionImage,
} from "../history";
import { withRetainedResultRedaction } from "../secret-output-redaction";
import type { StreamEventRecord } from "./events";

/** Registers a tool call the model asked for, so a lost attempt can still settle it. */
export function startToolCall(
  record: StreamEventRecord,
  pendingToolCall: NonNullable<ReturnType<typeof pendingToolCallFromSdkEvent>>,
): void {
  const { input, attempt, eventing, media } = record.modelStream.run.deps;
  record.toolCheckpoint = async (tx, fence, later) => {
    if (!fence.allowed) {
      throw new TurnAttemptFencedError("turn attempt ended while recording an in-flight tool call");
    }
    const registered = await registerPendingSessionToolCallInTransaction(
      tx,
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: record.modelStream.run.activeTurnId,
        executionGeneration: attempt.executionGeneration,
        attemptId: input.attemptId,
        modelToolOutputTruncationTokens: eventing.modelRunSettings.modelToolOutputTruncationTokens,
        callId: pendingToolCall.callId,
        callType: pendingToolCall.callType,
        callItem: pendingToolCall.callItem as Record<string, unknown>,
      },
      fence,
      later,
    );
    if (!registered.accepted) {
      throw new TurnAttemptFencedError("turn attempt ended while recording an in-flight tool call");
    }
    return true;
  };
  record.modelStream.currentToolBatchCallIds.add(pendingToolCall.callId);
  if (toolCallProducesRetainableSessionImage(pendingToolCall.callName)) {
    media.retainedSessionImageCallIds.add(pendingToolCall.callId);
    if (retainableBrowserScreenshotToolCall(pendingToolCall.callName)) {
      media.retainedSessionImageKindsByCallId.set(pendingToolCall.callId, "browser_screenshot");
    }
  }
}

/** Keeps a finished tool call's result and images durable, and notes the call batch it completes. */
export async function recordToolResult(
  record: StreamEventRecord,
  durableSdkEvent: unknown,
  completedToolCall: NonNullable<ReturnType<typeof completedToolCallFromSdkEvent>>,
): Promise<void> {
  const {
    input,
    settings,
    db,
    objectStorage,
    attempt,
    eventing,
    media,
    videoGenerationAcceptancesByCallId,
  } = record.modelStream.run.deps;
  record.modelStream.run.toolsExecuted = true;
  const priorReceipts = media.retainedScreenshotReceiptsByCallId.get(completedToolCall.callId);
  record.retainedScreenshotMetadata =
    priorReceipts && !Array.isArray(priorReceipts)
      ? (priorReceipts as RetainedArtifactMetadata)
      : null;
  let toolImageReceipts = Array.isArray(priorReceipts)
    ? (priorReceipts as ReadonlyArray<RetainedArtifactMetadata | null>)
    : null;
  const typedScreenshot = record.retainedScreenshotMetadata
    ? null
    : typedScreenshotFromSdkEvent(durableSdkEvent);
  if (
    !record.retainedScreenshotMetadata &&
    media.retainedSessionImageCallIds.has(completedToolCall.callId) &&
    sdkEventContainsInlineImage(durableSdkEvent) &&
    !typedScreenshot
  ) {
    record.retainedScreenshotMetadata = unavailableRetainedSessionImage({
      sessionId: input.sessionId,
      turnId: record.modelStream.run.activeTurnId,
      attemptId: input.attemptId,
      toolCallId: completedToolCall.callId,
      toolOutputId: completedToolCall.callId,
      reason: "unsupported",
      kind: media.retainedSessionImageKindsByCallId.get(completedToolCall.callId),
    });
    media.retainedScreenshotReceiptsByCallId.set(
      completedToolCall.callId,
      record.retainedScreenshotMetadata,
    );
  }
  if (
    !record.retainedScreenshotMetadata &&
    typedScreenshot &&
    typedScreenshot.callId === completedToolCall.callId &&
    media.retainedSessionImageCallIds.has(completedToolCall.callId)
  ) {
    // Install a compact deterministic fallback before database or
    // object-storage I/O. Unexpected retention failure can then
    // reconcile/serialize without leaking inline bytes.
    record.retainedScreenshotMetadata = unavailableRetainedSessionImage({
      sessionId: input.sessionId,
      turnId: record.modelStream.run.activeTurnId,
      attemptId: input.attemptId,
      toolCallId: typedScreenshot.callId,
      toolOutputId: typedScreenshot.toolOutputId,
      reason: "pending",
      kind: media.retainedSessionImageKindsByCallId.get(completedToolCall.callId),
    });
    media.retainedScreenshotReceiptsByCallId.set(
      completedToolCall.callId,
      record.retainedScreenshotMetadata,
    );
    record.retainedScreenshotMetadata = await retainSessionScreenshot({
      db,
      objectStorage,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: record.modelStream.run.activeTurnId,
      attemptId: input.attemptId,
      output: typedScreenshot,
      kind: media.retainedSessionImageKindsByCallId.get(completedToolCall.callId),
      workspaceQuotaBytes: retainedImageWorkspaceQuotaBytes(settings, input.workspaceId),
    });
    media.retainedScreenshotReceiptsByCallId.set(
      completedToolCall.callId,
      record.retainedScreenshotMetadata,
    );
  }
  if (
    !record.retainedScreenshotMetadata &&
    !toolImageReceipts &&
    !media.retainedSessionImageCallIds.has(completedToolCall.callId)
  ) {
    // Any other tool's images (for example an integration's capture)
    // are stored once like screenshots, so history keeps a reference
    // and the timeline can show them. An image that cannot be retained
    // stays inline, exactly as before.
    const images = inlineImagesFromToolResultItem(completedToolCall.resultItem);
    if (images.some((image) => image !== null)) {
      const receipts: Array<RetainedArtifactMetadata | null> = [];
      for (const image of images) {
        // Retention is an optimization here: any failure, expected or
        // not, keeps that image inline as before.
        const receipt = image
          ? await retainSessionScreenshot({
              db,
              objectStorage,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: record.modelStream.run.activeTurnId,
              attemptId: input.attemptId,
              output: image,
              workspaceQuotaBytes: retainedImageWorkspaceQuotaBytes(settings, input.workspaceId),
            }).catch(() => null)
          : null;
        receipts.push(receipt?.available ? receipt : null);
      }
      if (receipts.some((receipt) => receipt !== null)) {
        toolImageReceipts = receipts;
        media.retainedScreenshotReceiptsByCallId.set(completedToolCall.callId, receipts);
      }
    }
  }
  const retainedToolImages = toolImageReceipts;
  record.normalizedSdkEvents = normalizeSdkEvent(
    durableSdkEvent as RunStreamEvent,
    withRetainedResultRedaction(
      eventing.secretOutputRedaction,
      record.retainedScreenshotMetadata
        ? {
            messagePhases: record.modelStream.messagePhases,
            toolOutputOverride: record.retainedScreenshotMetadata,
            retainedOutputEvidence: record.retainedScreenshotMetadata.available
              ? record.retainedScreenshotMetadata
              : {
                  available: false,
                  reason: record.retainedScreenshotMetadata.reason,
                },
          }
        : retainedToolImages
          ? {
              messagePhases: record.modelStream.messagePhases,
              toolOutputTransform: (output) =>
                retainedToolImagesEventOutput(output, retainedToolImages),
            }
          : eventing.commandCompletionNotices && eventing.commandCompletionNotices.size > 0
            ? {
                // The model reads finished commands after this tool's
                // result; the timeline shows the tool's own output.
                messagePhases: record.modelStream.messagePhases,
                toolOutputTransform: (output) =>
                  withoutAppendedCommandCompletions(
                    output,
                    eventing.commandCompletionNotices ?? new Set(),
                  ),
              }
            : { messagePhases: record.modelStream.messagePhases },
    ),
  );
  const normalizedToolOutput = record.normalizedSdkEvents.find(
    (event) =>
      event.type === "agent.toolCall.output" &&
      (event.payload as { id?: unknown }).id === completedToolCall.callId,
  )?.payload as { output?: unknown } | undefined;
  if (!normalizedToolOutput || !Object.hasOwn(normalizedToolOutput, "output")) {
    throw new Error(
      `Completed SDK tool call ${completedToolCall.callId} produced no durable output projection`,
    );
  }
  const durableResultItem =
    record.retainedScreenshotMetadata || retainedToolImages
      ? (compactRetainedScreenshotHistory(
          [completedToolCall.resultItem],
          media.retainedScreenshotReceiptsByCallId,
        )[0] ?? completedToolCall.resultItem)
      : completedToolCall.resultItem;
  // Keep every parallel result in the attempt ledger until the full
  // call batch has settled. The SDK's computed history is
  // non-monotonic while parallel calls complete (a later call may
  // appear before an earlier persisted pair), so reconciling a
  // partial batch through a scalar watermark can create an orphan.
  const result = (): Parameters<typeof recordPendingSessionToolCallResultInTransaction>[1] => ({
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: record.modelStream.run.activeTurnId,
    executionGeneration: attempt.executionGeneration,
    attemptId: input.attemptId,
    callId: completedToolCall.callId,
    modelToolOutputTruncationTokens: eventing.modelRunSettings.modelToolOutputTruncationTokens,
    resultItem: durableResultItem as Record<string, unknown>,
    eventOutput: normalizedToolOutput.output,
    ...(videoGenerationAcceptancesByCallId.has(completedToolCall.callId)
      ? {
          videoGenerationAcceptance: videoGenerationAcceptancesByCallId.get(
            completedToolCall.callId,
          )!,
        }
      : {}),
  });
  let locks: ReturnType<typeof sendPendingSessionToolCallResultLocks> | undefined;
  const checkpoint: SessionEventMutation<"event"> = async (tx, fence, later) => {
    if (!fence.allowed) {
      throw new TurnAttemptFencedError("turn attempt ended while recording a tool-call result");
    }
    const sentLocks = locks;
    locks = undefined;
    const recorded = await recordPendingSessionToolCallResultInTransaction(
      tx,
      result(),
      fence,
      sentLocks,
      later,
    );
    if (!recorded.accepted) {
      throw new TurnAttemptFencedError("turn attempt ended while recording a tool-call result");
    }
    record.newlyDurableToolCallId = recorded.recorded ? completedToolCall.callId : null;
    return true;
  };
  checkpoint.sendFirst = (opening) => {
    locks = sendPendingSessionToolCallResultLocks(opening, result());
  };
  record.toolCheckpoint = checkpoint;
  const belongsToCurrentBatch = record.modelStream.currentToolBatchCallIds.has(
    completedToolCall.callId,
  );
  if (belongsToCurrentBatch) {
    record.modelStream.currentToolBatchCompletedCallIds.add(completedToolCall.callId);
  }
  const currentBatchIsStable =
    belongsToCurrentBatch &&
    record.modelStream.currentToolBatchCallIds.size > 0 &&
    record.modelStream.currentToolBatchCompletedCallIds.size ===
      record.modelStream.currentToolBatchCallIds.size;
  const standaloneStableResult =
    !belongsToCurrentBatch && record.modelStream.currentToolBatchCallIds.size === 0;
  if (currentBatchIsStable || standaloneStableResult) {
    // The final output commits the stable SDK history and retires the
    // complete batch in its existing result/event transaction. Partial
    // parallel batches retain their individual recovery receipts.
    record.stableToolCallIdsToClear = currentBatchIsStable
      ? [...record.modelStream.currentToolBatchCallIds]
      : [completedToolCall.callId];
    record.completedCurrentToolBatch = currentBatchIsStable;
  }
}
