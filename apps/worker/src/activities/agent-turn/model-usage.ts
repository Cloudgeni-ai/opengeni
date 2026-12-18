import { randomUUID } from "node:crypto";
import {
  classifyInsightsUsageSource,
  type InsightsUsageSource,
} from "@opengeni/contracts/insights-usage";
import { canonicalizeConfiguredModelId } from "@opengeni/config";
import {
  modelCallProcessingResidency,
  parseModelCallProcessingResidency,
  parsePromptCacheObservation,
  type ModelCallProcessingResidencyV1,
  type ModelResidencyV1,
  type PromptCacheObservation,
  type PromptCacheRequestFingerprint,
} from "@opengeni/contracts";
import {
  isStoredVerbatimAsLosslessJsonString,
  listOwedModelUsageSettlements,
  recordModelCallFact,
  setSessionLastInputTokensInTransaction,
  type AppendEventInput,
  type CanonicalTurnStartupMilestoneReceipt,
  type ModelCallTiming,
  type ModelCallResponseStatus,
  type SessionEventMutation,
  type SessionEventProjection,
} from "@opengeni/db";
import {
  estimateSerializedValueTokens,
  isPreemptedModelResponse,
  modelResponseUsageFromResponse,
  modelResponseServiceTierFromSdkEvent,
  preemptedResponseCutOffText,
  preemptedResponseStreamStarted,
  modelTerminalResponseFromSdkEvent,
  normalizeModelCallUsage,
  type ModelResponseUsage,
  type ModelCallUsageInput,
  type ModelCallUsageNormalization,
  type UnsuccessfulModelResponse,
} from "@opengeni/runtime";
import {
  builtinModelResidency,
  configuredModels,
  responseSatisfiesLatencyMode,
  WORKSPACE_GATEWAY_MODEL_ID_PREFIX,
  type ModelUsageInput,
  type ModelProviderApi,
  type Settings,
} from "@opengeni/config";
import { CODEX_PROVIDER_ID } from "@opengeni/codex";
import type { TurnActivityServices as ActivityServices } from "../types";
import {
  modelCallAccountContext,
  recordCreditMicros,
  recordModelCacheTokens,
  recordModelCreditsCharged,
  recordModelInputTokens,
  recordPromptCacheDiagnostics,
  recordModelResponseUsage,
  recordModelStepPhase,
  type ResponseUsageStepPhase,
} from "../../observability-metrics";
import {
  type LatencyMode,
  type ModelContextContributionSummary,
  type ModelContextUsageSummary,
  type SessionEvent,
} from "@opengeni/contracts";
import { safeErrorDiagnostic } from "./errors";
import {
  holdSessionUsageReceipt,
  releaseHeldSessionUsageReceiptMeteredByEvent,
} from "./session-usage-custody";
import {
  planModelUsageSettlement,
  sanitizedModelUsageInput,
  sessionUsageMeterAmountMicros,
  settleModelUsage,
  settleHostedWebSearchUsage,
  type ModelUsageBillingRecord,
  type ModelUsageSettlementCharges,
  type ModelUsageSettlementInput,
} from "@opengeni/core";
import { TurnAttemptFencedError } from "../turn-attempt-fenced";

/** A request's context summary before its response reports the input tokens. */
export type ModelCallContextSummaryDraft = Omit<ModelContextUsageSummary, "inputTokens">;

export function modelUsageSourceKey(input: {
  responseId?: string | null | undefined;
  dispatchId: string | null;
  positionalKey: string;
}): string {
  if (input.responseId) {
    return input.responseId;
  }
  return input.dispatchId ? `${input.dispatchId}:${input.positionalKey}` : input.positionalKey;
}

/** Legacy aggregate usage may only debit a policy shared by its completed calls. */
export function aggregateCreditPolicyRevision(input: {
  responseRevisions: ReadonlySet<number | undefined>;
  lastAdmittedRevision: number | undefined;
  chargesOpenGeniCredits: boolean;
  totalTokens: number | null;
}): number | undefined {
  if (
    input.chargesOpenGeniCredits &&
    input.responseRevisions.size > 1 &&
    (input.totalTokens ?? 0) > 0
  ) {
    throw new Error("Aggregate model usage spans different credit policy revisions");
  }
  // Bind the completed response, even if later preparation changed admission.
  // Older runtimes without response callbacks retain their admitted snapshot.
  return input.responseRevisions.size === 1
    ? input.responseRevisions.values().next().value
    : input.lastAdmittedRevision;
}

/**
 * A provider call has already consumed tokens by the time its usage frame is
 * available. Losing the Codex credential lease at the renewal checkpoint must
 * stop the result from becoming authoritative, but it must not erase accounting
 * truth for the call that already happened. Meter first, then surface the lost
 * lease, then write attempt-owned token/context signals. A replaced attempt can
 * reject those signals without erasing the provider usage already incurred.
 */
export async function recordCompletedModelCallBeforeOwnershipFences(input: {
  renewLease: () => Promise<void>;
  recordUsage: () => Promise<void>;
  leaseLost: () => boolean;
  leaseLostMessage: string;
  recordAttemptSignals?: () => Promise<void>;
}): Promise<void> {
  await input.renewLease();
  await input.recordUsage();
  if (input.leaseLost()) {
    throw new Error(input.leaseLostMessage);
  }
  await input.recordAttemptSignals?.();
}

export type TurnEventPublisher = (
  events: Array<Omit<AppendEventInput, "producerId" | "producerSeq" | "turnId">>,
  immediate?: boolean,
  mutate?: SessionEventMutation<"event">,
  project?: SessionEventProjection,
) => Promise<{
  events: SessionEvent[];
  accepted: boolean;
  canonicalStartupMilestones: CanonicalTurnStartupMilestoneReceipt[];
}>;

/** Issues progress receipts in order without waiting for them (turn-event-lane.ts). */
export type TurnBackgroundEventPublisher = (
  events: Parameters<TurnEventPublisher>[0],
  options?: { measureDelivery?: <T>(work: () => Promise<T>) => Promise<T> },
) => void;

/** A startup progress receipt nothing reads back before the first model
 * request. Uses the background lane when the attempt wired one; otherwise it
 * is an ordinary awaited append. */
export async function publishStartupProgress(
  eventing: {
    publish: TurnEventPublisher | null;
    publishInBackground: TurnBackgroundEventPublisher | null;
  },
  events: Parameters<TurnEventPublisher>[0],
): Promise<void> {
  if (eventing.publishInBackground) {
    eventing.publishInBackground(events);
    return;
  }
  await eventing.publish!(events);
}

