import type OpenAI from "openai";
import type { AgentInputItem, Model, ModelRequest, ModelResponse } from "@openai/agents";
import {
  type ClaudeNativeModelProfile,
  type ModelProviderApi,
  type ResolvedModelProvider,
  type Settings,
  configuredProviders,
} from "@opengeni/config";
import { anthropicCompactionRequest } from "../anthropic-compaction";
import { AnthropicMessagesModel } from "../anthropic-messages";
import { chatCompactionRequest } from "../chat-compaction";
import { CompactionProviderResponseError, EmptyCompactionSummaryError } from "./errors";
import { compactionSummaryOutputTokens } from "./constants";
import { renderCompactionPromptInputForChat } from "./prompt-input";
import { truncateCompactionSummary } from "./summary";
import { inferenceResidencyRequirement } from "../inference-residency";
import { IncompleteModelResponseError, buildOpenAIClientFromSettings } from "../model-provider";
import { anthropicMessagesFetch, instrumentedModelFetch } from "../model-provider-client";
import { type ModelResponseUsage, modelResponseUsageFromResponse } from "../run-events";
import {
  compactionProviderFailureDiagnostics,
  compactionResponseCalledTool,
  compactionResponseDiagnostics,
  extractResponseOutputText,
  isFailedCompactionProviderResponse,
} from "./failure-diagnostics";
import { detachCompactionResponseItemIdentity } from "./remote-compaction";
import { CompactionResponsesModel } from "./responses-model";
import { collectStreamedResponse } from "./streamed-response";

type SummarizeForCompactionBaseOptions = {
  client?: OpenAI;
  provider?: ResolvedModelProvider;
  maxOutputTokens?: number;
  model?: string;
  /** The model's resolved Claude profile (a live definition's); omitted: the compiled one. */
  claudeProfile?: ClaudeNativeModelProfile;
  promptCacheKey?: string;
  systemInstructions?: string;
  signal?: AbortSignal;
  /**
   * The provider answered a checkpoint request. One checkpoint can take more
   * than one: a question asked again with tools disabled, or a long transcript
   * read in parts. No answer enters history before the last one, so this is
   * where the caller learns that the next request may follow.
   */
  onAnswer?: () => void;
  onUsage?: (usage: ModelResponseUsage) => void | Promise<void>;
};

type PreparedCompactionPrefix = Omit<ModelRequest, "input">;

/**
 * Options for {@link summarizeForCompaction}. A Chat Completions checkpoint on
 * the agent's prepared prefix also needs `routeModel`, the Model the turn's
 * ordinary requests use on this route: the checkpoint is sent through it, so
 * it serializes exactly as the ordinary requests do. Responses and Anthropic
 * Messages build their prepared checkpoint without it.
 */
export type SummarizeForCompactionRouteOptions =
  | {
      api?: Exclude<ModelProviderApi, "chat">;
      preparedRequest?: PreparedCompactionPrefix;
      routeModel?: Model;
    }
  | { api: "chat"; preparedRequest?: undefined; routeModel?: Model }
  | { api: "chat"; preparedRequest: PreparedCompactionPrefix; routeModel: Model };

export type SummarizeForCompactionOptions = SummarizeForCompactionBaseOptions &
  SummarizeForCompactionRouteOptions;

/**
 * Run the compaction summarizer as one plain, tool-less model call against the
 * resolved provider. `input` is the active history plus
 * Codex's checkpoint prompt. Provider failures propagate to the compaction
 * lifecycle; there is no non-model fallback that silently discards history.
 * It is a single summary call: prepared Responses requests retain tool schemas
 * and provider settings for the existing prefix, but tool selection is disabled
 * and no tool execution loop or inline provider compaction runs.
 * With a prepared request, every wire API summarizes on the agent's prepared
 * prefix (Chat Completions through `routeModel`, the route's own chat model).
 *
 * Provider-aware: the summary always runs on the SAME provider that serves the
 * turn (registry providers can't summarize through OpenAI/Azure, and vice
 * versa). `api: "chat"` providers (Fireworks) speak /v1/chat/completions, where
 * the summary is choices[0].message.content; `api: "responses"` (the default,
 * built-in OpenAI/Azure) speaks /v1/responses as before. When no client/api is
 * supplied it uses the built-in OpenAI/Azure Responses path. Responses requests
 * use store:false, Azure included.
 */
