import type { RunStreamEvent } from "@openai/agents-core";
import type { SessionEventType } from "@opengeni/contracts";
import type { SessionEventMutation } from "@opengeni/db";
import { normalizeModelCallUsage } from "@opengeni/runtime";
import {
  modelCallAccountContext,
  recordModelInputTokens,
} from "../../../observability-metrics/model-usage";
import { recordModelStepPhase } from "../../../observability-metrics/streaming";
import { turnLifecycleMetricsFor } from "../../../observability-metrics/turn-lifecycle";
import { safeErrorDiagnostic } from "../errors/diagnostics";
import { createResponseItemBundle, settlesAlongsideResponseItems } from "../model-call-admission";
import { aggregateCreditPolicyRevision, modelUsageSourceKey } from "../model-usage/identity";
import {
  recordAuthoritativeModelCallFact,
  recordAuthoritativeModelUsageMetrics,
} from "../model-usage/metrics";
import {
  assertModelResponseLatencyMode,
  processModelResponseTerminalEvent,
} from "../model-usage/response-terminal";
import {
  type ResponseItemsCommit,
  emitModelCallUsage,
  recordCompletedModelCallBeforeOwnershipFences,
  recordModelUsageAndDebitCredits,
} from "../model-usage/settlement";
import { recordProviderRecoveryOutcome } from "../provider-recovery-metrics";
import { subscriptionCoreTurnOf } from "../turn-context";
import {
  fallbackProviderCompletionEvents,
  publishFallbackProviderEvents,
} from "./fallback-provider";
import {
  type CollectedResponseItems,
  type ResponseSettlement,
  type StreamAttempt,
  closeResponseItems,
} from "./model-stream";
import { servingProcessingResidency, servingProductModelId, servingProvider } from "./turn-stream";