/**
 * Model request phases that only describe a stream already under way: headers,
 * the first byte or event, and progress. Nothing reads them back while the
 * request runs, and the provider is already answering, so the dispatch custody
 * they could witness is held by the awaited "started" audit before it. The
 * terminal phase stays awaited: it resets provider recovery and, through the
 * lane, still commits after every receipt issued before it.
 */
const STREAMING_MODEL_REQUEST_PHASES: ReadonlySet<string> = new Set([
  "headers",
  "first_byte",
  "first_event",
  "progress",
]);

/** Publish one model request audit. A streaming phase goes out in the
 * background, stamped with the moment it was observed, so the provider's bytes
 * never wait on a database round trip; every other phase is awaited. */
export async function publishModelRequestAudit(
  eventing: {
    publish: TurnEventPublisher | null;
    publishInBackground: TurnBackgroundEventPublisher | null;
  },
  phase: string,
  events: Parameters<TurnEventPublisher>[0],
): Promise<void> {
  if (STREAMING_MODEL_REQUEST_PHASES.has(phase) && eventing.publishInBackground) {
    const observedAt = new Date();
    eventing.publishInBackground(
      events.map((event) => ({ ...event, occurredAt: event.occurredAt ?? observedAt })),
    );
    return;
  }
  await eventing.publish!(events);
}

/**
 * Log a model request that ended without a response (failed or timed out),
 * with what the stream sent before it stopped. It carries the attempt's hashed
 * `correlationId` (the key every other worker line for the attempt logs), never
 * raw session, turn or attempt IDs, which stay out of public logs. Best effort:
 * never throws.
 */
export function logIncompleteModelRequest(
  observability: Pick<ActivityServices["observability"], "warn">,
  input: {
    correlationId: string;
    provider: string;
    model?: string | undefined;
    transportAttempt: number;
    outcome: "failed" | "timed_out";
    durationMs: number;
    timeoutClass?: string | undefined;
    transport?: string | undefined;
    stream?:
      | {
          events: number;
          progressEvents?: number | undefined;
          lastEventType?: string | undefined;
          msSinceProgress?: number | undefined;
        }
      | undefined;
  },
): void {
  try {
    observability.warn("model request did not complete", {
      correlationId: input.correlationId,
      provider: input.provider,
      ...(input.model ? { model: input.model } : {}),
      attempt: input.transportAttempt,
      outcome: input.outcome,
      durationMs: Math.round(input.durationMs),
      ...(input.timeoutClass ? { timeoutClass: input.timeoutClass } : {}),
      ...(input.transport ? { transport: input.transport } : {}),
      ...(input.stream
        ? {
            streamEvents: input.stream.events,
            ...(input.stream.progressEvents !== undefined
              ? { streamProgressEvents: input.stream.progressEvents }
              : {}),
            ...(input.stream.lastEventType
              ? { lastStreamEventType: input.stream.lastEventType }
              : {}),
            ...(input.stream.msSinceProgress !== undefined
              ? { msSinceProgress: input.stream.msSinceProgress }
              : {}),
          }
        : {}),
    });
  } catch {
    // Logging never affects the request or the turn.
  }
}

export type ModelResponseEventState = {
  responseCount: number;
  contextSignal: { revision: number; totalTokens: number } | null;
  claimedSourceKeys: Set<string>;
  /** Calibration for calls the provider bills without reporting usage. */
  unreportedUsage: UnreportedUsageCalibration;
};

/**
 * What the latest call with provider-reported usage tells about the next
 * one: its input tokens, and their ratio to the local estimate of the same
 * request's context parts.
 */
export type UnreportedUsageCalibration = {
  lastInputTokens: number | null;
  partsScale: number | null;
};

function contextPartsTotal(parts: readonly number[] | null | undefined): number {
  let total = 0;
  for (const part of parts ?? []) {
    if (Number.isSafeInteger(part) && part > 0) total += part;
  }
  return total;
}

/** Learn from a call whose usage the provider reported. */
export function calibrateUnreportedUsage(
  calibration: UnreportedUsageCalibration,
  reportedInputTokens: number | null,
  contextParts: readonly number[] | null | undefined,
): void {
  if (reportedInputTokens === null || reportedInputTokens <= 0) return;
  calibration.lastInputTokens = reportedInputTokens;
  const estimated = contextPartsTotal(contextParts);
  if (estimated > 0) calibration.partsScale = reportedInputTokens / estimated;
}

/**
 * Usage of a call the provider billed but reported none for (an interrupted
 * response): its request's local context estimate, scaled by the latest
 * reported call of the same run, else that call's input; the earlier
 * request's input as cached (each request extends the previous one, whose
 * prefix the provider cached); and the streamed output text. Reasoning
 * the provider never streamed is not counted. Null when nothing is known
 * about the request.
 */
export function estimateUnreportedModelCallUsage(input: {
  calibration: UnreportedUsageCalibration;
  contextParts: readonly number[] | null | undefined;
  outputText: string;
}): ModelCallUsageInput | null {
  const estimated = contextPartsTotal(input.contextParts);
  const { lastInputTokens, partsScale } = input.calibration;
  const inputTokens =
    estimated > 0 ? Math.max(1, Math.round(estimated * (partsScale ?? 1))) : lastInputTokens;
  if (!inputTokens) return null;
  const cachedTokens = Math.min(lastInputTokens ?? 0, inputTokens);
  const outputTokens = input.outputText ? estimateSerializedValueTokens(input.outputText) : 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    inputTokensDetails: { cached_tokens: cachedTokens },
  };
}

/** Text a preempted response streamed: what it kept and what was cut off. */
function preemptedResponseStreamedText(event: unknown): string {
  const output = (event as { response?: { output?: unknown } }).response?.output;
  let text = "";
  for (const item of Array.isArray(output) ? output : []) {
    const content = (item as { content?: unknown }).content;
    for (const part of Array.isArray(content) ? content : []) {
      const value = (part as { text?: unknown }).text;
      if (typeof value === "string") text += value;
    }
  }
  return text + preemptedResponseCutOffText(event);
}

export type CompactionModelUsageEventState = {
  usageCount: number;
  claimedSourceKeys: Set<string>;
};

/**
 * Why the worker made a model call. The durable `agent.model.usage` payload
 * records it so a reader can tell the turn's own inference (`main`, including
 * the aggregate billing fallback) from the auxiliary context summarizer and
 * session-title calls. Only the worker sets it, at the call site; it changes no
 * source key, billing, credit, idempotency or metric label.
 */
export type ModelCallPurpose = "main" | "compaction" | "session-title";

/**
 * Where the route that served a call processes data: the resolved configured
 * model's residency record, or the built-in provider's record for the legacy
 * unlisted-model fallback (no resolved model). It is never inferred from a
 * model or provider name. A route whose record cannot be read is unknown.
 */