export async function summarizeForCompaction(
  settings: Settings,
  input: Array<Record<string, unknown>>,
  options: SummarizeForCompactionOptions = {},
): Promise<string> {
  const client = options.client ?? buildOpenAIClientFromSettings(settings);
  const api = options.api ?? "responses";
  const model = options.model ?? settings.openaiModel;
  const provider = options.provider ?? configuredProviders(settings)[0];
  if (!provider) throw new Error("Built-in model provider is unavailable");
  const azureResponses = provider.wireProfile === "azure-openai";
  const maxTokens =
    options.maxOutputTokens ?? compactionSummaryOutputTokens(settings.contextWindowTokens);
  // Set when an endpoint refused the output cap and the summary was requested
  // without one; the summary is then held to the cap here instead.
  let outputCapDropped = false;
  if (api === "chat" && options.preparedRequest) {
    if (!options.routeModel) {
      // The options type requires it; a caller that bypassed the type gets a
      // classified checkpoint failure, never a turn-ending plain error.
      throw new CompactionProviderResponseError({
        stage: "chat_completion",
        reason: "missing_route_model",
      });
    }
    return await summarizeOnPreparedChatPrefix(input, {
      preparedRequest: options.preparedRequest,
      routeModel: options.routeModel,
      maxOutputTokens: maxTokens,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onAnswer ? { onAnswer: options.onAnswer } : {}),
      ...(options.onUsage ? { onUsage: options.onUsage } : {}),
    });
  }
  if (api === "chat") {
    const transcript = renderCompactionPromptInputForChat(input);
    const requestCompletion = (outputCap: boolean) => {
      if (!outputCap) outputCapDropped = true;
      return sendCompactionRequest(() =>
        client.chat.completions.create(
          {
            model,
            ...(outputCap ? { max_tokens: maxTokens } : {}),
            messages: [
              ...(options.systemInstructions
                ? [{ role: "system" as const, content: options.systemInstructions }]
                : []),
              { role: "user", content: transcript },
            ],
            ...(options.promptCacheKey ? { prompt_cache_key: options.promptCacheKey } : {}),
          } as any,
          options.signal ? { signal: options.signal } : undefined,
        ),
      );
    };
    const completion = await withCompactionOutputCapRetry(provider, requestCompletion);
    options.onAnswer?.();
    const usage = modelResponseUsageFromResponse(completion);
    if (usage) {
      await options.onUsage?.(usage);
    }
    const choice = (
      completion as {
        choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }>;
      }
    ).choices?.[0];
    if (choice?.finish_reason !== "stop") {
      throw new EmptyCompactionSummaryError({
        stage: "chat_completion",
        reason: "non_stop_finish",
        finishReason: ["length", "content_filter", "tool_calls", "function_call"].includes(
          String(choice?.finish_reason),
        )
          ? choice?.finish_reason
          : "unknown",
      });
    }
    const text = choice.message?.content;
    const summary = typeof text === "string" ? text.trim() : "";
    if (!summary) {
      throw new EmptyCompactionSummaryError(compactionResponseDiagnostics(completion, summary));
    }
    return outputCapDropped ? truncateCompactionSummary(summary, maxTokens) : summary;
  }
  // Use the same SDK Responses adapter as the real agent call. It converts the
  // structured AgentInputItems (callId/providerData/etc.) to provider wire
  // items without flattening tool history into a fake user transcript.
  // The captured inference signal may have been aborted when its stream
  // stopped. Compaction must use the still-active turn signal instead.
  const preparedPrefix = options.preparedRequest
    ? (({ signal: _priorSignal, ...prefix }) => prefix)(options.preparedRequest)
    : null;
  const { store: _priorStore, ...preparedModelSettings } = preparedPrefix?.modelSettings ?? {};
  const request: ModelRequest = preparedPrefix
    ? {
        ...preparedPrefix,
        // The history copy is still portable: dependent stored response ids are
        // removed, and the final checkpoint instruction is appended by the caller.
        input: input.map(detachCompactionResponseItemIdentity) as AgentInputItem[],
        modelSettings: {
          ...preparedModelSettings,
          maxTokens,
          // Retain schemas for the warm prefix without letting the checkpoint
          // model select or execute a tool (including a historical Azure tool).
          toolChoice: "none",
          // Override any inherited value: the summary is never read back.
          store: false,
        },
        outputType: "text",
        tracing: false,
        ...(options.signal ? { signal: options.signal } : {}),
      }
    : {
        systemInstructions: options.systemInstructions ?? "",
        input: input.map(detachCompactionResponseItemIdentity) as AgentInputItem[],
        modelSettings: {
          maxTokens,
          // Azure can select a historical tool despite empty schemas. Keep this
          // verified policy off subscription/gateway transports with other contracts.
          ...(azureResponses ? { toolChoice: "none" as const } : {}),
          // Every Responses route is storeless, Azure included; the Codex
          // subscription transport also enforces it independently.
          store: false,
          ...(options.promptCacheKey
            ? { providerData: { prompt_cache_key: options.promptCacheKey } }
            : {}),
        },
        tools: [],
        toolsExplicitlyProvided: true,
        outputType: "text",
        handoffs: [],
        tracing: false,
        ...(options.signal ? { signal: options.signal } : {}),
      };
  const dispatch = async (send: () => Promise<unknown>): Promise<unknown> => {
    const result = await sendCompactionRequest(send);
    options.onAnswer?.();
    const usage = modelResponseUsageFromResponse(result);
    if (usage) {
      await options.onUsage?.(usage);
    }
    return result;
  };
  let response: unknown;
  if (provider.api === "anthropic-messages") {
    const claude = new AnthropicMessagesModel(
      provider,
      model,
      instrumentedModelFetch(
        provider.id,
        anthropicMessagesFetch(provider),
        false,
        inferenceResidencyRequirement(settings),
      ),
      options.claudeProfile,
    );
    const claudeRequest = (forbidToolCalls: boolean) =>
      anthropicCompactionRequest(input, {
        maxOutputTokens: maxTokens,
        ...(options.systemInstructions ? { systemInstructions: options.systemInstructions } : {}),
        ...(options.promptCacheKey ? { promptCacheKey: options.promptCacheKey } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.preparedRequest ? { preparedRequest: options.preparedRequest } : {}),
        ...(forbidToolCalls ? { forbidToolCalls } : {}),
      });
    // Streamed like ordinary requests, then collected: a long summary sends no
    // response headers until it is finished when it is asked for in one piece,
    // and the runtime's fetch gives up on a request after five silent minutes.
    // Streaming bounds the silence instead of the summary.
    const summarize = async (forbidToolCalls: boolean) => {
      const streamed = await collectStreamedResponse(claude, claudeRequest(forbidToolCalls));
      if (!streamed) throw new IncompleteModelResponseError();
      return streamed;
    };
    response = await dispatch(() => summarize(false));
    // The cache-preserving request keeps the agent's tools. If the model calls
    // one instead of summarizing, ask once more with tool selection disabled;
    // partial text beside a tool call is never accepted as the summary.
    if (options.preparedRequest && compactionResponseCalledTool(response)) {
      response = await dispatch(() => summarize(true));
    }
  } else {
    const responses = new CompactionResponsesModel(client, model, provider);
    response = await withCompactionOutputCapRetry(provider, (outputCap) => {
      if (!outputCap) outputCapDropped = true;
      return dispatch(() =>
        responses.fetchResponse(
          outputCap ? request : { ...request, modelSettings: withoutMaxTokens(request) },
        ),
      );
    });
  }
  if (compactionResponseCalledTool(response)) {
    throw new EmptyCompactionSummaryError({ stage: "checkpoint_response", reason: "tool_call" });
  }
  // A summary cut off at the output limit is unusable, the same as a Chat
  // Completions `length` finish; it is not a provider failure.
  if ((response as ModelResponse)?.providerData?.anthropic?.stopReason === "max_tokens") {
    throw new EmptyCompactionSummaryError({ stage: "checkpoint_response", reason: "max_tokens" });
  }
  if (isFailedCompactionProviderResponse(response)) {
    throw new CompactionProviderResponseError(
      compactionProviderFailureDiagnostics(response),
      undefined,
      response,
    );
  }
  const summary = extractResponseOutputText(response).trim();
  if (!summary) {
    throw new EmptyCompactionSummaryError(compactionResponseDiagnostics(response, summary));
  }
  return outputCapDropped ? truncateCompactionSummary(summary, maxTokens) : summary;
}

