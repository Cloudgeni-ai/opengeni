import {
  isDirectModelId,
  REASONING_EFFORT_LEVELS,
  type ReasoningEffort,
} from "@opengeni/contracts";
import type {
  ClaudeNativeModelProfile,
  ConfiguredModel,
  ResolvedModelProvider,
  Settings,
} from "@opengeni/config";
import {
  BEDROCK_MODEL_ID_PREFIX,
  builtinModelResidency,
  configuredProviders,
  isRemovedOpenRouterModelId,
  modelRouteMeetsResidencyRequirement,
  organizationCompatibleConnectionIdOf,
  providerSendsDeclaredReasoning,
  resolveModelProvider,
  TurnExecutionPolicyModelUnavailableError,
} from "@opengeni/config";
import {
  InferenceRegionRestrictedError,
  inferenceResidencyRequirement,
  type InferenceResidencyRequirement,
} from "./inference-residency";
import {
  OpenAIChatCompletionsModel,
  type Model,
  type ModelResponse,
  type ModelProvider,
  type ModelRequest,
  type ResponseStreamEvent,
} from "@openai/agents";
import OpenAI, { APIError } from "openai";
import { AnthropicMessagesModel } from "./anthropic-messages";
import { projectChatToolImages } from "./chat-tool-images";
import {
  opaqueReasoningFingerprint,
  rejectedOpaqueReasoningFilter,
  rememberRefusedOpaqueReasoning,
} from "./opaque-reasoning-replay";
import {
  chatRouteHoistsSystemMessages,
  projectHistoryForProvider,
  requestToolRouter,
  responsesRouteDeclaresAdditionalTools,
  responsesRouteHoistsSystemMessages,
  withArtifactOrigin,
  withToolCallArtifactOrigin,
} from "./provider-history-adapter";
import {
  appendChatReasoningDetails,
  chatReasoning,
  chatReasoningDetails,
  primaryChatChoice,
  projectChatReasoning,
  withChatReasoning,
  type ChatReasoning,
} from "./chat-reasoning";
import { anthropicMessagesFetch, instrumentedModelFetch } from "./model-provider-client";
import { modelRouteReporter } from "./model-call-lifecycle";
import { RouteFallbackModel, type ModelRouteFallback } from "./model-route-fallback";
import { CODEX_MODEL_ID_PREFIX, classifyEncryptedArtifactRejection } from "@opengeni/codex";
import { XAI_SUBSCRIPTION_MODEL_ID_PREFIX } from "@opengeni/xai-subscription";
import {
  ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX,
  AntigravitySubscriptionReloginRequired,
} from "@opengeni/antigravity-subscription";

import { isClaudeCodeModelId } from "@opengeni/contracts/claude-subscription-model-ids";
import { claudeCodeFetch, claudeCodeProvider } from "./claude-code-engine";
import { CursorSubscriptionReloginRequired } from "./cursor-subscription";
import { AppendOnlyOpenAIResponsesModel } from "./append-only-responses-model";
import { recordModelPreparationMeasurement } from "./model-preparation-diagnostics";
import {
  chatStreamUsageObserver,
  reportFailedChatCompletion,
  reportUnsuccessfulResponse,
  responsesStreamUsageObserver,
} from "./unsuccessful-response-usage";
import { isModelPreempted, preemptedResponseDone } from "./model-preemption";
import { chatOutputTokensWithReasoning, modelUsageTokenCountOrNull } from "./usage-telemetry";
import {
  failedResponsesRefusal,
  ResponsesStreamingTerminalError,
  responsesStreamingTerminalError,
} from "./responses-terminal-error";
import { markProviderFailureBeforeOutput } from "./provider-quota";
import { markChatStreamError, providerInStreamError } from "./provider-stream-failure";
import { isLifecycleStreamEvent } from "./stream-lifecycle";
import { buildProviderClient } from "./model-provider-client";
import {
  CodexSubscriptionUnavailableError,
  IncompleteModelResponseError,
  UnknownModelFinishReasonError,
  XaiSubscriptionUnavailableError,
} from "./model-provider-errors";

function isUnknownFinishReason(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "unknown";
}