export function servedRouteProcessingResidency(
  settings: Settings,
  route: { configured: { residency?: ModelResidencyV1 | undefined } } | null | undefined,
  builtinModelId: string,
): ModelCallProcessingResidencyV1 {
  try {
    return modelCallProcessingResidency(
      route ? route.configured.residency : builtinModelResidency(settings, builtinModelId),
    );
  } catch {
    return modelCallProcessingResidency(null);
  }
}

/** Only the claim fields are recorded, whatever the caller passed. */
function modelCallProcessingResidencyClaim(
  residency: ModelCallProcessingResidencyV1,
): ModelCallProcessingResidencyV1 {
  return parseModelCallProcessingResidency(residency) ?? modelCallProcessingResidency(null);
}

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

export function createCompactionModelUsageEventState(
  claimedSourceKeys: Set<string> = new Set<string>(),
): CompactionModelUsageEventState {
  return { usageCount: 0, claimedSourceKeys };
}

export const createSessionTitleModelUsageEventState = createCompactionModelUsageEventState;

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

/**
 * Apply the same source-key authority ordering to the compaction summarizer's
 * usage callback. The summarizer can retry or mirror a terminal response just
 * like the main stream, so claim before lease renewal, billing, durable usage,
 * logging, or cache metrics. Durable source-key idempotency remains the
 * cross-process authority after a worker restart.
 */
export async function processCompactionModelUsageEvent(input: {
  usage: ModelResponseUsage;
  state: CompactionModelUsageEventState;
  sourceKind?: Exclude<ModelCallPurpose, "main">;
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
  contextContributions?: readonly ModelContextContributionSummary[] | null;
  /** Wire fingerprint of the compaction request this usage belongs to. */
  promptCacheRequest?: () => Promise<PromptCacheRequestFingerprint | null> | null;
  /** Processing residency of the route that served the call (see `servedRouteProcessingResidency`). */
  processingResidency: ModelCallProcessingResidencyV1;
}): Promise<
  | { status: "duplicate"; sourceKey: string }
  | { status: "processed"; sourceKey: string; authoritative: boolean }
> {
  const purpose = input.sourceKind ?? "compaction";
  const usageOrdinal = input.state.usageCount + 1;
  const sourceKey = modelUsageSourceKey({
    responseId: input.usage.responseId,
    dispatchId: input.dispatchId,
    positionalKey: `${purpose}-${usageOrdinal}`,
  });
  if (input.state.claimedSourceKeys.has(sourceKey)) {
    return { status: "duplicate", sourceKey };
  }
  input.state.claimedSourceKeys.add(sourceKey);
  input.state.usageCount = usageOrdinal;
  const promptCacheRequest = input.promptCacheRequest?.() ?? null;

  const accountContext = modelCallAccountContext({
    servingCredentialId: input.servingCredentialId,
    priorSessionCredentialId: input.priorSessionCredentialId,
    isFirstCallOfTurn: usageOrdinal === 1,
  });
  const normalizedUsage = normalizeModelCallUsage(input.usage.usage);
  let authoritative = false;
  await recordCompletedModelCallBeforeOwnershipFences({
    renewLease: input.renewLease,
    leaseLost: input.leaseLost,
    leaseLostMessage: input.leaseLostMessage,
    recordUsage: async () => {
      const billing = await recordModelUsageAndDebitCredits(input.settings, input.db, {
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
        usage: input.usage.usage,
        normalizedUsage,
        gatewayBilling: input.usage.gatewayBilling,
        webSearchRequests: input.usage.webSearchRequests,
        sourceKey,
        observability: input.observability,
        metricProvider: input.provider,
      });
      authoritative = await emitModelCallUsage({
        observability: input.observability,
        publish: input.publish,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        provider: input.provider,
        providerApi: input.providerApi,
        model: input.model,
        purpose,
        sourceKey,
        usage: input.usage,
        normalizedUsage,
        ...(billing ? { billingPath: billing.billingPath } : {}),
        ...(billing ? { billingSnapshot: billing } : {}),
        ...(billing?.upstreamProvider ? { upstreamProvider: billing.upstreamProvider } : {}),
        servingAccountHash: accountContext.servingAccountHash,
        accountChangedFromPrevCall: accountContext.accountChangedFromPrevCall,
        emittedSourceKeys: input.emittedSourceKeys,
        processingResidency: input.processingResidency,
      });
      if (authoritative && billing) {
        const usageSource = await recordAuthoritativeModelCallFact({
          db: input.db,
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
          billing,
          subscriptionConnectionId: input.subscriptionConnectionId ?? null,
          ...(input.contextContributions !== undefined
            ? { contextContributions: input.contextContributions }
            : {}),
          promptCache: await promptCacheObservation(
            input.usage,
            promptCacheRequest,
            input.settings.deploymentRevision,
          ),
          processingResidency: input.processingResidency,
        });
        recordAuthoritativeModelUsageMetrics({
          observability: input.observability,
          settings: input.settings,
          provider: input.provider,
          model: input.model,
          externallyBilled: input.externallyBilled,
          billing,
          usageSource,
        });
      }
    },
  });
  return { status: "processed", sourceKey, authoritative };
}

/**
 * What the call itself reported plus the wire fingerprint of its request and
 * the deployment that built it, so a prompt a release changed is told apart
 * from one a session changed.
 */
async function promptCacheObservation(
  usage: ModelResponseUsage | null,
  request: Promise<PromptCacheRequestFingerprint | null> | null,
  release: string | null | undefined,
): Promise<PromptCacheObservation | null> {
  const fingerprint = request ? await request.catch(() => null) : null;
  return parsePromptCacheObservation({
    ...(usage?.thinkingBlocksDropped ? { thinkingBlocksDropped: usage.thinkingBlocksDropped } : {}),
    ...(fingerprint ? { request: fingerprint, ...(release ? { release } : {}) } : {}),
  });
}

export async function processSessionTitleModelUsageEvent(
  input: Omit<Parameters<typeof processCompactionModelUsageEvent>[0], "sourceKind">,
): ReturnType<typeof processCompactionModelUsageEvent> {
  return await processCompactionModelUsageEvent({
    ...input,
    sourceKind: "session-title",
  });
}