/** Records a finished model response's usage and history, then lets its tools and the next request go ahead. */
export async function settleModelResponse(
  modelStream: StreamAttempt,
  sdkEvent: RunStreamEvent,
): Promise<void> {
  const {
    input,
    settings,
    db,
    observability,
    attempt,
    billingState,
    eventing,
    providerTurn,
    leases,
    historySink,
    media,
    setLastInputTokensFenced,
    modelCheckpointMemoryCollector,
    emittedModelUsageSourceKeys,
    modelUsageDispatchId,
    turnExecutionPolicy,
  } = modelStream.run.deps;

  let responseLatencyFailure: unknown;
  try {
    assertModelResponseLatencyMode({
      event: sdkEvent,
      requested: turnExecutionPolicy.latencyMode,
      model: turnExecutionPolicy.productModelId,
      ...(servingProvider(modelStream.run)?.id
        ? { providerId: servingProvider(modelStream.run)!.id }
        : {}),
    });
  } catch (error) {
    responseLatencyFailure = error;
  }
  const responseSettlementStartedAt = performance.now();
  // A terminal response settling alongside its items collects them for
  // its usage commit (see openResponseItems).
  const collectsResponseItems =
    settlesAlongsideResponseItems(sdkEvent) && responseLatencyFailure === undefined;
  let claimedResponseItems = null as CollectedResponseItems | null;
  let markUsageCommitted = () => {};
  const usageCommitted = new Promise<void>((resolve) => {
    markUsageCommitted = resolve;
  });
  const responseProcessing = processModelResponseTerminalEvent({
    creditPolicyRevision: modelStream.run.creditPolicyRevision,
    event: sdkEvent,
    state: modelStream.run.modelResponseState,
    dispatchId: modelUsageDispatchId,
    settings,
    db,
    observability,
    publish: eventing.publish,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: modelStream.run.activeTurnId,
    turnAttemptId: input.attemptId,
    provider: servingProvider(modelStream.run)?.id ?? settings.openaiProvider,
    providerApi: servingProvider(modelStream.run)?.api ?? "responses",
    model: servingProductModelId(modelStream.run),
    latencyMode: turnExecutionPolicy.latencyMode,
    metricProvider: modelStream.streamProvider,
    externallyBilled: billingState.isExternallyBilledTurn,
    chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
    countsTowardTokenCap: billingState.countsTowardTokenCap,
    ...(billingState.isByokTurn !== undefined ? { byok: billingState.isByokTurn } : {}),
    servingCredentialId: providerTurn.effectiveCodexCredentialId,
    priorSessionCredentialId: providerTurn.priorSessionCodexCredentialId,
    subscriptionConnectionId: subscriptionCoreTurnOf(providerTurn)?.connectionId ?? null,
    emittedSourceKeys: emittedModelUsageSourceKeys,
    renewLease: () => leases.renewServing("model_usage"),
    leaseLost: leases.servingLost,
    leaseLostMessage: "Provider credential lease expired during the active turn",
    setLastInputTokens: setLastInputTokensFenced,
    completionEvents: () => fallbackProviderCompletionEvents(modelStream, sdkEvent),
    onCompletionCommitted: () => {
      modelStream.fallbackProviderRequestLifecycleStartedAt = null;
      attempt.providerRecoveryCount = 0;
    },
    onUsageCommitted: () => markUsageCommitted(),
    ...(responseLatencyFailure === undefined
      ? {
          checkpoint: async (persist) => {
            // The response's items commit with its usage (below), so
            // its history items commit there too: a reply is never
            // shown without being in conversation history. The SDK
            // adds them to its history only after this commit.
            const items = claimedResponseItems;
            if (items) await items.closed;
            return await historySink.reconcileConversationTruth({
              requireDurable: true,
              persist,
              responseItems: items?.streamedItems() ?? null,
            });
          },
        }
      : {}),
    contextContributions: eventing.companyBrainContextContributions,
    responseTiming: () => modelStream.streamTiming.completeResponse(),
    contextSummary: () => {
      const summary = modelStream.latestContextSummary;
      modelStream.latestContextSummary = null;
      return summary;
    },
    promptCacheRequest: () => {
      const request = modelStream.latestPromptCacheRequest;
      modelStream.latestPromptCacheRequest = null;
      return request;
    },
    processingResidency: servingProcessingResidency(modelStream.run),
    // A new response starts a new tool-call batch. Reset at the claim,
    // before any of this response's items are read.
    onClaimed: () => {
      modelStream.currentToolBatchCallIds = new Set<string>();
      modelStream.currentToolBatchCompletedCallIds = new Set<string>();
      // Items streamed before this claim belong to this response.
      const streamedBeforeClaim = modelStream.streamedResponseItems;
      modelStream.streamedResponseItems = null;
      if (!collectsResponseItems) return;
      closeResponseItems(modelStream);
      claimedResponseItems = createResponseItemBundle<
        { type: SessionEventType; payload: unknown },
        SessionEventMutation<"event">
      >();
      modelStream.openResponseItems = claimedResponseItems;
      if (streamedBeforeClaim) claimedResponseItems.streamed(streamedBeforeClaim);
      // Start writing the response's streamed text now; its items
      // follow it in the log.
      void eventing.batcher?.flush().catch(() => undefined);
    },
    ...(collectsResponseItems
      ? {
          responseItems: async () => {
            const items = claimedResponseItems;
            if (!items) return null;
            await items.closed;
            await eventing.batcher?.flush();
            const mutations = [...items.mutations];
            return {
              events: [...items.events],
              ...(mutations.length > 0
                ? {
                    mutate: async (tx, fence) => {
                      for (const mutate of mutations) {
                        if (!(await mutate(tx, fence))) return false;
                      }
                      return true;
                    },
                  }
                : {}),
              // Its receipts and created events are committed: the
              // calls may run.
              committed: () => {
                for (const callId of items.callIds)
                  modelStream.modelCallAdmission.toolCallDurable(callId);
              },
            } satisfies ResponseItemsCommit;
          },
        }
      : {}),
  });
  const settledEvent = sdkEvent;
  const settledStream = eventing.stream!;
  // Release once the response's usage, ledger and completion audit are
  // settled. The producer checks fresh admission before its next
  // request; a final response keeps the revision it ran under. The
  // response's history checkpoint finishes after the release: the next
  // request's dispatch checkpoint makes the history durable first.
  let admissionReleased = false;
  const releaseAdmission = () => {
    if (admissionReleased) return;
    admissionReleased = true;
    modelStream.modelCallAdmission.settle(settledEvent);
  };
  const settleResponse = async () => {
    const responseResult = await responseProcessing;
    if (responseResult.status === "processed") {
      await completeResponseSettlement(responseResult);
    }
    releaseAdmission();
  };
  const completeResponseSettlement = async (responseResult: { usageReported: boolean }) => {
    const responseUsageSettledAt = performance.now();
    recordModelStepPhase(observability, {
      provider: modelStream.streamProvider,
      phase: "response_usage",
      durationSeconds: (responseUsageSettledAt - responseSettlementStartedAt) / 1_000,
    });
    if (
      !modelStream.providerPublishesNativeRequestEvents &&
      modelStream.fallbackProviderRequestLifecycleStartedAt !== null
    ) {
      // Usage-bearing responses already committed completion with their
      // response checkpoint. Providers omitting usage retain an audit.
      if (!responseResult.usageReported)
        await publishFallbackProviderEvents(
          modelStream,
          fallbackProviderCompletionEvents(modelStream, settledEvent),
        );
      modelStream.fallbackProviderRequestLifecycleStartedAt = null;
      attempt.providerRecoveryCount = 0;
    }
    if (attempt.providerRecoveryObservation) {
      recordProviderRecoveryOutcome(observability, {
        route: attempt.modelMetricRoute,
        cause: attempt.providerRecoveryObservation.cause,
        outcome: "recovered",
        elapsedMs: Date.now() - attempt.providerRecoveryObservation.startedAt,
      });
      attempt.providerRecoveryObservation = undefined;
    }
    const rawStreamHistory = (settledStream.state as { history?: unknown[] }).history;
    if (Array.isArray(rawStreamHistory)) {
      // The completed image item is normally retained from its own
      // run-item event above. Scan once at the terminal response as
      // a compatibility backstop. Every history checkpoint (including
      // one a tool result may reach before this scan) retains images
      // itself before persisting, so provider bytes are never stored.
      // Never rescan history for every token delta.
      await media.retainNativeGeneratedImagesFromHistory(
        rawStreamHistory as Array<Record<string, unknown>>,
      );
    }
    modelStream.streamSawPerResponseUsage ||= responseResult.usageReported;
    releaseAdmission();
    // The next model request may already be in flight: this checkpoint
    // must never fail the settlement, which would abort that request
    // before its usage is recorded. It is best-effort; the next
    // request's dispatch checkpoint and every turn-ending checkpoint
    // require durable history and retry it.
    await historySink.reconcileConversationTruth().catch((error: unknown) => {
      console.error(
        "response history checkpoint failed; the next durable checkpoint retries it",
        safeErrorDiagnostic(error),
      );
    });
    const responseSettledAt = performance.now();
    recordModelStepPhase(observability, {
      provider: modelStream.streamProvider,
      phase: "response_history",
      durationSeconds: (responseSettledAt - responseUsageSettledAt) / 1_000,
    });
    recordModelStepPhase(observability, {
      provider: modelStream.streamProvider,
      phase: "response_settlement",
      durationSeconds: (responseSettledAt - responseSettlementStartedAt) / 1_000,
    });
    turnLifecycleMetricsFor(observability).progress({ attemptId: input.attemptId });
    modelCheckpointMemoryCollector.schedule(observability);
  };
  if (responseLatencyFailure !== undefined) {
    await responseProcessing;
    throw responseLatencyFailure;
  }
  if (settlesAlongsideResponseItems(sdkEvent)) {
    // The claim and its response-local resets ran synchronously above;
    // the rest settles alongside this response's items.
    const settled = settleResponse();
    const inFlight: ResponseSettlement = {
      settled,
      committed: Promise.race([usageCommitted, settled]),
      failed: settled.then(
        () => {
          if (modelStream.responseSettlement === inFlight) modelStream.responseSettlement = null;
          return new Promise<never>(() => undefined);
        },
        (error: unknown) => {
          // Stop the producer at once: no further tool or model call.
          modelStream.modelCallAdmission.fail(error);
          throw error;
        },
      ),
    };
    void inFlight.failed.catch(() => undefined);
    void inFlight.committed.catch(() => undefined);
    modelStream.responseSettlement = inFlight;
  } else {
    await settleResponse();
  }
}