/** The stream unchanged, observed for usage the turn would never see. */
async function* usageObservedStream(
  stream: AsyncIterable<OpenAI.Responses.ResponseStreamEvent>,
  usage: ReturnType<typeof responsesStreamUsageObserver>,
): AsyncIterable<OpenAI.Responses.ResponseStreamEvent> {
  let failure: unknown;
  try {
    for await (const event of stream) {
      await usage.observe(event);
      yield event;
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await usage.end(failure);
  }
}

function chatCompletionFinishReason(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined;
  const choices = (value as { choices?: unknown }).choices;
  if (!Array.isArray(choices)) return undefined;
  const primary = choices.find(
    (choice) => choice && typeof choice === "object" && (choice as { index?: unknown }).index === 0,
  );
  return primary && typeof primary === "object"
    ? (primary as { finish_reason?: unknown }).finish_reason
    : undefined;
}

/**
 * The reasoning levels a model on a workspace's or organization's own
 * OpenAI-compatible endpoint declares. Its requests carry only one of them,
 * and no reasoning at all when it declares none: such an endpoint may refuse
 * a parameter its model does not take.
 */
export type DeclaredModelReasoning = {
  runnable: boolean;
  efforts: readonly ReasoningEffort[];
  defaultEffort: ReasoningEffort | null;
};

const EFFORT_RANK = new Map<string, number>(
  REASONING_EFFORT_LEVELS.map((level, index) => [level, index]),
);

/** The declared level to send for a requested one: itself, the nearest below, or the default. */
export function declaredReasoningEffort(
  declared: DeclaredModelReasoning,
  requested: ReasoningEffort,
): ReasoningEffort | null {
  if (!declared.runnable || declared.efforts.length === 0) return null;
  if (declared.efforts.includes(requested)) return requested;
  const ceiling = EFFORT_RANK.get(requested) ?? -1;
  const below = declared.efforts.filter((effort) => (EFFORT_RANK.get(effort) ?? 0) <= ceiling);
  return (
    below.at(-1) ??
    (declared.defaultEffort && declared.efforts.includes(declared.defaultEffort)
      ? declared.defaultEffort
      : declared.efforts[0]!)
  );
}

/** Keep a request's reasoning to what the model declares (see {@link DeclaredModelReasoning}). */
export function withDeclaredReasoning(
  request: ModelRequest,
  declared: DeclaredModelReasoning | undefined,
): ModelRequest {
  const reasoning = request.modelSettings?.reasoning;
  if (!declared || !reasoning) return request;
  const requested = reasoning.effort;
  const effort =
    typeof requested === "string" && EFFORT_RANK.has(requested)
      ? declaredReasoningEffort(declared, requested as ReasoningEffort)
      : null;
  if (effort === null) {
    const { reasoning: _reasoning, ...modelSettings } = request.modelSettings;
    return { ...request, modelSettings };
  }
  return effort === requested
    ? request
    : {
        ...request,
        modelSettings: { ...request.modelSettings, reasoning: { ...reasoning, effort } },
      };
}

function chatRequest(
  request: ModelRequest,
  modelId: string,
  declaredReasoning?: DeclaredModelReasoning,
  artifactScope?: string,
): ModelRequest {
  request = withDeclaredReasoning(request, declaredReasoning);
  const input =
    typeof request.input === "string"
      ? request.input
      : (projectHistoryForProvider(request.input, "chat", {
          hoistsSystemMessages: chatRouteHoistsSystemMessages(modelId),
          toolRouter: requestToolRouter(request.tools),
          ...(artifactScope !== undefined ? { artifactScope } : {}),
        }) as ModelRequest["input"]);
  return projectChatReasoning(
    projectChatToolImages(input === request.input ? request : { ...request, input }),
  );
}

/**
 * Opper returns the exact USD cost of each response as `usage.opper.cost.total`
 * (a JSON number). Convert it to the bounded decimal string the reported-cost
 * billing path accepts; anything else is ignored.
 */
export function opperReportedCostUsd(usage: unknown): string | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const opper = (usage as { opper?: unknown }).opper;
  const cost = opper && typeof opper === "object" ? (opper as { cost?: unknown }).cost : undefined;
  const total = cost && typeof cost === "object" ? (cost as { total?: unknown }).total : undefined;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0 || total >= 1_000_000) {
    return undefined;
  }
  // 12 fraction digits keep sub-micro precision without float noise.
  const fixed = total.toFixed(12).replace(/0+$/u, "").replace(/\.$/u, "");
  return fixed === "" ? "0" : fixed;
}

function withOpperReportedCost<T extends { providerData?: Record<string, any> | undefined }>(
  response: T,
  costUsd: string | undefined,
): T {
  if (costUsd === undefined) return response;
  const providerData = response.providerData ?? {};
  return {
    ...response,
    providerData: {
      ...providerData,
      provider_metadata: { ...providerData.provider_metadata, opper: { costUsd } },
    },
  };
}

function chatInputTokenDetails(usage: unknown): Record<string, unknown> | undefined {
  const raw = usage as
    | {
        prompt_tokens_details?: unknown;
        cache_read_input_tokens?: unknown;
        cache_creation_input_tokens?: unknown;
        prompt_cache_hit_tokens?: unknown;
      }
    | undefined;
  const reported =
    raw?.prompt_tokens_details &&
    typeof raw.prompt_tokens_details === "object" &&
    !Array.isArray(raw.prompt_tokens_details)
      ? (raw.prompt_tokens_details as Record<string, unknown>)
      : undefined;
  // Compatible servers that front Claude or DeepSeek can report cache reads
  // only in their native top-level fields (both counted inside prompt_tokens).
  const cacheRead = modelUsageTokenCountOrNull(
    raw?.cache_read_input_tokens ?? raw?.prompt_cache_hit_tokens,
  );
  const cacheWrite = modelUsageTokenCountOrNull(raw?.cache_creation_input_tokens);
  if (cacheRead === null && cacheWrite === null) return reported;
  const details: Record<string, unknown> = { ...reported };
  // A server that zero-fills the OpenAI field keeps its native count.
  const larger = (native: number | null, current: unknown) => {
    const known = modelUsageTokenCountOrNull(current);
    return native !== null && (known === null || native > known);
  };
  if (larger(cacheRead, details.cached_tokens)) details.cached_tokens = cacheRead;
  if (larger(cacheWrite, details.cache_write_tokens)) details.cache_write_tokens = cacheWrite;
  // The SDK projects only cached_tokens, dropping cache writes and other input
  // details. Keep the provider evidence separate from the SDK's numeric schema.
  return Object.keys(details).length > 0 ? details : reported;
}

function sdkChatInputTokenDetails(details: Record<string, unknown>): Record<string, number> {
  // Runner validates response_done before our telemetry normalizer sees it.
  // Missing/null/malformed details must not fail an otherwise successful turn.
  return Object.fromEntries(
    Object.entries(details).filter(
      (entry): entry is [string, number] => modelUsageTokenCountOrNull(entry[1]) !== null,
    ),
  );
}

/**
 * The model requests behind one answer of the local engine service. Each
 * re-sends the conversation, so the last entry is the chat's real size.
 */
