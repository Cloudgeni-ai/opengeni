import { CODEX_PROVIDER_ID } from "@opengeni/codex";
import {
  type ModelProviderApi,
  type Settings,
  responseSatisfiesLatencyMode,
} from "@opengeni/config";
import type {
  LatencyMode,
  ModelCallProcessingResidencyV1,
  ModelContextContributionSummary,
  ModelContextUsageSummary,
  PromptCacheRequestFingerprint,
} from "@opengeni/contracts";
import { settleHostedWebSearchUsage } from "@opengeni/core";
import {
  type ModelCallTiming,
  type SessionEventMutation,
  setSessionLastInputTokensInTransaction,
} from "@opengeni/db";
import {
  isPreemptedModelResponse,
  modelResponseServiceTierFromSdkEvent,
  modelTerminalResponseFromSdkEvent,
  normalizeModelCallUsage,
  preemptedResponseStreamStarted,
} from "@opengeni/runtime";
import {
  type ResponseUsageStepPhase,
  recordModelStepPhase,
} from "../../../observability-metrics/streaming";
import {
  modelCallAccountContext,
  recordModelInputTokens,
} from "../../../observability-metrics/model-usage";
import { TurnAttemptFencedError } from "../../turn-attempt-fenced";
import type { TurnActivityServices as ActivityServices } from "../../types";
import { type TurnEventPublisher, promptCacheObservation } from "./events";
import { type ModelCallContextSummaryDraft, modelUsageSourceKey } from "./identity";
import { recordAuthoritativeModelCallFact, recordAuthoritativeModelUsageMetrics } from "./metrics";
import {
  type ModelResponseEventState,
  calibrateUnreportedUsage,
  estimateUnreportedModelCallUsage,
  preemptedResponseStreamedText,
} from "./response-estimates";
import {
  type ResponseItemsCommit,
  emitModelCallUsage,
  isCanonicalModelUsage,
  planRecordedModelUsage,
  receiptMeteredByCommittedEvent,
  recordCompletedModelCallBeforeOwnershipFences,
  recordModelUsageAndDebitCredits,
  recordedModelUsageSettlement,
  releaseReceiptMeteredByCommittedEvent,
  unchargedModelUsageBilling,
} from "./settlement";

export function createModelResponseEventState(
  claimedSourceKeys: Set<string> = new Set<string>(),
): ModelResponseEventState {
  return {
    responseCount: 0,
    contextSignal: null,
    claimedSourceKeys,
    unreportedUsage: { lastInputTokens: null, partsScale: null },
  };
}

export function modelResponseContextSignal(
  state: ModelResponseEventState,
  responseCountBeforeStream = 0,
): { revision: number; totalTokens: number } | null {
  const signal = state.contextSignal;
  // A compaction retry creates a new SDK request counter, but usage identities
  // remain activity-wide. Never bind a pre-stream report to a reused request
  // ordinal; translate only this stream's reports without mutating usage state.
  if (!signal || signal.revision <= responseCountBeforeStream) return null;
  return {
    revision: signal.revision - responseCountBeforeStream,
    totalTokens: signal.totalTokens,
  };
}

export function assertModelResponseLatencyMode(input: {
  event: Parameters<typeof modelResponseServiceTierFromSdkEvent>[0];
  requested: LatencyMode;
  model: string;
  /** When set to Codex ChatGPT auth, response `service_tier` is not an honor signal. */
  providerId?: string;
}): void {
  if (input.requested === "standard") {
    return;
  }
  // ChatGPT-auth Codex (subscription): Fast maps to request `service_tier=priority`
  // (see openai/codex ServiceTier::Fast.request_value). The backend may still return
  // `response.service_tier=default`; OpenAI maintainers document that this does not
  // mean Fast was ignored. Native CLI also does not fail closed on that field.
  if (input.providerId === CODEX_PROVIDER_ID) {
    return;
  }
  const serviceTierEvent = modelResponseServiceTierFromSdkEvent(input.event);
  if (
    !serviceTierEvent ||
    (serviceTierEvent.source === "normalized" && serviceTierEvent.serviceTier === null)
  ) {
    return;
  }
  if (!responseSatisfiesLatencyMode(input.requested, serviceTierEvent.serviceTier)) {
    throw new Error(
      `Provider did not honor ${input.requested} latency mode for ${input.model}: response service_tier=${serviceTierEvent.serviceTier ?? "missing"}`,
    );
  }
}