/** Records the whole stream's usage when no single response reported its own. */
export async function recordAggregateUsage(modelStream: StreamAttempt): Promise<void> {
  const {
    input,
    settings,
    db,
    observability,
    billingState,
    eventing,
    providerTurn,
    leases,
    setLastInputTokensFenced,
    claimedModelUsageSourceKeys,
    emittedModelUsageSourceKeys,
    modelUsageDispatchId,
    turnExecutionPolicy,
  } = modelStream.run.deps;
  if (!modelStream.streamSawPerResponseUsage) {
    const aggregateUsage = eventing.stream!.state.usage;
    const normalizedAggregateUsage = normalizeModelCallUsage(aggregateUsage);
    const aggregatePolicyRevision = aggregateCreditPolicyRevision({
      responseRevisions: modelStream.responseCreditPolicyRevisions,
      lastAdmittedRevision: modelStream.run.creditPolicyRevision,
      chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
      totalTokens: normalizedAggregateUsage.totalTokens,
    });
    const aggregateInput = normalizedAggregateUsage.telemetry.inputTokens;
    const aggregateSourceKey = modelUsageSourceKey({
      responseId: null,
      dispatchId: modelUsageDispatchId,
      positionalKey: "aggregate",
    });
    if (!claimedModelUsageSourceKeys.has(aggregateSourceKey)) {
      claimedModelUsageSourceKeys.add(aggregateSourceKey);
      // The aggregate frame is only a billing fallback when no terminal
      // response exposed usage. It is not final-request context authority.
      const aggregateAccountCtx = modelCallAccountContext({
        servingCredentialId: providerTurn.effectiveCodexCredentialId,
        priorSessionCredentialId: providerTurn.priorSessionCodexCredentialId,
        isFirstCallOfTurn: true,
      });
      let aggregateAuthoritative = false;
      // The run's latest route (see servingRoute): the aggregate only stands
      // in when no response reported its own usage.
      const aggregateProvider = servingProvider(modelStream.run)?.id ?? settings.openaiProvider;
      const aggregateProviderApi = servingProvider(modelStream.run)?.api ?? "responses";
      const aggregateModel = servingProductModelId(modelStream.run);
      const aggregateProcessingResidency = servingProcessingResidency(modelStream.run);
      await recordCompletedModelCallBeforeOwnershipFences({
        renewLease: () => leases.renewServing("model_usage"),
        leaseLost: leases.servingLost,
        leaseLostMessage: "Provider credential lease expired during the active turn",
        recordUsage: async () => {
          const billing = await recordModelUsageAndDebitCredits(settings, db, {
            creditPolicyRevision: aggregatePolicyRevision,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: modelStream.run.activeTurnId,
            turnAttemptId: input.attemptId,
            model: aggregateModel,
            externallyBilled: billingState.isExternallyBilledTurn,
            chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
            countsTowardTokenCap: billingState.countsTowardTokenCap,
            ...(billingState.isByokTurn !== undefined ? { byok: billingState.isByokTurn } : {}),
            usage: aggregateUsage,
            normalizedUsage: normalizedAggregateUsage,
            sourceKey: aggregateSourceKey,
            latencyMode: turnExecutionPolicy.latencyMode,
            observability,
            metricProvider: aggregateProvider,
          });
          aggregateAuthoritative = await emitModelCallUsage({
            observability,
            publish: eventing.publish,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: modelStream.run.activeTurnId,
            provider: aggregateProvider,
            providerApi: aggregateProviderApi,
            model: aggregateModel,
            purpose: "main",
            sourceKey: aggregateSourceKey,
            usage: { usage: aggregateUsage },
            normalizedUsage: normalizedAggregateUsage,
            ...(billing ? { billingPath: billing.billingPath, billingSnapshot: billing } : {}),
            ...(billing?.upstreamProvider ? { upstreamProvider: billing.upstreamProvider } : {}),
            servingAccountHash: aggregateAccountCtx.servingAccountHash,
            accountChangedFromPrevCall: aggregateAccountCtx.accountChangedFromPrevCall,
            emittedSourceKeys: emittedModelUsageSourceKeys,
            processingResidency: aggregateProcessingResidency,
          });
          if (aggregateAuthoritative && billing) {
            const usageSource = await recordAuthoritativeModelCallFact({
              db,
              observability,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: modelStream.run.activeTurnId,
              turnAttemptId: input.attemptId,
              sourceKey: aggregateSourceKey,
              provider: aggregateProvider,
              providerApi: aggregateProviderApi,
              model: aggregateModel,
              billing,
              subscriptionConnectionId: subscriptionCoreTurnOf(providerTurn)?.connectionId ?? null,
              contextContributions: eventing.companyBrainContextContributions,
              processingResidency: aggregateProcessingResidency,
            });
            recordAuthoritativeModelUsageMetrics({
              observability,
              settings,
              provider: aggregateProvider,
              model: aggregateModel,
              externallyBilled: billingState.isExternallyBilledTurn,
              billing,
              usageSource,
            });
          }
          if (aggregateAuthoritative && aggregateInput !== null && aggregateInput > 0) {
            recordModelInputTokens(observability, modelStream.streamProvider, aggregateInput);
          }
        },
        recordAttemptSignals: async () => {
          if (!aggregateAuthoritative) return;
          // Stream aggregates can cover multiple requests and therefore
          // cannot identify the final request that compaction must bind.
          // They remain billing/telemetry fallback data only.
          modelStream.run.modelResponseState.contextSignal = null;
          await setLastInputTokensFenced(null);
        },
      });
    }
  }
}