function engineRequestEntries(usage: unknown) {
  const raw = (usage as { engine_requests?: unknown } | undefined)?.engine_requests;
  if (!Array.isArray(raw) || raw.length < 2) return undefined;
  return raw.map((entry: Record<string, unknown>) => {
    const inputTokens = modelUsageTokenCountOrNull(entry.prompt_tokens) ?? 0;
    const outputTokens = modelUsageTokenCountOrNull(entry.completion_tokens) ?? 0;
    return {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      inputTokensDetails: sdkChatInputTokenDetails(chatInputTokenDetails(entry) ?? {}),
      outputTokensDetails: {},
    };
  });
}

/** A Chat response reduced to its id and usage, in the shape a finished one reports them. */
function chatResponseWithUsage(id: string, usage: unknown): unknown {
  const inputTokensDetails = chatInputTokenDetails(usage);
  return withOpperReportedCost(
    {
      id,
      usage,
      ...(inputTokensDetails
        ? { providerData: { usage: { prompt_tokens_details: inputTokensDetails } } }
        : {}),
    },
    opperReportedCostUsd(usage),
  );
}

/**
 * A provider stream that failed with the provider's own in-stream error (see
 * providerInStreamError) after only lifecycle events (see
 * isLifecycleStreamEvent) failed before any output: mark that provider error
 * as evidence the provider refused the request (see
 * classifyProviderQuotaRefusal). Evidence only; the error is unchanged.
 */
function markIfFailedBeforeOutput(error: unknown, produced: boolean): void {
  if (produced) return;
  const own = providerInStreamError(error);
  if (own) markProviderFailureBeforeOutput(own);
}

/** Reject ambiguous completion before the SDK can commit output or execute tools. */
export class OpenGeniChatCompletionsModel extends OpenAIChatCompletionsModel {
  private readonly modelId: string;
  private readonly declaredReasoning: DeclaredModelReasoning | undefined;
  /**
   * The serving provider's id. Tool calls carrying that provider's own fields
   * record it, so only this provider receives those fields again.
   */
  private readonly artifactScope: string | undefined;

  constructor(
    client: ConstructorParameters<typeof OpenAIChatCompletionsModel>[0],
    model: ConstructorParameters<typeof OpenAIChatCompletionsModel>[1],
    declaredReasoning?: DeclaredModelReasoning,
    artifactScope?: string,
  ) {
    super(client, model);
    this.modelId = model;
    this.declaredReasoning = declaredReasoning;
    this.artifactScope = artifactScope;
  }

  private request(request: ModelRequest): ModelRequest {
    return chatRequest(request, this.modelId, this.declaredReasoning, this.artifactScope);
  }

  private withToolCallOrigins<T>(output: T[]): T[] {
    const scope = this.artifactScope;
    if (scope === undefined) return output;
    let changed = false;
    const tagged = output.map((item) => {
      const next = withToolCallArtifactOrigin(item, scope);
      changed ||= next !== item;
      return next;
    });
    return changed ? tagged : output;
  }

  override async getResponse(request: ModelRequest): Promise<ModelResponse> {
    const response = await super.getResponse(this.request(request));
    if (isUnknownFinishReason(chatCompletionFinishReason(response.providerData))) {
      await reportFailedChatCompletion(response.providerData, chatResponseWithUsage);
      throw new UnknownModelFinishReasonError();
    }
    const outputTokens = chatOutputTokensWithReasoning(response.providerData?.usage);
    if (outputTokens !== undefined) response.usage.outputTokens = outputTokens;
    const entries = engineRequestEntries(response.providerData?.usage);
    if (entries) {
      response.usage.requests = entries.length;
      response.usage.requestUsageEntries = entries;
    }
    const inputTokensDetails = chatInputTokenDetails(response.providerData?.usage);
    if (inputTokensDetails) {
      response.usage.inputTokensDetails = [sdkChatInputTokenDetails(inputTokensDetails)];
      // Telemetry reads this evidence; keep a native cache count the
      // provider reported outside prompt_tokens_details.
      if (response.providerData?.usage)
        response.providerData = {
          ...response.providerData,
          usage: { ...response.providerData.usage, prompt_tokens_details: inputTokensDetails },
        };
    }
    return withOpperReportedCost(
      {
        ...response,
        output: withChatReasoning(
          this.withToolCallOrigins(response.output),
          chatReasoning(primaryChatChoice(response.providerData)?.message),
          chatReasoningDetails(primaryChatChoice(response.providerData)?.message),
        ),
      },
      opperReportedCostUsd(response.providerData?.usage),
    );
  }

  override async *getStreamedResponse(request: ModelRequest): AsyncIterable<ResponseStreamEvent> {
    let produced = false;
    let ambiguous = false;
    let unidentifiedText = false;
    const usage = chatStreamUsageObserver({
      preempted: () => isModelPreempted(request.signal),
      response: chatResponseWithUsage,
    });
    try {
      for await (const event of this.checkedStream(request)) {
        produced ||= !isLifecycleStreamEvent(event);
        if (event.type === "model") usage.observe(event.event);
        else if (event.type === "response_done") usage.complete();
        else if (event.type === "output_text_delta") unidentifiedText ||= !event.itemId;
        yield event;
      }
    } catch (error) {
      ambiguous = error instanceof UnknownModelFinishReasonError;
      // Text shown without a response id cannot be told apart from a retry's
      // text: clients would join the two. Such a turn is not retried.
      if (!unidentifiedText) markChatStreamError(error);
      markIfFailedBeforeOutput(error, produced);
      throw error;
    } finally {
      await usage.end({ ambiguous });
    }
  }