export async function emitModelCallUsage(input: {
  observability: ActivityServices["observability"];
  publish: TurnEventPublisher | null;
  project?: SessionEventProjection;
  additionalEvents?: Parameters<TurnEventPublisher>[0];
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  provider: string;
  providerApi: ModelProviderApi;
  model: string;
  /** Why the worker made this call; durable event and log line only, never a metric label. */
  purpose: ModelCallPurpose;
  sourceKey: string;
  usage: ModelResponseUsage | { usage?: unknown | null } | null;
  normalizedUsage?: ModelCallUsageNormalization;
  /** Accepted billing authority persisted for Insights repair after a soft fact-write failure. */
  billingPath?: ModelUsageBillingRecord["billingPath"];
  /** Accepted comparisons are frozen with the event, not repriced during fact repair. */
  billingSnapshot?: Pick<
    ModelUsageBillingRecord,
    | "pricedCostMicros"
    | "estimatedProviderCostMicros"
    | "equivalentCreditCostMicros"
    | "pricingSource"
    | "listByClassMicros"
    | "listByClassApprox"
  >;
  /** Validated Gateway endpoint provider persisted for exact Insights repair. */
  upstreamProvider?: string;
  // Prompt-cache research dimensions (log-only; NEVER on a metric label or a
  // durable event). The opaque serving-account tag and whether it changed since
  // the session's previous call — the account-switch hypothesis for cache misses.
  servingAccountHash?: string;
  accountChangedFromPrevCall?: boolean;
  emittedSourceKeys?: Set<string>;
  /** Worker-measured call timing, stored with the event for Insights repair. */
  timing?: ModelCallTiming | null;
  /**
   * Processing residency of the route that served the call, stored with the
   * event so a fact rebuilt from it keeps the route's recorded region.
   */
  processingResidency: ModelCallProcessingResidencyV1;
  /**
   * What recovery needs to settle this response's ledger again when the
   * event commits before its billing writes (see `settleRecordedModelUsage`).
   */
  settlement?: RecordedModelUsageSettlementV1;
  /** Committed in the same transaction as the event, before `project`. */
  mutate?: SessionEventMutation<"event">;
}): Promise<boolean> {
  const usage =
    input.usage && typeof input.usage === "object" && "usage" in input.usage
      ? (input.usage as { usage?: unknown }).usage
      : null;
  if (!usage || typeof usage !== "object") {
    return false;
  }
  if (input.emittedSourceKeys?.has(input.sourceKey)) return false;
  const normalizedUsage =
    input.normalizedUsage ?? normalizeModelCallUsage(usage as ModelCallUsageInput);
  const telemetry = normalizedUsage.telemetry;
  const appended = await input.publish?.(
    [
      {
        type: "agent.model.usage",
        payload: {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          provider: input.provider,
          providerApi: input.providerApi,
          model: input.model,
          purpose: input.purpose,
          sourceKey: input.sourceKey,
          ...(input.billingPath ? { billingPath: input.billingPath } : {}),
          ...(input.upstreamProvider ? { upstreamProvider: input.upstreamProvider } : {}),
          ...(input.billingSnapshot
            ? {
                pricedCostMicros: input.billingSnapshot.pricedCostMicros,
                estimatedProviderCostMicros: input.billingSnapshot.estimatedProviderCostMicros,
                equivalentCreditCostMicros: input.billingSnapshot.equivalentCreditCostMicros,
                pricingSource: input.billingSnapshot.pricingSource,
                listByClassMicros: input.billingSnapshot.listByClassMicros ?? null,
                listByClassApprox: input.billingSnapshot.listByClassApprox ?? false,
              }
            : {}),
          ...(input.timing ? { timing: input.timing } : {}),
          processingResidency: modelCallProcessingResidencyClaim(input.processingResidency),
          ...telemetry,
          ...(input.settlement ? { settlement: input.settlement } : {}),
        },
      },
      ...(input.additionalEvents ?? []),
    ],
    true,
    input.mutate,
    input.project,
  );
  input.emittedSourceKeys?.add(input.sourceKey);
  const authoritative = isCanonicalModelUsage(appended?.events ?? [], input.sourceKey);
  if (!authoritative) return false;
  releaseReceiptMeteredByCommittedEvent(input, telemetry);
  try {
    input.observability.info("model call usage", {
      provider: input.provider,
      providerApi: input.providerApi,
      model: input.model,
      purpose: input.purpose,
      inputTokens: telemetry.inputTokens,
      outputTokens: telemetry.outputTokens,
      cachedTokens: telemetry.cachedTokens,
      cacheWriteTokens: telemetry.cacheWriteTokens,
      reasoningTokens: telemetry.reasoningTokens,
      ...(input.servingAccountHash !== undefined
        ? { servingAccountHash: input.servingAccountHash }
        : {}),
      ...(input.accountChangedFromPrevCall !== undefined
        ? { accountChangedFromPrevCall: input.accountChangedFromPrevCall }
        : {}),
    });
    if (normalizedUsage.rejectedFields.length > 0) {
      input.observability.warn("model call usage fields rejected", {
        provider: input.provider,
        providerApi: input.providerApi,
        model: input.model,
        rejectedFields: normalizedUsage.rejectedFields.join(","),
      });
    }
  } catch {
    // Durable event + billing already committed; logging is best-effort only.
  }
  try {
    applyCodexCacheTelemetry(input.observability, input.provider, normalizedUsage);
  } catch {
    // Durable event + billing already committed; metrics are best-effort only.
  }
  return true;
}

function isCanonicalModelUsage(events: SessionEvent[], sourceKey: string): boolean {
  return events.some(
    (event) =>
      event.type === "agent.model.usage" &&
      event.turnAssociation === "current" &&
      event.payload !== null &&
      typeof event.payload === "object" &&
      (event.payload as Record<string, unknown>).sourceKey === sourceKey,
  );
}

const METERED_PRICING_SOURCES = new Set(["configured_list_price", "gateway_reported"]);
const MAX_METERED_SOURCE_KEY_BYTES = 1024;

/**
 * The committed `agent.model.usage` event metered this call's task usage in
 * its own transaction (the database trigger applies `<turnId>:<sourceKey>`
 * with the payload's amount; a failure would have rolled the event back).
 * Drop a held receipt for that identity when the event carried exactly its
 * amount, mirroring the trigger's acceptance rules conservatively: anything
 * the trigger might value differently keeps the hold for the direct write.
 * A source key the lossless codec stores encoded (NUL, a lone surrogate, the
 * codec prefix) reaches the trigger as a different string and identity, so it
 * never counts as metered here: the hold stays and fails closed.
 */
function releaseReceiptMeteredByCommittedEvent(
  input: Parameters<typeof receiptMeteredByCommittedEvent>[0] & {
    sessionId: string;
    turnId: string;
  },
  telemetry: Parameters<typeof receiptMeteredByCommittedEvent>[1],
): void {
  const metered = receiptMeteredByCommittedEvent(input, telemetry);
  if (!metered) return;
  releaseHeldSessionUsageReceiptMeteredByEvent({
    sessionId: input.sessionId,
    sourceId: `${input.turnId}:${input.sourceKey}`,
    ...metered,
  });
}

/**
 * The receipt a committed, current `agent.model.usage` event metered through
 * its database trigger, or null when the trigger cannot have metered this
 * identity (see `releaseReceiptMeteredByCommittedEvent`).
 */