/**
 * Process one SDK terminal-response event through the production authority path.
 *
 * The pinned Responses SDK mirrors one provider terminal response as both a
 * normalized `response_done` and a raw `model/response.completed` event. Claim
 * the stable response/source key before lease renewal or any side effect, and
 * use that one positional ordinal for both response identity and same-run
 * context binding. A response without usage still clears attempt-owned token
 * state. When usage exists, the durable `agent.model.usage` source-key fence
 * remains the cross-restart authority: a replay may retry the idempotent billing
 * write, but it cannot advance metrics, context, or attempt-owned signals.
 */
export async function processModelResponseTerminalEvent(input: {
  event: Parameters<typeof modelTerminalResponseFromSdkEvent>[0];
  state: ModelResponseEventState;
  dispatchId: string | null;
  settings: Settings;
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  publish: TurnEventPublisher | null;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  turnAttemptId: string;
  provider: string;
  providerApi: ModelProviderApi;
  model: string;
  latencyMode?: LatencyMode;
  metricProvider: string;
  externallyBilled: boolean;
  chargesOpenGeniCredits?: boolean;
  countsTowardTokenCap?: boolean;
  /** Served by the person's own API key (the turn's funding): pays the platform fee. */
  byok?: boolean;
  creditPolicyRevision?: number | undefined;
  servingCredentialId: string | null;
  priorSessionCredentialId: string | null;
  /** The shared-core subscription connection that served the call (billing attribution). */
  subscriptionConnectionId?: string | null;
  emittedSourceKeys: Set<string>;
  renewLease: () => Promise<void>;
  leaseLost: () => boolean;
  leaseLostMessage: string;
  setLastInputTokens: (tokens: number | null) => Promise<void>;
  completionEvents?: () => Parameters<TurnEventPublisher>[0];
  onCompletionCommitted?: () => void;
  /**
   * Called once the response's usage (with its items) is durable, before its
   * deferred ledger writes run. Not called when the usage commit failed.
   */
  onUsageCommitted?: () => void;
  /** Prepare stable history, then commit it with canonical usage and token signals. */
  checkpoint?: (
    persist: (history: SessionEventMutation<"event">) => Promise<boolean>,
  ) => Promise<unknown>;
  contextContributions?: readonly ModelContextContributionSummary[] | null;
  /**
   * Content-free summary of the request this response completes, recorded
   * with its provider-reported input tokens; read once per claimed response.
   */
  contextSummary?: () => ModelCallContextSummaryDraft | null;
  /** Timing of the call this terminal response completes; read once per claimed response. */
  responseTiming?: () => ModelCallTiming | null;
  /** Wire fingerprint of the request this response completes; read once per claimed response. */
  promptCacheRequest?: () => Promise<PromptCacheRequestFingerprint | null> | null;
  /** Processing residency of the route that served the call (see `servedRouteProcessingResidency`). */
  processingResidency: ModelCallProcessingResidencyV1;
  /** Called synchronously once this event is claimed as a new response, before any await. */
  onClaimed?: () => void;
  /**
   * The claimed response's own items (messages, reasoning, tool-call records
   * and their pending-call receipts). Resolves once the consumer has read
   * them; they commit in the same transaction as the response's usage.
   */
  responseItems?: () => Promise<ResponseItemsCommit | null>;
}): Promise<
  | { status: "not_response" }
  | { status: "duplicate"; sourceKey: string }
  | {
      status: "processed";
      sourceKey: string;
      authoritative: boolean;
      usageReported: boolean;
    }