  private async *checkedStream(request: ModelRequest): AsyncIterable<ResponseStreamEvent> {
    let finishReason: unknown;
    let reasoning: ChatReasoning | undefined;
    let reasoningDetails: Record<string, unknown>[] | undefined;
    let reportedCostUsd: string | undefined;
    let inputTokensDetails: Record<string, unknown> | undefined;
    let outputTokens: number | undefined;
    let entries: ReturnType<typeof engineRequestEntries>;
    for await (const event of super.getStreamedResponse(this.request(request))) {
      if (event.type === "model") {
        const rawUsage = (event.event as { usage?: unknown } | undefined)?.usage;
        // Mirror the SDK's last non-null usage snapshot, not a sum of chunks.
        if (rawUsage) {
          inputTokensDetails = chatInputTokenDetails(rawUsage);
          outputTokens = chatOutputTokensWithReasoning(rawUsage);
          entries = engineRequestEntries(rawUsage);
        }
        reportedCostUsd =
          opperReportedCostUsd((event.event as { usage?: unknown } | undefined)?.usage) ??
          reportedCostUsd;
        const observed = chatCompletionFinishReason(event.event);
        if (observed !== undefined && observed !== null) {
          finishReason = observed;
        }
        const delta = chatReasoning(primaryChatChoice(event.event)?.delta);
        const details = chatReasoningDetails(primaryChatChoice(event.event)?.delta);
        if (details) appendChatReasoningDetails((reasoningDetails ??= []), details);
        if (delta)
          reasoning = {
            field: delta.field,
            text: (reasoning?.text ?? "") + delta.text,
          };
      }
      if (event.type === "response_done") {
        // OpenAI may swallow AbortError and let the SDK synthesize completion.
        // Intentional cancellation retains its caller-owned reason, not a
        // misleading provider failure (the Runner handles AbortError itself).
        request.signal?.throwIfAborted();
        // The SDK emits response_done even when the iterator simply ends.
        // Require the primary choice's terminal evidence before releasing
        // assembled tool calls or treating partial text as a complete answer.
        if (typeof finishReason !== "string" || !finishReason.trim()) {
          throw new IncompleteModelResponseError();
        }
        if (isUnknownFinishReason(finishReason)) throw new UnknownModelFinishReasonError();
      }
      // An output-limit stop carries the Responses `incomplete` shape, as the
      // Claude adapter's does, so the run can tell it from a finished response.
      const outputLimited = finishReason === "length";
      yield event.type === "response_done"
        ? {
            ...event,
            response: withOpperReportedCost<typeof event.response>(
              {
                ...event.response,
                ...(inputTokensDetails || outputTokens !== undefined
                  ? {
                      usage: {
                        ...event.response.usage,
                        ...(outputTokens === undefined ? {} : { outputTokens }),
                        ...(entries
                          ? { requests: entries.length, requestUsageEntries: entries }
                          : {}),
                        ...(inputTokensDetails
                          ? { inputTokensDetails: sdkChatInputTokenDetails(inputTokensDetails) }
                          : {}),
                      },
                    }
                  : {}),
                providerData: {
                  ...event.response.providerData,
                  // The primary choice's finish reason, which the non-streaming
                  // response carries in its choices. A caller that accepts only
                  // a finished answer (the compaction checkpoint) reads it here.
                  finish_reason: finishReason,
                  // Match non-streaming Chat's providerData.usage evidence so
                  // telemetry retains invalid-field diagnostics and unknowns
                  // rather than mistaking SDK sanitization for provider zero.
                  ...(inputTokensDetails
                    ? { usage: { prompt_tokens_details: inputTokensDetails } }
                    : {}),
                  ...(outputLimited
                    ? {
                        status: "incomplete",
                        incomplete_details: { reason: "max_output_tokens" },
                      }
                    : {}),
                },
                output: withChatReasoning(
                  this.withToolCallOrigins(event.response.output),
                  reasoning,
                  reasoningDetails,
                ),
              },
              reportedCostUsd,
            ),
          }
        : event;
    }
  }
}

function hasNativeOpaqueReasoning(item: unknown): item is Record<string, unknown> {
  if (!item || typeof item !== "object") return false;
  const record = item as Record<string, unknown>;
  if (record.type !== "reasoning") return false;
  const metadata =
    record.providerData && typeof record.providerData === "object"
      ? (record.providerData as Record<string, unknown>)
      : undefined;
  return [
    record.encrypted_content,
    record.encryptedContent,
    metadata?.encrypted_content,
    metadata?.encryptedContent,
  ].some((value) => typeof value === "string" && value.length > 0);
}

export class OpenGeniResponsesModel extends AppendOnlyOpenAIResponsesModel {
  /** Opaque reasoning the last built request sent natively to this provider. */
  private lastNativeOpaqueArtifacts: Record<string, unknown>[] = [];
  /** See responsesRouteHoistsSystemMessages. */
  private readonly hoistsSystemMessages: boolean;

  constructor(
    client: OpenAI,
    model: string,
    protected readonly provider: ResolvedModelProvider,
    private readonly declaredReasoning?: DeclaredModelReasoning,
  ) {
    super(client, model);
    this.hoistsSystemMessages = responsesRouteHoistsSystemMessages(provider.kind, model);
  }

  /**
   * Opaque reasoning can be decrypted only by the provider that issued it.
   * Record that provider on each such output item so a later request to any
   * other provider replays it as readable text (see projectHistoryForProvider).
   */
  private withArtifactOrigins<T extends { output: unknown[] }>(response: T): T {
    let changed = false;
    const output = response.output.map((item) => {
      const tagged = withArtifactOrigin(item, this.provider.id);
      changed ||= tagged !== item;
      return tagged;
    });
    return changed ? { ...response, output } : response;
  }