function receiptMeteredByCommittedEvent(
  input: {
    sourceKey: string;
    billingSnapshot?: Pick<
      ModelUsageBillingRecord,
      "estimatedProviderCostMicros" | "pricingSource"
    >;
  },
  telemetry: { inputTokens?: number | null; outputTokens?: number | null },
): { amountMicros: number | null; pricingSource: string | null } | null {
  if (!isStoredVerbatimAsLosslessJsonString(input.sourceKey)) return null;
  const keyBytes = new TextEncoder().encode(input.sourceKey).byteLength;
  if (keyBytes < 1 || keyBytes > MAX_METERED_SOURCE_KEY_BYTES) return null;
  const estimated = input.billingSnapshot?.estimatedProviderCostMicros ?? null;
  const pricingSource = input.billingSnapshot?.pricingSource ?? null;
  const tokens = (value: number | null | undefined) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < 1e15
      ? value
      : null;
  const eventAmount =
    estimated !== null &&
    Number.isSafeInteger(estimated) &&
    estimated >= 0 &&
    estimated < 1e16 &&
    pricingSource !== null &&
    METERED_PRICING_SOURCES.has(pricingSource)
      ? sessionUsageMeterAmountMicros({
          estimatedProviderCostMicros: estimated,
          gatewayReported: pricingSource === "gateway_reported",
          inputTokens: tokens(telemetry.inputTokens),
          outputTokens: tokens(telemetry.outputTokens),
        })
      : null;
  return { amountMicros: eventAmount, pricingSource: eventAmount === null ? null : pricingSource };
}

/**
 * Apply one authoritative, normalized model-call usage frame to the shared
 * prompt-cache metrics. The durable source-key fence in `emitModelCallUsage`
 * owns idempotency; this helper must never receive raw provider values.
 */
export function applyCodexCacheTelemetry(
  observability: ActivityServices["observability"],
  provider: string,
  normalizedUsage: ModelCallUsageNormalization,
): void {
  const { telemetry } = normalizedUsage;
  recordModelCacheTokens(observability, provider, {
    cachedTokens: telemetry.cachedTokens,
    cacheWriteTokens: telemetry.cacheWriteTokens,
    promptTokens: telemetry.inputTokens,
    // A Responses terminal event without a usage object reaches here as the
    // SDK's all-zero usage with empty details; it reported nothing. Malformed
    // counts were reported, so they stay a missing cache field.
    usageReported: !(
      normalizedUsage.rejectedFields.length === 0 &&
      telemetry.cachedTokens === null &&
      !telemetry.inputTokens &&
      !telemetry.outputTokens
    ),
  });
}

export type { ModelUsageBillingRecord };
export { sanitizedModelUsageInput };

/** A response's own items, committed with its usage in one append. */
export type ResponseItemsCommit = {
  events: Parameters<TurnEventPublisher>[0];
  mutate?: SessionEventMutation<"event">;
  /** The append carrying the items committed. */
  committed: () => void;
};

/**
 * The billing inputs of one response, stored on its `agent.model.usage`
 * event. The event commits before the response's ledger writes, so recovery
 * can settle them later from durable truth alone (settleRecordedModelUsage).
 */
export type RecordedModelUsageSettlementV1 = {
  version: 1;
  chargesOpenGeniCredits: boolean;
  countsTowardTokenCap: boolean;
  byok?: boolean;
  creditPolicyRevision?: number;
  latencyMode?: LatencyMode;
  gatewayBilling?: ModelResponseUsage["gatewayBilling"];
  webSearchRequests?: number;
  normalizedUsage: ModelCallUsageNormalization;
  /** The charges priced at record time, and the key of their last ledger write. */
  charges: ModelUsageSettlementCharges;
};

type RecordedModelUsageInput = Parameters<typeof recordModelUsageAndDebitCredits>[2];

function modelUsageSettlementInput(
  settings: Settings,
  input: RecordedModelUsageInput & { usage: NonNullable<RecordedModelUsageInput["usage"]> },
): ModelUsageSettlementInput {
  return {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    model: input.model,
    chargesOpenGeniCredits: input.chargesOpenGeniCredits ?? !input.externallyBilled,
    countsTowardTokenCap: input.countsTowardTokenCap ?? !input.externallyBilled,
    ...(input.byok !== undefined ? { byok: input.byok } : {}),
    creditPolicyRevision: input.creditPolicyRevision,
    ...(input.gatewayBilling ? { gatewayBilling: input.gatewayBilling } : {}),
    ...(input.webSearchRequests ? { hostedWebSearchRequests: input.webSearchRequests } : {}),
    normalizedUsage: input.normalizedUsage ?? normalizeModelCallUsage(input.usage),
    sourceId: `${input.turnId}:${input.sourceKey}`,
    sessionId: input.sessionId,
    turnId: input.turnId,
    turnAttemptId: input.turnAttemptId,
    usageLimitMetrics: input.observability ?? null,
    // A failed task-usage receipt write never loses or replays the response:
    // custody writes it before the next model request or turn completion.
    receiptCustody: input.atomicReceiptPersistence
      ? null
      : (receipt) =>
          holdSessionUsageReceipt(
            { accountId: input.accountId, workspaceId: input.workspaceId },
            receipt,
          ),
    ...(input.latencyMode ? { latencyMode: input.latencyMode } : {}),
    ...(input.recordedCharges ? { recordedCharges: input.recordedCharges } : {}),
    ...(input.receiptMeteredByEvent !== undefined
      ? { receiptMeteredByEvent: input.receiptMeteredByEvent }
      : {}),
    debitMetadata: {
      sessionId: input.sessionId,
      turnId: input.turnId,
      sourceKey: input.sourceKey,
    },
    onCreditsDebited: (result) => {
      recordCreditMicros(input.observability, "usage", result.debitedMicros);
      recordModelCreditsCharged(input.observability, {
        provider: input.metricProvider ?? "unknown",
        model: modelMetricProductId(settings, input.metricProvider, input.model),
        debitedMicros: result.debitedMicros,
        grantDebitedMicros: result.grantDebitedMicros,
      });
    },
  };
}

/**
 * The billing record `recordModelUsageAndDebitCredits` would return and the
 * charges it would make, without writing.
 */
export function planRecordedModelUsage(
  settings: Settings,
  input: RecordedModelUsageInput,
): { record: ModelUsageBillingRecord; charges: ModelUsageSettlementCharges } | null {
  if (!input.usage) return null;
  return planModelUsageSettlement(
    settings,
    modelUsageSettlementInput(settings, { ...input, usage: input.usage }),
  );
}