/**
 * A Chat Completions checkpoint on the agent's prepared prefix. It streams
 * through the route's own chat model, as the ordinary requests do, so the
 * system message, tools, settings and history serialize exactly as the chat's
 * last request sent them; for Gemini through Antigravity that is the same
 * system instruction, function declarations and contents. The request keeps
 * the ordinary tool choice; if the model calls a tool instead of summarizing,
 * it is asked once more with tool selection disabled, and partial text beside
 * a tool call is never accepted as the summary.
 *
 * The request also keeps the ordinary output cap (see chatCompactionRequest),
 * so the stored summary is held to the compaction output budget here. Only a
 * `stop` finish is a summary: `length`, `content_filter` or any other finish
 * preserves the active history, as the standalone checkpoint does.
 */
async function summarizeOnPreparedChatPrefix(
  input: Array<Record<string, unknown>>,
  options: {
    preparedRequest: Omit<ModelRequest, "input">;
    routeModel: Model;
    maxOutputTokens: number;
    signal?: AbortSignal;
    onAnswer?: () => void;
    onUsage?: (usage: ModelResponseUsage) => void | Promise<void>;
  },
): Promise<string> {
  const model = options.routeModel;
  const send = async (forbidToolCalls: boolean) => {
    const request = chatCompactionRequest(input, {
      preparedRequest: options.preparedRequest,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(forbidToolCalls ? { forbidToolCalls } : {}),
    });
    const response = await sendCompactionRequest(async () => {
      const done = await collectStreamedResponse(model, request);
      if (!done) throw new IncompleteModelResponseError();
      return done;
    });
    options.onAnswer?.();
    const usage = modelResponseUsageFromResponse(response);
    if (usage) await options.onUsage?.(usage);
    return response;
  };
  let response = await send(false);
  if (compactionResponseCalledTool(response)) response = await send(true);
  if (compactionResponseCalledTool(response)) {
    throw new EmptyCompactionSummaryError({ stage: "checkpoint_response", reason: "tool_call" });
  }
  // The route's chat model reports the primary choice's finish reason. Like
  // the standalone Chat Completions checkpoint, only `stop` is a summary.
  const finishReason = (response.providerData as { finish_reason?: unknown } | undefined)
    ?.finish_reason;
  if (finishReason !== "stop") {
    throw new EmptyCompactionSummaryError({
      stage: "chat_completion",
      reason: "non_stop_finish",
      finishReason: ["length", "content_filter", "tool_calls", "function_call"].includes(
        String(finishReason),
      )
        ? finishReason
        : "unknown",
    });
  }
  const summary = extractResponseOutputText(response).trim();
  if (!summary) {
    throw new EmptyCompactionSummaryError(compactionResponseDiagnostics(response, summary));
  }
  return truncateCompactionSummary(summary, options.maxOutputTokens);
}