  /**
   * A provider refused ciphertext the request carried (for example opaque
   * reasoning another provider issued before origins were recorded). Remember
   * those items as unreadable for this provider so the retry, and every later
   * request in this process, sends their readable text instead. Codex has its
   * own account-aware recovery and keeps it.
   */
  private refusedNativeArtifacts(error: unknown): boolean {
    if (this.provider.kind === "codex-subscription") return false;
    if (!classifyEncryptedArtifactRejection(error)) return false;
    const sent = this.lastNativeOpaqueArtifacts;
    if (sent.length === 0) return false;
    rememberRefusedOpaqueReasoning(this.provider.id, sent.map(opaqueReasoningFingerprint));
    this.lastNativeOpaqueArtifacts = [];
    return true;
  }

  override async getResponse(request: ModelRequest): Promise<ModelResponse> {
    let response: ModelResponse;
    try {
      response = await super.getResponse(request);
    } catch (error) {
      if (!this.refusedNativeArtifacts(error)) throw error;
      response = await super.getResponse(request);
    }
    return this.withArtifactOrigins(response);
  }

  override async *getStreamedResponse(request: ModelRequest): AsyncIterable<ResponseStreamEvent> {
    for (let attempt = 0; ; attempt += 1) {
      let started = false;
      let produced = false;
      try {
        for await (const event of this.preemptibleStream(request)) {
          started = true;
          produced ||= !isLifecycleStreamEvent(event);
          if (event.type !== "response_done") {
            yield event;
            continue;
          }
          const response = this.withArtifactOrigins(event.response);
          yield response === event.response ? event : { ...event, response };
        }
        return;
      } catch (error) {
        markIfFailedBeforeOutput(error, produced);
        // Only a request refused before any output is resent.
        if (started || attempt > 0 || !this.refusedNativeArtifacts(error)) throw error;
      }
    }
  }

  /**
   * A Steer can cut the stream short (see streamWithPreemption). End it with
   * the assistant messages the provider already marked done
   * (`response.output_item.done`) instead of failing the request. Usage is
   * unknown: Responses reports it only on the terminal event.
   */
  private async *preemptibleStream(request: ModelRequest): AsyncIterable<ResponseStreamEvent> {
    let responseId: string | undefined;
    const completed: unknown[] = [];
    try {
      for await (const event of super.getStreamedResponse(request)) {
        if (event.type === "model") {
          const raw = event.event as {
            type?: unknown;
            item?: unknown;
            response?: { id?: unknown };
          };
          if (raw?.type === "response.created" && typeof raw.response?.id === "string")
            responseId = raw.response.id;
          if (raw?.type === "response.output_item.done" && raw.item) completed.push(raw.item);
        }
        yield event;
      }
    } catch (error) {
      if (!isModelPreempted(request.signal)) throw error;
      // Completed wire message items already have the SDK message shape that
      // preemptedResponseDone keeps (role, status, output_text parts, phase).
      yield preemptedResponseDone({ id: responseId, output: completed });
    }
  }

  protected override _fetchResponse(
    request: ModelRequest,
    stream: false,
  ): Promise<OpenAI.Responses.Response>;
  protected _fetchResponse(
    request: ModelRequest,
    stream: true,
  ): Promise<AsyncIterable<OpenAI.Responses.ResponseStreamEvent>>;
  protected async _fetchResponse(
    request: ModelRequest,
    stream: boolean,
  ): Promise<OpenAI.Responses.Response | AsyncIterable<OpenAI.Responses.ResponseStreamEvent>> {
    if (!stream || !this.ownsResponsesTerminalClassification()) {
      // Subscription transports retain the SDK's request-id and error handling.
      if (stream) {
        // The SDK's declarations type only the non-streaming overload.
        const events = (await super._fetchResponse(
          request,
          stream as false,
        )) as unknown as AsyncIterable<OpenAI.Responses.ResponseStreamEvent>;
        return usageObservedStream(events, this.streamUsageObserver(request));
      }
      // The SDK rejects a failed or incomplete response after this returns.
      const response = await super._fetchResponse(request, false);
      await reportUnsuccessfulResponse(response);
      // Except an exhaustion refusal, thrown with its provider code as the
      // streamed path throws it, so both reach the route fallback alike.
      const refusal = this.ownsResponsesTerminalClassification()
        ? failedResponsesRefusal(response)
        : null;
      if (refusal) throw refusal;
      return response;
    }
    // Reuse the SDK's full request conversion, but retain its HTTP receipt
    // before the SDK's stream wrapper discards the response headers.
    const built = this._buildResponsesCreateRequest(request, true);
    const internal = (request as ModelRequest & { _internal?: { runnerManagedRetry?: boolean } })
      ._internal;
    const pending = this._client.responses.create(
      built.requestData as OpenAI.Responses.ResponseCreateParamsStreaming,
      {
        headers: built.sdkRequestHeaders,
        signal: built.signal,
        ...(built.transportExtraQuery ? { query: built.transportExtraQuery } : {}),
        ...(internal?.runnerManagedRetry === true ? { maxRetries: 0 } : {}),
      },
    );
    if (typeof pending.withResponse !== "function") {
      // The SDK also permits custom clients returning only the stream promise.
      // Such clients cannot supply HTTP evidence, but must remain usable.
      return this.classifiedResponseStream(
        await pending,
        new Headers(),
        null,
        this.streamUsageObserver(request),
        request.signal,
      );
    }
    const receipt = await pending.withResponse();
    return this.classifiedResponseStream(
      receipt.data,
      receipt.response.headers,
      receipt.request_id,
      this.streamUsageObserver(request),
      request.signal,
    );
  }

  /**
   * Usage the provider bills for this accepted request that the turn would
   * never see (see responsesStreamUsageObserver). Created in the request's
   * async context; a Steer's preemption ends with its own response.
   */
  private streamUsageObserver(request: ModelRequest) {
    return responsesStreamUsageObserver(() => isModelPreempted(request.signal));
  }