> {
  const terminal = modelTerminalResponseFromSdkEvent(input.event);
  if (!terminal) {
    return { status: "not_response" };
  }
  // Some providers mirror a terminal response before normalized usage arrives.
  // Claiming that empty raw mirror would discard the SDK's billable response.
  if (
    !terminal.usage &&
    input.event.type === "raw_model_stream_event" &&
    input.event.data.type !== "response_done"
  ) {
    return { status: "not_response" };
  }

  const responseOrdinal = input.state.responseCount + 1;
  const sourceKey = modelUsageSourceKey({
    responseId: terminal.responseId,
    dispatchId: input.dispatchId,
    positionalKey: `response-${responseOrdinal}`,
  });
  if (input.state.claimedSourceKeys.has(sourceKey)) {
    return { status: "duplicate", sourceKey };
  }
  input.state.claimedSourceKeys.add(sourceKey);
  input.state.responseCount = responseOrdinal;
  input.onClaimed?.();
  // The response's own items, once the consumer has read them; taken once.
  let responseItems: ResponseItemsCommit | null | undefined;
  let responseItemsCommitted = false;
  const takeResponseItems = async (): Promise<ResponseItemsCommit | null> => {
    if (responseItems === undefined) responseItems = (await input.responseItems?.()) ?? null;
    return responseItems;
  };
  const markResponseItemsCommitted = () => {
    if (responseItemsCommitted || !responseItems) return;
    responseItemsCommitted = true;
    responseItems.committed();
  };
  // Without a usage event to ride on, the items still commit as one append.
  const commitResponseItemsAlone = async () => {
    const items = await takeResponseItems();
    if (!items || responseItemsCommitted) return;
    if (items.events.length > 0) {
      if (!input.publish) throw new Error("Response items cannot be recorded without a publisher");
      await input.publish(items.events, true, items.mutate);
    }
    markResponseItemsCommitted();
  };
  const timing = input.responseTiming?.() ?? null;
  const promptCacheRequest = input.promptCacheRequest?.() ?? null;
  const contextSummaryDraft = input.contextSummary?.() ?? null;

  const responseUsage = terminal.usage;

  const normalizedUsage = normalizeModelCallUsage(responseUsage?.usage);
  const accountContext = modelCallAccountContext({
    servingCredentialId: input.servingCredentialId,
    priorSessionCredentialId: input.priorSessionCredentialId,
    isFirstCallOfTurn: responseOrdinal === 1,
  });
  // A terminal response without usage still authoritatively replaces the
  // attempt-owned context signal. There is simply no billing event to claim.
  let authoritative = responseUsage === null;
  const finalRequest = normalizedUsage.requestUsageEntries?.at(-1);
  const finalInputTokens = finalRequest?.inputTokens ?? normalizedUsage.telemetry.inputTokens;
  const lastInputTokens =
    finalInputTokens !== null && finalInputTokens > 0 ? finalInputTokens : null;
  // Paired with the count that becomes the chat's latest input tokens.
  const contextSummary: ModelContextUsageSummary | null =
    contextSummaryDraft && lastInputTokens !== null
      ? { ...contextSummaryDraft, inputTokens: lastInputTokens }
      : null;
  // A Steer's preemption ends the request with a response of its own that
  // usually reports no usage, though the provider bills what it processed
  // once it answered. Its call fact then records an estimate, marked as
  // estimated and interrupted, and charges nothing (as the usage event does).
  const eventData = (input.event as { data?: unknown }).data;
  const preempted = isPreemptedModelResponse(eventData);
  const unreportedUsage =
    preempted &&
    preemptedResponseStreamStarted(eventData) &&
    !((normalizedUsage.totalTokens ?? 0) > 0)
      ? estimateUnreportedModelCallUsage({
          calibration: input.state.unreportedUsage,
          contextParts: contextSummaryDraft?.parts,
          outputText: preemptedResponseStreamedText(eventData),
        })
      : null;
  if (!preempted) {
    calibrateUnreportedUsage(
      input.state.unreportedUsage,
      lastInputTokens,
      contextSummaryDraft?.parts,
    );
  }
  let signalsCommitted = false;
  // Response metering is serial; these split `response_usage` so the slow
  // part (lease, billing, cache observation or checkpoint) is visible.
  const timedUsagePhase = async <T>(
    phase: ResponseUsageStepPhase,
    run: () => Promise<T>,
  ): Promise<T> => {
    const startedAt = performance.now();
    try {
      return await run();
    } finally {
      recordModelStepPhase(input.observability, {
        provider: input.metricProvider,
        phase,
        durationSeconds: (performance.now() - startedAt) / 1_000,
      });
    }
  };
  await recordCompletedModelCallBeforeOwnershipFences({
    renewLease: () => timedUsagePhase("response_usage_lease", input.renewLease),
    leaseLost: input.leaseLost,
    leaseLostMessage: input.leaseLostMessage,
    recordUsage: async () => {
      if (!responseUsage) {
        await commitResponseItemsAlone();
        // No usage means no token debit here, but the provider still ran
        // these searches. Each response settles its own under its own source
        // key, so a stream that mixes responses with and without usage
        // charges every search once, whatever the aggregate fallback does.
        await settleHostedWebSearchUsageWithoutTokens(input, {
          sourceKey,
          requests: terminal.webSearchRequests ?? 0,
        });
        return;
      }
      const settlementInput: Parameters<typeof recordModelUsageAndDebitCredits>[2] = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        turnAttemptId: input.turnAttemptId,
        model: input.model,
        creditPolicyRevision: input.creditPolicyRevision,
        externallyBilled: input.externallyBilled,
        ...(input.byok !== undefined ? { byok: input.byok } : {}),
        ...(input.chargesOpenGeniCredits !== undefined
          ? { chargesOpenGeniCredits: input.chargesOpenGeniCredits }
          : {}),
        ...(input.countsTowardTokenCap !== undefined
          ? { countsTowardTokenCap: input.countsTowardTokenCap }
          : {}),
        usage: responseUsage.usage,
        normalizedUsage,
        gatewayBilling: responseUsage.gatewayBilling,
        webSearchRequests: responseUsage.webSearchRequests,
        sourceKey,
        ...(input.latencyMode ? { latencyMode: input.latencyMode } : {}),
        observability: input.observability,
        metricProvider: input.provider,
      };
      // Price first: it fails exactly where the ledger writes would, before
      // anything is durable. The ledger writes themselves run after the
      // response's usage is durable (below), alongside its tools, and charge
      // exactly the amounts recorded with it, as recovery would.
      const plan = planRecordedModelUsage(input.settings, settlementInput);
      const billing = plan?.record ?? null;
      if (plan) settlementInput.recordedCharges = plan.charges;
      const factBilling =
        billing && unreportedUsage
          ? unchargedModelUsageBilling(input, { sourceKey, usage: unreportedUsage })
          : billing;
      const recordFact = (factDb: ActivityServices["db"]) =>
        factBilling
          ? recordAuthoritativeModelCallFact({
              timing,
              db: factDb,
              observability: input.observability,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: input.turnId,
              turnAttemptId: input.turnAttemptId,
              sourceKey,
              provider: input.provider,
              providerApi: input.providerApi,
              model: input.model,
              billing: factBilling,
              subscriptionConnectionId: input.subscriptionConnectionId ?? null,
              ...(input.contextContributions !== undefined
                ? { contextContributions: input.contextContributions }
                : {}),
              contextSummary,
              promptCache: cacheObservation,
              processingResidency: input.processingResidency,
              ...(preempted ? { responseStatus: "interrupted" as const } : {}),
              ...(unreportedUsage ? { usageEstimated: true } : {}),
            })
          : Promise.resolve(undefined);
      const cacheObservation = await timedUsagePhase("response_usage_cache", () =>
        promptCacheObservation(
          responseUsage,
          promptCacheRequest,
          input.settings.deploymentRevision,
        ),
      );
      const commitUsage = async (history?: SessionEventMutation<"event">) => {
        const completionEvents = input.completionEvents?.() ?? [];
        // The response's own items (messages, reasoning, tool-call records)
        // commit in this same transaction, so usage and the calls recovery
        // resolves become durable together, before any of the tools runs.
        const items = await takeResponseItems();
        const alreadyEmitted = input.emittedSourceKeys.has(sourceKey);
        const emitUsage = (withItems: boolean) =>
          emitModelCallUsage({
            observability: input.observability,
            publish: input.publish,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: input.turnId,
            provider: input.provider,
            providerApi: input.providerApi,
            model: input.model,
            purpose: "main",
            sourceKey,
            usage: responseUsage,
            normalizedUsage,
            ...(billing ? { billingPath: billing.billingPath } : {}),
            ...(billing ? { billingSnapshot: billing } : {}),
            ...(billing?.upstreamProvider ? { upstreamProvider: billing.upstreamProvider } : {}),
            servingAccountHash: accountContext.servingAccountHash,
            accountChangedFromPrevCall: accountContext.accountChangedFromPrevCall,
            emittedSourceKeys: input.emittedSourceKeys,
            timing,
            processingResidency: input.processingResidency,
            additionalEvents: [...completionEvents, ...(withItems ? (items?.events ?? []) : [])],
            ...(withItems && items?.mutate ? { mutate: items.mutate } : {}),
            ...(plan
              ? { settlement: recordedModelUsageSettlement(settlementInput, plan.charges) }
              : {}),
            ...(input.checkpoint
              ? {
                  project: async (tx, fence, events) => {
                    signalsCommitted = false;
                    // A replayed provider response cannot replace context signals.
                    if (!fence.allowed || !isCanonicalModelUsage(events, sourceKey)) return;
                    if (input.leaseLost()) return;
                    await setSessionLastInputTokensInTransaction(tx, fence, lastInputTokens);
                    if (history) await history(tx, fence);
                    signalsCommitted = true;
                  },
                }
              : {}),
          });
        let fenced: TurnAttemptFencedError | null = null;
        try {
          authoritative = await emitUsage(true);
        } catch (error) {
          // A fenced attempt may not record tool calls: that write refuses it
          // and rolls the whole append back. The response's usage was still
          // incurred, so record it alone (as the fenced attempt's audit row),
          // keeping its deferred ledger writes recoverable; no tool of it
          // runs and the attempt ends.
          if (
            !(error instanceof TurnAttemptFencedError) ||
            !items ||
            input.emittedSourceKeys.has(sourceKey)
          ) {
            throw error;
          }
          fenced = error;
          authoritative = await emitUsage(false);
        }
        // The usage is durable once its source key is emitted, by this append or
        // an earlier one; the items rode along only on this append.
        usageDurable = input.emittedSourceKeys.has(sourceKey);
        if (fenced) throw fenced;
        if (items) {
          if (usageDurable && !alreadyEmitted) markResponseItemsCommitted();
          else await commitResponseItemsAlone();
        }
        if (completionEvents.length > 0) input.onCompletionCommitted?.();
        // Already-incurred usage commits even when the credential was lost.
        // Do not acknowledge a prepared history checkpoint in that case.
        if (input.checkpoint && input.leaseLost()) throw new Error(input.leaseLostMessage);
        return authoritative && signalsCommitted;
      };
      let usageDurable = false;
      let afterCommitFailure: { error: unknown } | null = null;
      try {
        await timedUsagePhase("response_usage_checkpoint", async () => {
          if (input.checkpoint && !input.leaseLost()) await input.checkpoint(commitUsage);
          else await commitUsage();
        });
      } catch (error) {
        // Before the usage commit nothing of this response is durable and no
        // tool of it has run: the attempt fails and the model is asked again.
        // The provider already charged for the response, so its ledger writes
        // still land (idempotent per source) before the failure propagates.
        if (!usageDurable) {
          await timedUsagePhase("response_usage_billing", () =>
            recordModelUsageAndDebitCredits(input.settings, input.db, settlementInput),
          );
          throw error;
        }
        afterCommitFailure = { error };
      }
      if (usageDurable && !afterCommitFailure) input.onUsageCommitted?.();
      // This append's usage event metered the task usage receipt in its own
      // transaction (its database trigger); the deferred settlement does not
      // write the same receipt again. Any other amount is still written.
      if (authoritative) {
        settlementInput.receiptMeteredByEvent = receiptMeteredByCommittedEvent(
          { sourceKey, ...(billing ? { billingSnapshot: billing } : {}) },
          normalizedUsage.telemetry,
        );
      }
      // The response's usage is durable. Its ledger writes (usage events,
      // credit debit, platform fee, hosted searches) are idempotent per source
      // and run here, alongside the tools; the next model request waits for
      // them. If this worker dies first, recovery settles the recorded usage
      // (settleRecordedModelUsage) exactly once.
      // The best-effort call fact (analytics only; it catches its own
      // failures) is written alongside them, off the commit the tools wait on.
      const [, usageSource] = await Promise.all([
        timedUsagePhase("response_usage_billing", () =>
          recordModelUsageAndDebitCredits(input.settings, input.db, settlementInput),
        ),
        authoritative ? recordFact(input.db) : undefined,
      ]);
      // The committed usage event metered the task usage receipt in its own
      // transaction, so a receipt the deferred settlement could not write
      // (and handed to custody) is already recorded; release it.
      if (authoritative) {
        releaseReceiptMeteredByCommittedEvent(
          {
            sessionId: input.sessionId,
            turnId: input.turnId,
            sourceKey,
            ...(billing ? { billingSnapshot: billing } : {}),
          },
          normalizedUsage.telemetry,
        );
      }
      if (afterCommitFailure) throw afterCommitFailure.error;
      if (authoritative && billing) {
        recordAuthoritativeModelUsageMetrics({
          observability: input.observability,
          settings: input.settings,
          provider: input.provider,
          model: input.model,
          externallyBilled: input.externallyBilled,
          billing,
          usageSource,
          webSearchRequests: responseUsage?.webSearchRequests,
        });
      }
      const observedInput = normalizedUsage.telemetry.inputTokens;
      if (authoritative && observedInput !== null && observedInput > 0) {
        recordModelInputTokens(input.observability, input.metricProvider, observedInput);
      }
    },
    recordAttemptSignals: async () => {
      if (!authoritative) return;
      // Context is what the last request sent, not the sum of a response that
      // took several requests (each re-sends the whole prefix).
      const observedTotal = finalRequest?.totalTokens ?? normalizedUsage.totalTokens;
      input.state.contextSignal =
        observedTotal !== null && observedTotal > 0
          ? { revision: responseOrdinal, totalTokens: observedTotal }
          : null;
      if (!signalsCommitted) await input.setLastInputTokens(lastInputTokens);
    },
  });
  return {
    status: "processed",
    sourceKey,
    authoritative,
    usageReported: responseUsage !== null,
  };
}

/**
 * Hosted searches of a model response that reported no usage. The same gates
 * as the token path: only a credit-billed turn on a billed deployment pays
 * (settleHostedWebSearchUsage checks billing, the operator switch and legacy
 * accounts). There is no Gateway-reported cost without usage, so nothing
 * already includes these searches.
 */
async function settleHostedWebSearchUsageWithoutTokens(
  input: {
    settings: Settings;
    db: ActivityServices["db"];
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    turnAttemptId: string;
    model: string;
    externallyBilled: boolean;
    chargesOpenGeniCredits?: boolean | undefined;
  },
  response: { sourceKey: string; requests: number },
): Promise<void> {
  const chargesOpenGeniCredits = input.chargesOpenGeniCredits ?? !input.externallyBilled;
  if (response.requests <= 0 || !chargesOpenGeniCredits) return;
  await settleHostedWebSearchUsage(input.db, input.settings, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    turnAttemptId: input.turnAttemptId,
    sourceId: `${input.turnId}:${response.sourceKey}`,
    model: input.model,
    requests: response.requests,
  });
}