/** The recovery record stored with a response's usage event. */
export function recordedModelUsageSettlement(
  input: RecordedModelUsageInput,
  charges: ModelUsageSettlementCharges,
): RecordedModelUsageSettlementV1 {
  const settlement: RecordedModelUsageSettlementV1 = {
    version: 1,
    chargesOpenGeniCredits: input.chargesOpenGeniCredits ?? !input.externallyBilled,
    countsTowardTokenCap: input.countsTowardTokenCap ?? !input.externallyBilled,
    normalizedUsage: input.normalizedUsage ?? normalizeModelCallUsage(input.usage!),
    charges,
  };
  if (input.byok !== undefined) settlement.byok = input.byok;
  if (input.creditPolicyRevision !== undefined)
    settlement.creditPolicyRevision = input.creditPolicyRevision;
  if (input.latencyMode) settlement.latencyMode = input.latencyMode;
  if (input.gatewayBilling) settlement.gatewayBilling = input.gatewayBilling;
  if (input.webSearchRequests) settlement.webSearchRequests = input.webSearchRequests;
  return settlement;
}

function isRecordedCharges(value: unknown): value is ModelUsageSettlementCharges {
  if (!value || typeof value !== "object") return false;
  const charges = value as Partial<ModelUsageSettlementCharges>;
  const amount = (micros: unknown) => Number.isSafeInteger(micros) && (micros as number) >= 0;
  const hosted = charges.hostedWebSearch;
  return (
    typeof charges.debits === "boolean" &&
    amount(charges.creditCostMicros) &&
    amount(charges.byokPlatformFeeMicros) &&
    (charges.completionKey === null || typeof charges.completionKey === "string") &&
    (hosted === null ||
      (!!hosted &&
        typeof hosted === "object" &&
        amount(hosted.requests) &&
        amount(hosted.providerMicros) &&
        amount(hosted.creditMicros) &&
        Number.isSafeInteger(hosted.marginBps)))
  );
}

function parseRecordedModelUsageSettlement(payload: unknown): {
  model: string;
  sourceKey: string;
  settlement: RecordedModelUsageSettlementV1;
} | null {
  if (!payload || typeof payload !== "object") return null;
  const { model, sourceKey, settlement } = payload as {
    model?: unknown;
    sourceKey?: unknown;
    settlement?: unknown;
  };
  if (typeof model !== "string" || typeof sourceKey !== "string") return null;
  if (!settlement || typeof settlement !== "object") return null;
  const recorded = settlement as Partial<RecordedModelUsageSettlementV1>;
  if (
    recorded.version !== 1 ||
    typeof recorded.chargesOpenGeniCredits !== "boolean" ||
    typeof recorded.countsTowardTokenCap !== "boolean" ||
    !recorded.normalizedUsage ||
    typeof recorded.normalizedUsage !== "object" ||
    !isRecordedCharges(recorded.charges)
  ) {
    return null;
  }
  return { model, sourceKey, settlement: recorded as RecordedModelUsageSettlementV1 };
}

/**
 * Finish the ledger writes of every recorded model response of a session (or
 * of one turn, one attempt, or a recent window) that are still owed. A
 * response's usage commits (as its `agent.model.usage` event, or as the
 * `turn.event.rejected_late` audit row of a fenced attempt) before its ledger
 * writes, so a worker that dies or fails in between leaves them owed. Only
 * owed responses are listed (one query), and each is settled with the
 * charges recorded with it. Every write is idempotent per source
 * (`<turnId>:<sourceKey>`), so none is charged twice.
 */
export async function settleRecordedModelUsage(
  settings: Settings,
  db: ActivityServices["db"],
  input: {
    workspaceId: string;
    sessionId: string;
    turnId?: string;
    attemptId?: string;
    /** Only responses recorded since then. */
    since?: Date;
    /** Skip this attempt's own responses (it settles them itself). */
    excludeAttemptId?: string;
    observability?: ActivityServices["observability"];
  },
): Promise<number> {
  const events = await listOwedModelUsageSettlements(db, input.workspaceId, {
    sessionId: input.sessionId,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    ...(input.since ? { since: input.since } : {}),
  });
  let settled = 0;
  const sources = new Set<string>();
  for (const event of events) {
    const recorded = parseRecordedModelUsageSettlement(event.payload);
    if (!recorded || !event.turnId || !event.turnAttemptId) continue;
    if (event.turnAttemptId === input.excludeAttemptId) continue;
    // A fenced attempt may have recorded the same response more than once.
    const sourceId = `${event.turnId}:${recorded.sourceKey}`;
    if (sources.has(sourceId)) continue;
    sources.add(sourceId);
    const { settlement } = recorded;
    await recordModelUsageAndDebitCredits(settings, db, {
      accountId: event.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: event.turnId,
      turnAttemptId: event.turnAttemptId,
      model: recorded.model,
      externallyBilled: !settlement.chargesOpenGeniCredits,
      chargesOpenGeniCredits: settlement.chargesOpenGeniCredits,
      countsTowardTokenCap: settlement.countsTowardTokenCap,
      ...(settlement.byok !== undefined ? { byok: settlement.byok } : {}),
      creditPolicyRevision: settlement.creditPolicyRevision,
      ...(settlement.gatewayBilling ? { gatewayBilling: settlement.gatewayBilling } : {}),
      ...(settlement.webSearchRequests ? { webSearchRequests: settlement.webSearchRequests } : {}),
      // Pricing reads only the normalized usage; the raw form is not retained.
      usage: {},
      normalizedUsage: settlement.normalizedUsage,
      sourceKey: recorded.sourceKey,
      ...(settlement.latencyMode ? { latencyMode: settlement.latencyMode } : {}),
      ...(input.observability ? { observability: input.observability } : {}),
      recordedCharges: settlement.charges,
      // A current usage event metered its receipt when it committed; a fenced
      // attempt's audit row did not, so its receipt is written here.
      ...(event.rejected ? {} : { receiptMeteredByEvent: meteredByUsageEvent(event, recorded) }),
      // The receipt write is idempotent per source; a failure here leaves the
      // response owed for the next recovery instead of held in custody.
      atomicReceiptPersistence: true,
    });
    settled += 1;
  }
  return settled;
}

function meteredByUsageEvent(
  event: { payload: unknown },
  recorded: { sourceKey: string; settlement: RecordedModelUsageSettlementV1 },
): { amountMicros: number | null; pricingSource: string | null } | null {
  const payload = event.payload as Record<string, unknown>;
  const estimated = payload.estimatedProviderCostMicros;
  const pricingSource = payload.pricingSource;
  return receiptMeteredByCommittedEvent(
    {
      sourceKey: recorded.sourceKey,
      billingSnapshot: {
        estimatedProviderCostMicros: typeof estimated === "number" ? estimated : null,
        pricingSource: (typeof pricingSource === "string"
          ? pricingSource
          : null) as ModelUsageBillingRecord["pricingSource"],
      },
    },
    {
      inputTokens: typeof payload.inputTokens === "number" ? payload.inputTokens : null,
      outputTokens: typeof payload.outputTokens === "number" ? payload.outputTokens : null,
    },
  );
}