  private async *classifiedResponseStream(
    stream: AsyncIterable<OpenAI.Responses.ResponseStreamEvent>,
    headers: Headers,
    requestId: string | null,
    usage: ReturnType<typeof responsesStreamUsageObserver>,
    signal: AbortSignal | undefined,
  ): AsyncIterable<OpenAI.Responses.ResponseStreamEvent> {
    let completed = false;
    try {
      for await (const event of stream) {
        // The provider bills a failed or incomplete response's reported
        // usage; report it before either throw below or the SDK's discards it.
        await usage.observe(event);
        const failure = responsesStreamingTerminalError(event, headers);
        if (failure) throw failure;
        // response.done is supported by the pinned terminal reducer but absent
        // from the OpenAI wire declaration.
        const eventType: string = event.type;
        const completes = eventType === "response.completed" || eventType === "response.done";
        completed ||= completes;
        if (
          requestId &&
          completes &&
          "response" in event &&
          event.response &&
          !("_request_id" in event.response)
        ) {
          // Match the SDK's successful-terminal request-id attachment without
          // making transport metadata enumerable in provider/model data.
          try {
            Object.defineProperty(event.response, "_request_id", {
              value: requestId,
              enumerable: false,
            });
          } catch {
            // Frozen custom response objects remain usable, as in the SDK.
          }
        }
        yield event;
      }
      // The OpenAI SDK ends the stream quietly when the request is cancelled;
      // the caller's own reason then decides what happens.
      if (!completed && !signal?.aborted) throw new IncompleteModelResponseError();
    } catch (error) {
      // The OpenAI parser can throw a top-level `error` before yielding it.
      // Convert inside the stream, before the Agents SDK's span error handler,
      // so even enabled model tracing receives only the structural message.
      if (error instanceof APIError && error.status === undefined && error.error) {
        throw new ResponsesStreamingTerminalError("response.error", error.error, headers);
      }
      throw error;
    } finally {
      // Ended without a terminal carrying usage: the provider still bills it.
      await usage.end();
    }
  }

  private ownsResponsesTerminalClassification(): boolean {
    return this.provider.kind !== "codex-subscription" && this.provider.kind !== "xai-subscription";
  }

  protected override _buildResponsesCreateRequest(request: ModelRequest, stream: boolean) {
    const startedAt = performance.now();
    let outcome: "completed" | "failed" = "completed";
    try {
      request = withDeclaredReasoning(request, this.declaredReasoning);
      const scope = this.provider.id;
      const isRejectedArtifact = rejectedOpaqueReasoningFilter(scope);
      const input =
        typeof request.input === "string"
          ? request.input
          : (projectHistoryForProvider(request.input, "responses", {
              declaresAdditionalTools: responsesRouteDeclaresAdditionalTools(this.provider.kind),
              ...(this.hoistsSystemMessages ? { runtimeNoticesAsMachineInput: true } : {}),
              toolRouter: requestToolRouter(request.tools),
              artifactScope: scope,
              ...(isRejectedArtifact ? { isRejectedArtifact } : {}),
            }) as ModelRequest["input"]);
      this.lastNativeOpaqueArtifacts =
        typeof input === "string" ? [] : (input as unknown[]).filter(hasNativeOpaqueReasoning);
      return super._buildResponsesCreateRequest(
        input === request.input ? request : { ...request, input },
        stream,
      );
    } catch (error) {
      outcome = "failed";
      throw error;
    } finally {
      recordModelPreparationMeasurement({
        phase: "responses_request_build",
        outcome,
        durationSeconds: (performance.now() - startedAt) / 1_000,
        count: typeof request.input === "string" ? 1 : request.input.length,
      });
    }
  }
}

/** Bind a model id to the provider's declared wire API and owned client. */
export function buildModelInstance(
  provider: ResolvedModelProvider,
  client: OpenAI,
  modelId: string,
  residency: InferenceResidencyRequirement | null = null,
  declaredReasoning?: DeclaredModelReasoning,
  /** The configured model's resolved Claude profile (a live definition's, else compiled). */
  claudeProfile?: ClaudeNativeModelProfile,
): Model {
  if (provider.api === "anthropic-messages")
    return new AnthropicMessagesModel(
      provider,
      modelId,
      instrumentedModelFetch(provider.id, anthropicMessagesFetch(provider), false, residency),
      claudeProfile,
    );
  return provider.api === "chat"
    ? new OpenGeniChatCompletionsModel(client, modelId, declaredReasoning, provider.id)
    : new OpenGeniResponsesModel(client, modelId, provider, declaredReasoning);
}

/**
 * A workspace's or organization's own OpenAI-compatible endpoint, and Bedrock's
 * Chat Completions route, send only the reasoning their model declares.
 */
function declaredReasoningFor(
  provider: ResolvedModelProvider,
  configured: ConfiguredModel,
): DeclaredModelReasoning | undefined {
  return providerSendsDeclaredReasoning(provider) ? configured.capabilities.reasoning : undefined;
}

/**
 * Resolved per-turn model routing: the provider that serves `modelId`, its
 * (cached) OpenAI client, the provider-bound `Model` instance, and the
 * configured-model shape (label/api/contextWindow/reasoningEffort/hostedWebSearch).
 * Returns null when the model is not in the registry — the caller then falls
 * back to the legacy global-client path (settings.openaiModel + the default
 * client configured by configureOpenAI), preserved byte-for-byte.
 */