/** Send one checkpoint request; any provider or transport failure becomes the content-free error. */
async function sendCompactionRequest<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (error instanceof CompactionProviderResponseError) throw error;
    throw new CompactionProviderResponseError(compactionProviderFailureDiagnostics(error), error);
  }
}

/** A workspace's or organization's own OpenAI-compatible endpoint. */
function isCompatibleModelEndpoint(provider: ResolvedModelProvider): boolean {
  return (
    provider.kind === "direct-compatible-workspace" ||
    provider.kind === "direct-compatible-organization"
  );
}

/** Statuses with which a server refuses a request it parsed as invalid. */
const COMPACTION_OUTPUT_CAP_RETRY_STATUSES = new Set([400, 422]);

/**
 * Send a checkpoint request, and when an OpenAI-compatible endpoint refuses it
 * as invalid, send it once more without the output cap. Ordinary requests to
 * these endpoints carry no cap, and compatible servers commonly refuse one
 * that is above the model's output limit or above what is left of its context
 * window. The retry uses the request shape the endpoint already accepts. The
 * caller holds the uncapped summary to the cap afterwards (cut from the
 * middle), so the checkpoint fits exactly as a capped one would. A context-length refusal is retried too:
 * such servers often count the requested output against the window, so it
 * cannot be told apart from an oversized cap. Other providers are not retried.
 * Each `send` wraps its own provider call; any other error it throws, such as
 * one from usage accounting, passes through unchanged and is never retried.
 */
async function withCompactionOutputCapRetry<T>(
  provider: ResolvedModelProvider,
  send: (outputCap: boolean) => Promise<T>,
): Promise<T> {
  try {
    return await send(true);
  } catch (error) {
    if (
      !isCompatibleModelEndpoint(provider) ||
      !(error instanceof CompactionProviderResponseError) ||
      error.status === undefined ||
      !COMPACTION_OUTPUT_CAP_RETRY_STATUSES.has(error.status)
    ) {
      throw error;
    }
    try {
      return await send(false);
    } catch (retryError) {
      if (!(retryError instanceof CompactionProviderResponseError)) throw retryError;
      throw new CompactionProviderResponseError(
        { ...retryError.diagnostics, outputCapRetried: true },
        retryError.cause,
        retryError,
      );
    }
  }
}

function withoutMaxTokens(request: ModelRequest): ModelRequest["modelSettings"] {
  const { maxTokens: _maxTokens, ...modelSettings } = request.modelSettings;
  return modelSettings;
}