// Exported for unit testing the external-billing bypass; not part of the activity surface.
export async function recordModelUsageAndDebitCredits(
  settings: Settings,
  db: ActivityServices["db"],
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    turnAttemptId: string;
    model: string;
    externallyBilled: boolean;
    chargesOpenGeniCredits?: boolean;
    countsTowardTokenCap?: boolean;
    /** Served by the person's own API key; omitted resolves from the model. */
    byok?: boolean;
    creditPolicyRevision?: number | undefined;
    gatewayBilling?: ModelResponseUsage["gatewayBilling"];
    /** Hosted provider searches the response reported; charged on credit-billed turns. */
    webSearchRequests?: number | undefined;
    usage?: ModelUsageInput | ModelCallUsageInput | null;
    normalizedUsage?: ModelCallUsageNormalization;
    sourceKey: string;
    latencyMode?: LatencyMode;
    observability?: ActivityServices["observability"];
    /** Configured provider id for metric labels; never billing authority. */
    metricProvider?: string;
    /** The caller retains the response durably and retries the whole transaction. */
    atomicReceiptPersistence?: boolean;
    /** The charges recorded with the response's usage; settled instead of repriced. */
    recordedCharges?: ModelUsageSettlementCharges;
    /** The task usage receipt the committed usage event's trigger already metered. */
    receiptMeteredByEvent?: { amountMicros: number | null; pricingSource: string | null } | null;
  },
): Promise<ModelUsageBillingRecord | null> {
  if (!input.usage) {
    return null;
  }
  return await settleModelUsage(
    settings,
    db,
    modelUsageSettlementInput(settings, { ...input, usage: input.usage }),
  );
}

const modelMetricProductIds = new WeakMap<Settings, Map<string, string>>();

/**
 * The bounded `model` metric label: the deployment catalog product id for a
 * catalog model, or `custom` for a workspace-owned model (workspace gateway or
 * a customer-key provider) and for anything the deployment catalog does not
 * list. Metrics only; never billing or routing authority.
 */
export function modelMetricProductId(
  settings: Settings,
  provider: string | undefined,
  model: string,
): string {
  if (provider?.startsWith("workspace-") || model.startsWith(WORKSPACE_GATEWAY_MODEL_ID_PREFIX)) {
    return "custom";
  }
  let cache = modelMetricProductIds.get(settings);
  if (!cache) {
    cache = new Map();
    modelMetricProductIds.set(settings, cache);
  }
  const cached = cache.get(model);
  if (cached !== undefined) return cached;
  let label = "custom";
  try {
    const canonical = canonicalizeConfiguredModelId(settings, model);
    if (configuredModels(settings).some((candidate) => candidate.id === canonical)) {
      label = canonical;
    }
  } catch {
    // An unreadable catalog leaves the call labelled `custom`.
  }
  if (cache.size < 256) cache.set(model, label);
  return label;
}

/**
 * Per-model usage and estimated provider cost for one authoritative response.
 * Call only after the durable usage event was accepted as current (the same
 * fence as the Insights fact). Best-effort: never throws.
 */
export function recordAuthoritativeModelUsageMetrics(input: {
  observability: ActivityServices["observability"];
  settings: Settings;
  provider: string;
  model: string;
  externallyBilled: boolean;
  billing: ModelUsageBillingRecord;
  usageSource?: InsightsUsageSource | undefined;
  /** Provider-run web searches this response billed, when the provider reports them. */
  webSearchRequests?: number | undefined;
}): void {
  try {
    const telemetry = input.billing.normalizedUsage.telemetry;
    recordModelResponseUsage(input.observability, {
      provider: input.provider,
      model: modelMetricProductId(input.settings, input.provider, input.model),
      payer: input.externallyBilled ? "external" : "deployment",
      tokens: telemetry,
      estimatedProviderCostMicros: input.billing.estimatedProviderCostMicros,
      pricingSource: input.billing.pricingSource,
      source: input.usageSource ?? "other",
      ...(input.webSearchRequests ? { webSearchRequests: input.webSearchRequests } : {}),
    });
  } catch {
    // Durable event + billing already committed; metrics are best-effort only.
  }
}

function isForeignKeyViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const causeCode = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === "23503" || causeCode === "23503";
}

/** Soft-fail Insights fact write — never throws into the billing/emit path. */
export async function recordAuthoritativeModelCallFact(input: {
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  turnAttemptId: string;
  sourceKey: string;
  provider: string;
  providerApi: ModelProviderApi;
  model: string;
  billing: ModelUsageBillingRecord;
  /** The shared-core subscription connection that served the call, if any. */
  subscriptionConnectionId?: string | null;
  contextContributions?: readonly ModelContextContributionSummary[] | null;
  /** Content-free summary of the call's request, paired with its input tokens. */
  contextSummary?: ModelContextUsageSummary | null;
  timing?: ModelCallTiming | null;
  /** Prompt-cache observation; the fact write classifies a warm miss from it. */
  promptCache?: PromptCacheObservation | null;
  /** Processing residency of the route that served the call. */
  processingResidency: ModelCallProcessingResidencyV1;
  /** Set only for a provider response that ended failed or incomplete. */
  responseStatus?: ModelCallResponseStatus | null;
  /** The tokens are a local estimate: the provider billed the call but reported no usage. */
  usageEstimated?: boolean;
}): Promise<InsightsUsageSource> {
  try {
    const telemetry = input.billing.normalizedUsage.telemetry;
    const fact = (connectionId: string | null) => ({
      connectionId,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      turnAttemptId: input.turnAttemptId,
      sourceKey: input.sourceKey,
      provider: input.billing.upstreamProvider ?? input.provider,
      providerApi: input.providerApi,
      model: input.model,
      billingPath: input.billing.billingPath,
      pricedCostMicros: input.billing.pricedCostMicros,
      estimatedProviderCostMicros: input.billing.estimatedProviderCostMicros,
      equivalentCreditCostMicros: input.billing.equivalentCreditCostMicros,
      pricingSource: input.billing.pricingSource,
      listByClassMicros: input.billing.listByClassMicros ?? null,
      listByClassApprox: input.billing.listByClassApprox ?? false,
      inputTokens: telemetry.inputTokens,
      outputTokens: telemetry.outputTokens,
      cachedTokens: telemetry.cachedTokens,
      cacheWriteTokens: telemetry.cacheWriteTokens,
      reasoningTokens: telemetry.reasoningTokens,
      totalTokens: input.billing.normalizedUsage.totalTokens,
      timing: input.timing ?? null,
      ...(input.contextContributions !== undefined
        ? { contextContributions: input.contextContributions }
        : {}),
      contextSummary: input.contextSummary ?? null,
      promptCache: input.promptCache ?? null,
      processingResidency: input.processingResidency,
      ...(input.responseStatus ? { responseStatus: input.responseStatus } : {}),
      ...(input.usageEstimated ? { usageEstimated: true } : {}),
    });
    let recorded: Awaited<ReturnType<typeof recordModelCallFact>> | undefined;
    try {
      recorded = await recordModelCallFact(input.db, fact(input.subscriptionConnectionId ?? null));
    } catch (error) {
      // The served connection was deleted mid-turn: keep the usage fact and
      // drop only its attribution, never the whole fact.
      if (!input.subscriptionConnectionId || !isForeignKeyViolation(error)) throw error;
      recorded = await recordModelCallFact(input.db, fact(null));
    }
    recordPromptCacheDiagnostics(input.observability, {
      provider: input.billing.upstreamProvider ?? input.provider,
      model: input.model,
      diagnostics: recorded?.promptCacheDiagnostics ?? null,
      cachedTokens: telemetry.cachedTokens,
    });
    return classifyInsightsUsageSource(recorded?.turnSurface, recorded?.scheduledTaskId != null);
  } catch (error) {
    input.observability.warn("model call fact persist failed", {
      ...safeErrorDiagnostic(error),
    });
    return "other";
  }
}