export function resolveTurnModel(
  settings: Settings,
  modelId: string,
): {
  provider: ResolvedModelProvider;
  client: OpenAI;
  model: Model;
  configured: ConfiguredModel;
} | null {
  const resolved = resolveModelProvider(settings, modelId);
  if (!resolved) {
    // EU-only inference has no unlisted-model fallback: the legacy global
    // client is not an EU route.
    if (settings.requiredModelGeography === "eu") {
      throw new InferenceRegionRestrictedError(modelId);
    }
    return null;
  }
  // The live residency record decides, on every resolution.
  if (!modelRouteMeetsResidencyRequirement(settings, resolved.model.residency)) {
    throw new InferenceRegionRestrictedError(modelId);
  }
  if (isClaudeCodeModelId(resolved.model.id)) {
    const provider = claudeCodeProvider(resolved.provider, settings);
    // Only the agent's own requests run in Claude Code. Titles and summaries are
    // built from `provider` and go straight to Claude on the same account.
    return {
      provider: resolved.provider,
      client: buildProviderClient(resolved.provider, settings),
      model: new AnthropicMessagesModel(
        provider,
        resolved.model.upstreamModelId,
        instrumentedModelFetch(
          provider.id,
          claudeCodeFetch(settings),
          false,
          inferenceResidencyRequirement(settings),
        ),
        resolved.model.claudeProfile,
      ),
      configured: resolved.model,
    };
  }
  const client = buildProviderClient(resolved.provider, settings);
  return {
    provider: resolved.provider,
    client,
    model: buildModelInstance(
      resolved.provider,
      client,
      resolved.model.upstreamModelId,
      inferenceResidencyRequirement(settings),
      declaredReasoningFor(resolved.provider, resolved.model),
      resolved.model.claudeProfile,
    ),
    configured: resolved.model,
  };
}

/**
 * Routes a model *name* to its provider-bound Model (Fireworks chat model for a
 * registry model id, the built-in OpenAI/Azure responses model otherwise) via
 * `resolveTurnModel`. This is the load-bearing piece for the sandbox path:
 * passing a Model *instance* as `agent.model` only survives the in-process
 * (`sandboxBackend: "none"`) run — on the SandboxAgent/Modal path the instance
 * is dropped and the model *name* is re-resolved through the run's
 * `modelProvider` (or the global default). Without this router that re-resolution
 * hits the default client (e.g. Azure) and a registry model 404s
 * ("deployment does not exist"); with it the name resolves back to the right
 * provider. Installed both as the run-scoped `Runner.config.modelProvider` (every
 * run in runAgentStream goes through `runScopedRunner(settings, agent)`, built from the
 * per-turn settings) and as the process default (see configureOpenAI). The
 * run-scoped instance is the load-bearing one: a `Runner` resolves string model
 * names against ITS OWN modelProvider, not the lazy global default, so each
 * concurrent turn routes codex/registry names against its own settings and a
 * foreign turn's setDefaultModelProvider can never clobber this turn's routing.
 * The process default remains only as a boot-time fallback. Falls back to the
 * SDK default provider for a model that is in no provider's allow-list.
 */
export class MultiProviderModelProvider implements ModelProvider {
  // Per-run only: preserve Claude prompt/request lineage across tool iterations.
  private readonly anthropicModels = new Map<string, Model>();
  constructor(
    private readonly settings: Settings,
    /**
     * The turn's route fallback: the chosen model's name resolves to its
     * route's model wrapped so that an exhausted route's request moves to
     * the next route (see `model-route-fallback.ts`).
     */
    private readonly routeFallback?: ModelRouteFallback | null,
  ) {}

  async getModel(modelName?: string): Promise<Model> {
    const binding = this.resolveBinding(modelName);
    const model = this.modelOf(binding);
    const fallback = this.routeFallback;
    if (
      !fallback ||
      binding.provider.id !== fallback.primary.providerId ||
      binding.modelId !== fallback.primary.upstreamModelId
    ) {
      return model;
    }
    return new RouteFallbackModel(
      fallback,
      model,
      async (route) => {
        const routeBinding = this.resolveBinding(route.productModelId);
        // Never send a fallback request anywhere but the route it names.
        if (
          routeBinding.provider.id !== route.providerId ||
          routeBinding.modelId !== route.upstreamModelId
        ) {
          throw new Error(`The fallback route for ${route.productModelId} is unavailable`);
        }
        return this.modelOf(routeBinding);
      },
      modelRouteReporter,
    );
  }

  private modelOf(binding: ModelProviderBinding): Model {
    if (binding.provider.api !== "anthropic-messages") return binding.model;
    const engine = binding.claudeCode ? "claude-code" : "";
    const key = `${binding.provider.id}/${binding.provider.baseUrl ?? ""}/${engine}/${binding.modelId}`;
    const cached = this.anthropicModels.get(key);
    if (cached) return cached;
    this.anthropicModels.set(key, binding.model);
    return binding.model;
  }

  /**
   * The provider, owned client, and upstream model id that `getModel` binds.
   * Standalone requests outside an agent run (the session-title sidecar) use
   * this to call the provider directly instead of the runner-facing
   * `Model.getResponse()`, which requires an active trace.
   */
  resolveBinding(requestedModel?: string): ModelProviderBinding {
    // An omitted name is the deployment default, routed and guarded like any other.
    const modelName = requestedModel || this.settings.openaiModel;
    if (modelName) {
      const resolved = resolveTurnModel(
        settingsForRunScopedModelResolution(this.settings, modelName),
        modelName,
      );
      if (
        modelName.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX) &&
        (!this.settings.antigravitySubscriptionEnabled ||
          resolved?.provider.kind !== "antigravity-subscription")
      ) {
        throw new AntigravitySubscriptionReloginRequired(
          "Google Antigravity is unavailable for this account or model. Check your subscription in Models.",
        );
      }
      if (
        modelName.startsWith("cursor/") &&
        (!this.settings.cursorSubscriptionEnabled ||
          resolved?.provider.kind !== "cursor-subscription")
      )
        throw new CursorSubscriptionReloginRequired(
          "Cursor is unavailable for this account or model. Check your subscription in Models.",
        );
      if (resolved) {
        // Fail-loud floor (defense in depth): a `codex/<slug>` id must only ever
        // resolve through the synthetic codex-subscription provider (which installs
        // fetch: codexSubscriptionFetch + the per-workspace bearer). If a future
        // settings path re-introduces a built-in/registry shadow that binds a
        // `codex/` id to any other provider kind, that would silently ship the id
        // to Azure/OpenAI as a deployment name (DeploymentNotFound 404). Refuse it
        // here so codex can never reach a non-codex client on ANY backend; the
        // primary fix (config configuredModels) keeps this a no-op in practice.
        if (
          modelName.startsWith(CODEX_MODEL_ID_PREFIX) &&
          resolved.provider.kind !== "codex-subscription"
        ) {
          throw new CodexSubscriptionUnavailableError(modelName);
        }
        if (
          modelName.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX) &&
          resolved.provider.kind !== "xai-subscription"
        ) {
          throw new XaiSubscriptionUnavailableError(modelName);
        }
        // A `bedrock/` model never runs on the built-in OpenAI or Azure client.
        if (modelName.startsWith(BEDROCK_MODEL_ID_PREFIX) && resolved.provider.builtin) {
          throw new Error(`Amazon Bedrock is not available for ${modelName}`);
        }
        return {
          provider: resolved.provider,
          client: resolved.client,
          model: resolved.model,
          modelId: resolved.configured.upstreamModelId,
          residency: resolved.configured.residency,
          ...(isClaudeCodeModelId(resolved.configured.id) ? { claudeCode: true } : {}),
          ...(resolved.configured.claudeProfile
            ? { claudeProfile: resolved.configured.claudeProfile }
            : {}),
        };
      }
      // A `codex/<slug>` id only resolves when the per-workspace worker overlay
      // (settingsWithCodexCredential) has injected the synthetic codex-subscription
      // provider — which it does ONLY for a workspace with an *active* connected
      // Codex subscription. If it did not resolve, the subscription is not
      // connected for this workspace, so the codex provider is absent. Falling
      // through to the built-in Responses fallback below would ship `codex/<slug>` to
      // the global default (Azure) client as a deployment name and surface a
      // misleading "DeploymentNotFound" 404. Throw a clear, user-actionable error
      // instead; it propagates through the worker's agentRunFailurePayload as the
      // turn.failed message the session UI shows. Mirrors the codex-prefix
      // awareness of assertConfiguredModel at apps/api/src/domain/sessions.ts.
      if (modelName.startsWith(CODEX_MODEL_ID_PREFIX)) {
        throw new CodexSubscriptionUnavailableError(modelName);
      }
      if (modelName.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX)) {
        throw new XaiSubscriptionUnavailableError(modelName);
      }
      // Bedrock is off or no longer offers the model: never fall back to the
      // default provider, which would send the prompt to another host.
      if (modelName.startsWith(BEDROCK_MODEL_ID_PREFIX)) {
        throw new Error(`Amazon Bedrock is not available for ${modelName}`);
      }
      // The free OpenRouter model was removed: its id is not an OpenAI model
      // or an Azure deployment.
      if (isRemovedOpenRouterModelId(this.settings, modelName)) {
        throw new TurnExecutionPolicyModelUnavailableError(
          "The selected model is no longer available",
          modelName,
        );
      }
    }
    if (
      modelName &&
      (isDirectModelId(modelName) || organizationCompatibleConnectionIdOf(modelName) !== null)
    ) {
      throw new Error("The selected model connection is unavailable");
    }
    // Preserve the legacy unlisted-model fallback, but bind it through the same
    // typed request-policy model as every configured Responses call. This keeps
    // Azure wire normalization at the object stage instead of reintroducing a
    // JSON parse/stringify transport wrapper on the fallback path.
    const builtin = configuredProviders(this.settings)[0];
    if (!builtin) throw new Error("Built-in model provider is unavailable");
    const modelId = modelName;
    const residency = builtinModelResidency(this.settings, modelId);
    if (!modelRouteMeetsResidencyRequirement(this.settings, residency)) {
      throw new InferenceRegionRestrictedError(modelId);
    }
    const client = buildProviderClient(builtin, this.settings);
    return {
      provider: builtin,
      client,
      model: new OpenGeniResponsesModel(client, modelId, builtin),
      modelId,
      residency,
    };
  }
}

export type ModelProviderBinding = {
  provider: ResolvedModelProvider;
  client: OpenAI;
  model: Model;
  /** The id sent on the provider wire (the upstream id for a registry model). */
  modelId: string;
  /** The residency record of the route that serves the binding (never from a name). */
  residency: ConfiguredModel["residency"];
  /** The resolved Claude profile of the bound model, when it has one. */
  claudeProfile?: ClaudeNativeModelProfile;
  /** `model` runs in Claude Code; `provider` and `client` still reach Claude directly. */
  claudeCode?: boolean;
};

function settingsForRunScopedModelResolution(settings: Settings, modelName: string): Settings {
  if (modelName !== settings.openaiModel) {
    return settings;
  }
  const builtinAllowed = splitOpenaiAllowedModels(settings.openaiAllowedModels);
  const fallbackBuiltin = builtinAllowed.find((id) => id !== modelName);
  if (!fallbackBuiltin) {
    return settings;
  }
  // The worker sets runSettings.openaiModel to the turn's model. For namespaced
  // registry ids configuredModels filters the built-in entry out, but a unique
  // bare registry id would otherwise be claimed by the built-in only because of
  // that per-turn override. Resolve the run-scoped router against the deployment
  // allow-list head instead; real built-in models stay in the allow-list.
  return builtinAllowed.includes(modelName)
    ? settings
    : { ...settings, openaiModel: fallbackBuiltin };
}

function splitOpenaiAllowedModels(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}