/**
 * A provider response that ended failed, incomplete or interrupted. The
 * provider bills it, but the response gave the turn nothing, so it charges no
 * credits, counts toward no cap and writes no usage event: only the call's
 * Insights fact records it, marked with how it ended, so per-call records
 * reconcile with the provider's bill. A failed or incomplete response records
 * the usage it reported; an interrupted one reports none, so it records an
 * estimate (see estimateUnreportedModelCallUsage), marked as estimated. The
 * fact is keyed by the provider's response id (a retry is a new response
 * with its own id) and its writer is idempotent per key, so a response is
 * never recorded twice. Soft-fails like every fact write. Returns whether
 * there was usage to record.
 */
export async function recordUnsuccessfulModelResponseUsage(input: {
  report: UnsuccessfulModelResponse;
  settings: Settings;
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  turnAttemptId: string;
  dispatchId: string | null;
  provider: string;
  providerApi: ModelProviderApi;
  model: string;
  latencyMode?: LatencyMode;
  externallyBilled: boolean;
  chargesOpenGeniCredits?: boolean;
  byok?: boolean;
  creditPolicyRevision?: number | undefined;
  subscriptionConnectionId?: string | null;
  processingResidency: ModelCallProcessingResidencyV1;
  /**
   * For an interrupted response, which reports no usage: the run's
   * calibration and the local context estimate of the interrupted request.
   */
  unreportedUsage?: {
    calibration: UnreportedUsageCalibration;
    contextParts: readonly number[] | null | undefined;
  };
}): Promise<boolean> {
  const report = input.report;
  let usage: ModelCallUsageInput | null;
  let gatewayBilling: ModelResponseUsage["gatewayBilling"];
  let responseId: string | undefined;
  if (report.status === "interrupted") {
    usage = input.unreportedUsage
      ? estimateUnreportedModelCallUsage({
          calibration: input.unreportedUsage.calibration,
          contextParts: input.unreportedUsage.contextParts,
          outputText: report.streamedText,
        })
      : null;
    responseId = report.responseId;
  } else {
    const reported = modelResponseUsageFromResponse(report.response);
    usage = reported?.usage ?? null;
    gatewayBilling = reported?.gatewayBilling;
    responseId = reported?.responseId;
  }
  if (!usage) return false;
  const sourceKey = modelUsageSourceKey({
    responseId,
    dispatchId: input.dispatchId,
    positionalKey: `unsuccessful-response-${randomUUID()}`,
  });
  const billing = unchargedModelUsageBilling(input, {
    sourceKey,
    usage,
    ...(gatewayBilling ? { gatewayBilling } : {}),
  });
  await recordAuthoritativeModelCallFact({
    db: input.db,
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
    billing,
    subscriptionConnectionId: input.subscriptionConnectionId ?? null,
    processingResidency: input.processingResidency,
    responseStatus: report.status,
    ...(report.status === "interrupted" ? { usageEstimated: true } : {}),
  });
  return true;
}

/**
 * Billing record of a call the provider billed but the turn does not charge
 * (an unsuccessful or interrupted response): priced like a completed
 * response for the provider-cost estimate, with nothing charged. An unpriced
 * model still records its tokens.
 */
function unchargedModelUsageBilling(
  input: {
    settings: Settings;
    observability: ActivityServices["observability"];
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    turnAttemptId: string;
    model: string;
    latencyMode?: LatencyMode;
    externallyBilled: boolean;
    chargesOpenGeniCredits?: boolean;
    byok?: boolean;
    creditPolicyRevision?: number | undefined;
  },
  call: {
    sourceKey: string;
    usage: ModelCallUsageInput;
    gatewayBilling?: ModelResponseUsage["gatewayBilling"];
  },
): ModelUsageBillingRecord {
  const normalizedUsage = normalizeModelCallUsage(call.usage);
  const chargesOpenGeniCredits = input.chargesOpenGeniCredits ?? !input.externallyBilled;
  let billing: ModelUsageBillingRecord = {
    billingPath: chargesOpenGeniCredits ? "opengeni_credits" : "external",
    pricedCostMicros: 0,
    estimatedProviderCostMicros: null,
    equivalentCreditCostMicros: null,
    pricingSource: null,
    normalizedUsage,
  };
  try {
    const plan = planRecordedModelUsage(input.settings, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      turnAttemptId: input.turnAttemptId,
      model: input.model,
      externallyBilled: input.externallyBilled,
      chargesOpenGeniCredits,
      countsTowardTokenCap: false,
      ...(input.byok !== undefined ? { byok: input.byok } : {}),
      creditPolicyRevision: input.creditPolicyRevision,
      ...(call.gatewayBilling ? { gatewayBilling: call.gatewayBilling } : {}),
      usage: call.usage,
      normalizedUsage,
      sourceKey: call.sourceKey,
      ...(input.latencyMode ? { latencyMode: input.latencyMode } : {}),
      atomicReceiptPersistence: true,
    });
    if (plan) {
      const { byokPlatformFeeMicros: _fee, ...record } = plan.record;
      billing = { ...record, pricedCostMicros: 0 };
    }
  } catch (error) {
    input.observability.warn("unsuccessful model response could not be priced", {
      ...safeErrorDiagnostic(error),
    });
  }
  return billing;
}

export function startOfUtcMonth(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}
