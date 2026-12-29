import {
  type Model,
  type ModelRequest,
  type ModelResponse,
  type ResponseStreamEvent,
  protocol,
} from "@openai/agents";
import {
  type ClaudeNativeModelProfile,
  type ResolvedModelProvider,
  claudeNativeModelProfile,
} from "@opengeni/config";
import type { ClaudeCiteSource } from "@opengeni/contracts/claude-cite-tags";
import { randomUUID } from "node:crypto";
import {
  ANTHROPIC_API_KEYS_OUT_OF_CREDITS,
  anthropicApiKeyOrder,
  anthropicHttpSpendLimitCode,
  anthropicSpendLimitCode,
  apiKeyObservers,
  isAnthropicApiKeyCreditRefusal,
} from "./anthropic-messages/api-key-credits";
import {
  type AnthropicCutOff,
  anthropicCutOff,
  cutOffAnthropicMessage,
  withoutCutOffUsage,
} from "./anthropic-messages/cut-off-response";
import {
  AnthropicContextWindowError,
  AnthropicProtocolError,
  claudeRefusal,
  AnthropicSchemaEnforcementError,
  AnthropicStreamInterruptedError,
  BEDROCK_UNAUTHENTICATED,
  anthropicResponseShape,
  anthropicStreamShape,
  anthropicWritesProgressUpdates,
  isClaudeContextOverflow,
  providerRejection,
  readErrorDetail,
} from "./anthropic-messages/errors";
import {
  type AnthropicPartialMessage,
  assertPauseContinuationAllowed,
  mergePausedMessage,
  pausedTurnRequest,
  preemptedAnthropicMessage,
  trailingTextRunStart,
} from "./anthropic-messages/paused-turn";
import { buildAnthropicRequest } from "./anthropic-messages/request";
import { inlineImageBlocks, toolNames } from "./anthropic-messages/request-content";
import { anthropicResponse } from "./anthropic-messages/response";
import { requestSearchResultSources } from "./anthropic-messages/search-results";
import { anthropicSse } from "./anthropic-messages/sse";
import {
  type AnthropicResponseProgress,
  unsuccessfulAnthropicResponse,
} from "./anthropic-messages/unsuccessful-usage";
import {
  CLAUDE_REASONING_REPLAY_REJECTED,
  REASONING_REPLAY_REJECTION,
  REPLAY_TRANSFORMATION_REASON,
  type ThinkingReplay,
  claudeDropsStaleThinking,
  claudeReplayScope,
  historyThinking,
  refusedBlockFingerprints,
  replayTransformations,
  resetsThinkingPrefix,
  sentThinkingFingerprints,
  withReplayTransformations,
} from "./anthropic-messages/thinking-replay";
import {
  type Json,
  type Message,
  object,
  text,
  toolArgumentsObject,
} from "./anthropic-messages/values";
import { AnthropicRequestError } from "./anthropic-request-error";
import {
  ANTHROPIC_IMAGE_MAX_ENCODED_BYTES,
  ANTHROPIC_REQUEST_MAX_BYTES,
  AnthropicRequestSizeError,
  anthropicRequestSize,
} from "./anthropic-request-size";
import { anthropicSearchAccountScope, anthropicWebSearchQueries } from "./anthropic-web-search";
import { bedrockFetch } from "./bedrock";
import { applyClaudeCodeIdentity } from "./claude-code-identity";
import { withClaudeModelRequest } from "./claude-subscription-usage";
import { recoversCutOffToolCalls } from "./cut-off-tool-call";
import { type SizedImage, createRequestImageSizer } from "./model-image-sizing";
import { isModelPreempted, preemptedResponseDone } from "./model-preemption";
import { cutOffToolCallReporter, unsuccessfulModelResponseReporter } from "./model-call-lifecycle";
import { rememberRefusedOpaqueReasoning } from "./opaque-reasoning-replay";

/** Native Messages transport; retries are owned by the worker, never hidden here. */
export class AnthropicMessagesModel implements Model {
  private readonly fallbackSessionId = randomUUID();
  private readonly promptId = randomUUID();
  private previousRequestId: string | undefined;
  // The same bound applies from the first image onward. A growing conversation
  // must not resize its old prefix when it crosses the many-image threshold.
  private readonly sizeImages = createRequestImageSizer(2000, ANTHROPIC_IMAGE_MAX_ENCODED_BYTES);
  /** Pooled API keys Anthropic refused for lack of credits while this model ran. */
  private readonly refusedApiKeys = new Set<string>();
  /** The pooled API key each accepted response was sent with. */
  private readonly responseApiKeys = new WeakMap<Response, string>();
  private readonly fetch: typeof globalThis.fetch;
  readonly profile: ClaudeNativeModelProfile | undefined;
  constructor(
    readonly provider: ResolvedModelProvider,
    readonly model: string,
    fetch: typeof globalThis.fetch = globalThis.fetch,
    /**
     * The model's resolved profile: a live model definition's
     * (`ConfiguredModel.claudeProfile`), else the compiled profile of `model`.
     */
    profile?: ClaudeNativeModelProfile,
  ) {
    this.profile = profile ?? claudeNativeModelProfile(model);
    // Amazon Bedrock: the same Messages requests, SigV4-signed with AWS credentials.
    this.fetch = provider.bedrock ? bedrockFetch(provider, fetch) : fetch;
  }

  /**
   * The provider as this request sends it: with an organization's several
   * API keys (`anthropic.apiKeys`), its key is the session's first key that
   * Anthropic has not refused for lack of credits (`anthropicApiKeyOrder`).
   * The search and replay scopes follow that key. Without a pool it is the
   * provider itself, unchanged.
   */
  private providerFor(request: ModelRequest): ResolvedModelProvider & { apiKeyId?: string } {
    const keys = this.provider.anthropic?.apiKeys;
    if (!keys) return this.provider;
    const session = request.modelSettings.providerData?.prompt_cache_key;
    const key = anthropicApiKeyOrder(
      keys,
      typeof session === "string" && session ? session : this.fallbackSessionId,
    ).find((candidate) => !this.refusedApiKeys.has(candidate.id));
    if (!key)
      throw new AnthropicRequestError(
        "Every Anthropic API key of this organization is out of credits. An organization administrator can add a key, or check the keys again in Models after adding credits.",
        402,
        ANTHROPIC_API_KEYS_OUT_OF_CREDITS,
        undefined,
        new Headers(),
      );
    return { ...this.provider, apiKey: key.apiKey, apiKeyId: key.id };
  }

  private requestScopes(request: ModelRequest) {
    const provider = this.providerFor(request);
    return {
      accountScope: anthropicSearchAccountScope(provider),
      replayScope: claudeReplayScope(request, this.model, provider, this.profile),
    };
  }

  /**
   * Leave a pooled API key out for the rest of this model's requests and
   * report it, so later turns skip it too. True when `error` is Anthropic
   * refusing that key for lack of credits; the caller then sends the same
   * request again, which goes to the session's next key.
   */
  private refusedForCredits(apiKeyId: string | undefined, error: unknown): boolean {
    if (apiKeyId === undefined || !isAnthropicApiKeyCreditRefusal(error)) return false;
    this.refusedApiKeys.add(apiKeyId);
    apiKeyObservers.getStore()?.refused(this.provider.id, apiKeyId);
    return true;
  }

  private acceptedApiKey(response: Response): void {
    const keyId = this.responseApiKeys.get(response);
    if (keyId !== undefined) apiKeyObservers.getStore()?.accepted?.(this.provider.id, keyId);
  }

  /** Project inline images only; never fetch arbitrary URLs or edit stored history. */
  private projectImageBlocks(
    blocks: Json[],
    sized: ReadonlyMap<Json, SizedImage>,
    projection: { resized: boolean },
  ): Json[] {
    const result: Json[] = [];
    for (const block of blocks) {
      const image = sized.get(block);
      if (block.type === "tool_result" && Array.isArray(block.content)) {
        result.push({
          ...block,
          content: this.projectImageBlocks(block.content, sized, projection),
        });
      } else if (image) {
        if (image.data === block.source.data && image.mediaType === block.source.media_type) {
          result.push(block);
          continue;
        }
        if (image.data === block.source.data) {
          // Same bytes under a wrong type label (a JPEG sent as image/png): send
          // them with the type they really are. Nothing was resized, so no note.
          // A mislabeled image was never sent before, so this is its only form.
          result.push({ ...block, source: { ...block.source, media_type: image.mediaType } });
          continue;
        }
        const { cache_control: cache, ...unmarked } = block;
        projection.resized = true;
        result.push({
          ...unmarked,
          source: { type: "base64", media_type: image.mediaType, data: image.data },
        });
        // Preserve the mapping for tools whose coordinates refer to the original
        // frame. This note is deterministic and belongs inside the same cache prefix.
        result.push({
          type: "text",
          text: `Image resized for transport: oriented original ${image.originalWidth}x${image.originalHeight}; encoded image ${image.width}x${image.height}. For pixel coordinates, account for any further provider resizing and use the coordinate system required by the tool.`,
          ...(cache ? { cache_control: cache } : {}),
        });
      } else result.push(block);
    }
    return result;
  }

  /**
   * The search results a request sends, in order, as Claude numbers them for
   * citations. A paused turn's continuation adds its earlier content after
   * these, and the response numbers those blocks itself.
   */
  private requestSearchResults(request: ModelRequest): ClaudeCiteSource[] {
    return requestSearchResultSources(
      buildAnthropicRequest(request, this.model, this.providerFor(request), false, {
        profile: this.profile,
      }),
    );
  }

  private async prepare(
    request: ModelRequest,
    stream: boolean,
    replay: { fallback: ThinkingReplay; omitThinking?: ReadonlySet<string> } = {
      fallback: "binding",
    },
  ) {
    request.signal?.throwIfAborted();
    const provider = this.providerFor(request);
    const body = buildAnthropicRequest(request, this.model, provider, stream, {
      profile: this.profile,
      plainHistory: replay.fallback === "plain",
      ...(replay.omitThinking ? { omitThinking: replay.omitThinking } : {}),
    });
    const projection = { resized: false };
    const images = body.messages.flatMap((message: Message) => inlineImageBlocks(message.content));
    const sizes = await this.sizeImages(
      images.map(({ source }: Json) => ({ data: source.data, mediaType: source.media_type })),
      request.signal,
    );
    const sized = new Map<Json, SizedImage>(
      images.map((block: Json, index: number) => [block, sizes[index]!]),
    );
    for (const message of body.messages) {
      message.content = this.projectImageBlocks(message.content, sized, projection);
    }
    const signedThinking = sentThinkingFingerprints(body.messages);
    request.signal?.throwIfAborted();
    const base = provider.baseUrl ?? "https://api.anthropic.com/v1";
    const url = new URL(`${base.replace(/\/$/, "")}/messages`);
    for (const [key, value] of Object.entries(provider.defaultQuery ?? {}))
      url.searchParams.set(key, value);
    const headers = new Headers(provider.defaultHeaders);
    headers.set("content-type", "application/json");
    headers.set("accept", stream ? "text/event-stream" : "application/json");
    headers.set("anthropic-version", "2023-06-01");
    // Prefix-bound thinking blocks are valid only after the exact prefix they
    // were created with, and that prefix legitimately changes between
    // requests: a portable checkpoint (including a standalone tool-less
    // summary request) or an image-policy upgrade rewrites history, and the
    // system prompt follows live workspace state (for example the repository
    // Skills index after a branch checkout). Without the provider's explicit
    // reset Claude rejects the whole request, and every retry, with HTTP 400.
    // Keep signed blocks verbatim and let the provider drop only the blocks the
    // changed prefix invalidated (reported as thinkingBlocksDropped); never
    // strip signatures ourselves. An unchanged prefix drops nothing. Every
    // request that already asks for thinking opts in, so the setting never
    // flips inside a conversation; a request without thinking is moved into it
    // only while its input carries a checkpoint summary or a resized image, and
    // never when it forces a tool (Claude refuses thinking with a forced tool).
    // A summary request that reuses the prepared ordinary prefix therefore
    // keeps its thinking mode unchanged (the mode is part of the cache key).
    // Where drop_block is unavailable (a gateway that strips it) or does not
    // apply (another model, account or platform), our own replay policy still
    // keeps every request valid (opaque-reasoning-replay).
    if (
      claudeDropsStaleThinking(this.profile, {
        thinking: Boolean(body.thinking),
        resetsPrefix: projection.resized || resetsThinkingPrefix(request),
        forcesTool: body.tool_choice?.type === "any" || body.tool_choice?.type === "tool",
      })
    ) {
      body.thinking = {
        type: "adaptive",
        display: "summarized",
        ...body.thinking,
        block_binding: { prefix_mismatch_behavior: "drop_block" },
      };
      delete body.temperature;
      delete body.top_p;
      const betas = new Set((headers.get("anthropic-beta") ?? "").split(",").filter(Boolean));
      betas.add("thinking-binding-controls-2026-08-01");
      headers.set("anthropic-beta", [...betas].join(","));
    }
    if ((this.profile?.contextWindowTokens ?? 0) > 200_000) {
      const betas = new Set((headers.get("anthropic-beta") ?? "").split(",").filter(Boolean));
      betas.add("context-1m-2025-08-07");
      headers.set("anthropic-beta", [...betas].join(","));
    }
    if (body.messages.some((message: Message) => message.role === "system")) {
      const betas = new Set((headers.get("anthropic-beta") ?? "").split(",").filter(Boolean));
      betas.add("mid-conversation-system-2026-04-07");
      headers.set("anthropic-beta", [...betas].join(","));
    }
    if (provider.kind !== "anonymous" && !provider.bedrock) {
      if (!provider.apiKey) throw new AnthropicProtocolError("Claude credentials are unavailable");
      if (provider.anthropic?.auth === "oauth") {
        headers.delete("x-api-key");
        headers.set("authorization", `Bearer ${provider.apiKey}`);
        const betas = new Set((headers.get("anthropic-beta") ?? "").split(",").filter(Boolean));
        betas.add("oauth-2025-04-20");
        headers.set("anthropic-beta", [...betas].join(","));
      } else {
        headers.delete("authorization");
        headers.set("x-api-key", provider.apiKey);
      }
    }
    if (provider.anthropic?.auth === "oauth") {
      const identity = provider.anthropic.identity;
      if (!identity)
        throw new AnthropicProtocolError(
          "Claude subscription identity is missing. Replace the connection with its Claude account UUID and device ID in Models.",
        );
      const session = request.modelSettings.providerData?.prompt_cache_key;
      const sessionId =
        typeof session === "string" && /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(session)
          ? session
          : this.fallbackSessionId;
      applyClaudeCodeIdentity(body, headers, url, request, identity, {
        sessionId,
        promptId: this.promptId,
        previousRequestId: this.previousRequestId,
        model: this.model,
      });
    }
    const serialized = JSON.stringify(body);
    return {
      url,
      headers,
      serialized,
      size: anthropicRequestSize(body, serialized),
      signedThinking,
      body,
      replay: replay.fallback,
      apiKeyId: provider.apiKeyId,
    };
  }

  /** Uses the same final serialization as dispatch, but performs no network I/O. */
  async measureRequest(request: ModelRequest, stream = false) {
    return (await this.prepare(request, stream)).size;
  }

  /**
   * Replayed signed thinking never fails a turn. A request carries native
   * thinking only under the binding it was issued with (opaque-reasoning-
   * replay). If Claude still refuses a replayed signature (history stored
   * before bindings were recorded, or a binding Claude checks that we do
   * not record), the request is sent once more with the blocks the refusal
   * concerns left out: those with no recorded binding and the one it
   * names. They are remembered for this provider, so later requests do not
   * repeat the refusal. If Claude refuses that too, the request is sent with
   * no opaque provider state at all, which it always accepts, and every block
   * the retry still carried is remembered. Each fallback is recorded for
   * operators (`thinkingBlocksDropped`), never shown to the person.
   */
  private async send(request: ModelRequest, stream: boolean): Promise<Response> {
    let replay: { fallback: ThinkingReplay; omitThinking?: ReadonlySet<string> } = {
      fallback: "binding",
    };
    const history = historyThinking(request.input);
    for (;;) {
      const prepared = await this.prepare(request, stream, replay);
      try {
        const response = await this.dispatch(request, prepared);
        const leftOut = history.all - prepared.signedThinking.length;
        if (leftOut > 0 && replay.fallback !== "binding")
          replayTransformations.set(
            response,
            Array.from({ length: leftOut }, () => ({
              type: "thinking_dropped",
              reason: REPLAY_TRANSFORMATION_REASON[replay.fallback as "refused" | "plain"],
            })),
          );
        if (prepared.apiKeyId !== undefined) this.responseApiKeys.set(response, prepared.apiKeyId);
        return response;
      } catch (error) {
        // A pooled API key whose organization is out of credits: it is left
        // out from now on (and reported), and the same request goes to the
        // session's next key. Its signed thinking and searches stay behind,
        // since they belong to the refused key's Anthropic organization.
        if (this.refusedForCredits(prepared.apiKeyId, error)) continue;
        if (
          prepared.replay === "plain" ||
          !(error instanceof AnthropicRequestError) ||
          error.code !== CLAUDE_REASONING_REPLAY_REJECTED
        )
          throw error;
        if (prepared.replay === "binding" && prepared.signedThinking.length > 0) {
          const suspects = new Set(
            history.unbound.filter((fingerprint) => prepared.signedThinking.includes(fingerprint)),
          );
          for (const fingerprint of refusedBlockFingerprints(
            error,
            prepared.body,
            prepared.signedThinking,
          ))
            suspects.add(fingerprint);
          // A refusal we cannot attribute concerns every block it carried.
          const refused = suspects.size ? suspects : new Set(prepared.signedThinking);
          rememberRefusedOpaqueReasoning(this.provider.id, refused);
          replay = { fallback: "refused", omitThinking: refused };
        } else {
          rememberRefusedOpaqueReasoning(this.provider.id, prepared.signedThinking);
          replay = { fallback: "plain" };
        }
      }
    }
  }

  private async dispatch(
    request: ModelRequest,
    { url, headers, serialized, size }: Awaited<ReturnType<AnthropicMessagesModel["prepare"]>>,
  ): Promise<Response> {
    if (size.requestBytes > ANTHROPIC_REQUEST_MAX_BYTES)
      throw new AnthropicRequestSizeError(size, "preflight");
    request.signal?.throwIfAborted();
    const response = await withClaudeModelRequest(this.model, () =>
      this.fetch(url, {
        method: "POST",
        headers,
        body: serialized,
        ...(request.signal ? { signal: request.signal } : {}),
      }),
    );
    if (request.signal?.aborted) {
      void response.body?.cancel().catch(() => undefined);
      request.signal.throwIfAborted();
    }
    if (!response.ok) {
      if (response.status === 413) {
        void response.body?.cancel().catch(() => undefined);
        throw new AnthropicRequestSizeError(size, "http_413", response.headers);
      }
      const detail = await readErrorDetail(
        response.body,
        Math.min(this.provider.anthropic?.streamIdleTimeoutMs ?? 600000, 5000),
        request.signal,
      );
      const contextExceeded = response.status === 400 && isClaudeContextOverflow(detail);
      let providerError: unknown;
      try {
        providerError = JSON.parse(detail).error;
      } catch {
        /* Diagnostics can be truncated. */
      }
      const rejection = providerRejection(
        response.status,
        providerError,
        response.headers,
        this.provider.anthropic?.auth === "oauth",
        Boolean(this.provider.bedrock),
      );
      if (rejection) throw rejection;
      // An organization admin can switch Claude's web search off; the request
      // then fails as a whole instead of returning a search error.
      const webSearchDisabled =
        response.status === 400 && /web[ _]search[^"]{0,40}not enabled/i.test(detail);
      const reasoningReplayRejected =
        response.status === 400 && REASONING_REPLAY_REJECTION.test(detail);
      // Classify the bounded provider detail without leaking echoed prompts or credentials.
      const message = contextExceeded
        ? "Claude context window exceeded"
        : response.status === 401
          ? this.provider.bedrock
            ? BEDROCK_UNAUTHENTICATED
            : "Claude credentials expired or were revoked. Replace the key or setup token in Models."
          : webSearchDisabled
            ? "Web search is turned off for this Claude organization. An admin can turn it on in the Claude Console, or web search can be turned off in the workspace's model settings."
            : "Claude request failed (HTTP " + response.status + ")";
      let source: unknown;
      try {
        source = JSON.parse(detail)?.error;
      } catch {
        // Malformed, truncated or non-JSON bodies retain structural status only.
      }
      throw new AnthropicRequestError(
        message,
        response.status,
        contextExceeded
          ? "context_length_exceeded"
          : webSearchDisabled
            ? "anthropic_web_search_disabled"
            : reasoningReplayRejected
              ? CLAUDE_REASONING_REPLAY_REJECTED
              : response.status === 402
                ? "anthropic_billing_error"
                : response.status === 400 || response.status === 429
                  ? (anthropicHttpSpendLimitCode(detail) ?? "anthropic_http_error")
                  : "anthropic_http_error",
        source,
        response.headers,
        { subscription: this.provider.anthropic?.auth === "oauth" },
      );
    }
    this.previousRequestId = response.headers.get("request-id") ?? undefined;
    return response;
  }

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    const report = unsuccessfulModelResponseReporter();
    const progress: AnthropicResponseProgress = { partial: {} };
    try {
      return await this.completeResponse(request, progress);
    } catch (error) {
      const unsuccessful = report && unsuccessfulAnthropicResponse(progress);
      if (unsuccessful) await report(unsuccessful);
      throw error;
    }
  }

  private async completeResponse(
    request: ModelRequest,
    progress: AnthropicResponseProgress,
  ): Promise<ModelResponse> {
    const names = toolNames(request);
    const searchQueries = anthropicWebSearchQueries(request.input);
    let { accountScope, replayScope } = this.requestScopes(request);
    let merged: Json | undefined;
    let requestId: string | undefined;
    for (let continuation = 0; ; continuation += 1) {
      const current = merged
        ? pausedTurnRequest(request, merged, names, searchQueries, accountScope, replayScope)
        : request;
      const response = await this.send(current, false);
      // A pooled key out of credits moves the request to the next key.
      ({ accountScope, replayScope } = this.requestScopes(request));
      requestId = response.headers.get("request-id") ?? undefined;
      const message = withReplayTransformations(object(await response.json()), response);
      progress.partial = { message, final: true };
      if (message.stop_reason === "refusal") throw claudeRefusal(message, requestId);
      this.acceptedApiKey(response);
      merged = mergePausedMessage(merged, message);
      progress.merged = merged;
      progress.partial = {};
      if (message.stop_reason !== "pause_turn") break;
      assertPauseContinuationAllowed(continuation);
    }
    return anthropicResponse(
      merged!,
      requestId,
      names,
      searchQueries,
      merged!.requestUsages,
      accountScope,
      {
        progressUpdates: anthropicWritesProgressUpdates(this.model, this.profile),
        requestSearchResults: () => this.requestSearchResults(request),
        replayScope,
      },
    );
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<ResponseStreamEvent> {
    // Bound here: the cleanup below can run outside the request's async context.
    const report = unsuccessfulModelResponseReporter();
    const progress: AnthropicResponseProgress = { partial: {} };
    let done = false;
    try {
      for await (const event of this.streamResponse(request, progress)) {
        if (event.type === "response_done") done = true;
        yield event;
      }
    } finally {
      // Reported after its response_done: a Steer that arrives while the report
      // is written would otherwise end the response a second time.
      if (report && done && progress.recovered) await report(progress.recovered);
      // A Steer's preemption ends with its own response_done.
      else if (report && !done && !isModelPreempted(request.signal)) {
        const unsuccessful = unsuccessfulAnthropicResponse(progress);
        if (unsuccessful) await report(unsuccessful);
      }
    }
  }

  private async *streamResponse(
    request: ModelRequest,
    progress: AnthropicResponseProgress,
  ): AsyncIterable<ResponseStreamEvent> {
    const names = toolNames(request);
    const searchQueries = anthropicWebSearchQueries(request.input);
    let { accountScope, replayScope } = this.requestScopes(request);
    let merged: Json | undefined;
    let requestId: string | undefined;
    const reportCutOff = cutOffToolCallReporter();
    let cutOff: (AnthropicCutOff & { base: number; stopReason: unknown }) | undefined;
    const { partial } = progress;
    try {
      for (let continuation = 0; ; continuation += 1) {
        const current = merged
          ? pausedTurnRequest(request, merged, names, searchQueries, accountScope, replayScope)
          : request;
        // A continuation's blocks extend the same logical response: stream
        // their text under the ids the merged response will give them.
        const streamed = yield* this.streamMessage(
          current,
          {
            started: merged !== undefined,
            ...(merged ? { baseId: merged.id as string } : {}),
            offset: merged?.content.length ?? 0,
            ...(merged ? trailingTextRunStart(merged.content) : {}),
          },
          partial,
        );
        requestId = streamed.requestId;
        // A pooled key out of credits moves the request to the next key.
        ({ accountScope, replayScope } = this.requestScopes(request));
        if (streamed.cutOff) {
          progress.recovered = unsuccessfulAnthropicResponse(progress);
          cutOff = {
            ...streamed.cutOff,
            base: merged?.content.length ?? 0,
            stopReason: streamed.message.stop_reason,
          };
        }
        merged = mergePausedMessage(merged, streamed.message);
        // This request now counts in `merged` alone.
        progress.merged = merged;
        partial.message = undefined;
        partial.blocks = undefined;
        if (cutOff || streamed.message.stop_reason !== "pause_turn") break;
        assertPauseContinuationAllowed(continuation);
      }
    } catch (error) {
      if (!isModelPreempted(request.signal)) throw error;
      // A Steer cut the stream short. Keep the text blocks Claude already
      // closed (content_block_stop); drop everything else (see
      // preemptedResponseDone). Claude reports input usage at message_start.
      const preempted = preemptedAnthropicMessage(merged, partial);
      if (!preempted) {
        yield preemptedResponseDone({ requestId: partial.requestId ?? requestId });
        return;
      }
      // The response shape supplies only the id and usage; the kept text
      // keeps the message ids its deltas were streamed under.
      const result = anthropicResponse(
        preempted.message,
        partial.requestId ?? requestId,
        names,
        searchQueries,
        preempted.message.requestUsages,
        accountScope,
      );
      yield preemptedResponseDone({
        id: result.responseId,
        requestId: result.requestId,
        output: preempted.output,
        usage: result.usage,
      });
      return;
    }
    const recovered = cutOff && cutOffAnthropicMessage(merged!, cutOff.base, cutOff);
    let result = anthropicResponse(
      recovered?.message ?? merged!,
      requestId,
      names,
      searchQueries,
      merged!.requestUsages,
      accountScope,
      {
        progressUpdates: anthropicWritesProgressUpdates(this.model, this.profile),
        requestSearchResults: () => this.requestSearchResults(request),
        replayScope,
        ...(recovered ? { omitted: recovered.omitted } : {}),
      },
    );
    if (cutOff) {
      result = withoutCutOffUsage(result, cutOff.stopReason);
      reportCutOff?.({
        detail: cutOff.detail,
        ...(requestId ? { requestId } : {}),
      });
    }
    yield protocol.StreamEventResponseCompleted.parse({
      type: "response_done",
      response: { id: result.responseId!, ...result },
    });
  }

  private async *streamMessage(
    request: ModelRequest,
    continuation: {
      started: boolean;
      baseId?: string;
      offset: number;
      textRunStart?: number;
    },
    partial: AnthropicPartialMessage = {},
  ): AsyncGenerator<
    ResponseStreamEvent,
    { message: Json; requestId: string | undefined; cutOff?: AnthropicCutOff }
  > {
    // A pooled API key can also be refused for lack of credits after its
    // response began: Anthropic then reports it as an error event in the
    // stream. That key is left out like one refused before the stream, and
    // the same request goes to the session's next key. The response has
    // started only once; what the refused stream had sent stays as it was.
    const started = { value: continuation.started };
    for (;;) {
      const streamed = yield* this.streamAttempt(request, continuation, partial, started);
      if (streamed) return streamed;
    }
  }

  /** One streamed request; undefined when Anthropic refused its pooled key for lack of credits. */
  private async *streamAttempt(
    request: ModelRequest,
    continuation: { baseId?: string; offset: number; textRunStart?: number },
    partial: AnthropicPartialMessage,
    started: { value: boolean },
  ): AsyncGenerator<
    ResponseStreamEvent,
    { message: Json; requestId: string | undefined; cutOff?: AnthropicCutOff } | undefined
  > {
    partial.message = undefined;
    partial.blocks = undefined;
    partial.final = false;
    const response = await this.send(request, true);
    if (!response.body) throw new AnthropicProtocolError("Claude returned an empty stream");
    partial.requestId = response.headers.get("request-id") ?? undefined;
    // `item` is the merged response index of the message this block's text
    // belongs to: adjacent text blocks share the first block's message.
    const blocks: NonNullable<AnthropicPartialMessage["blocks"]> = new Map();
    partial.blocks = blocks;
    let message: Json | undefined;
    let finalDelta = false;
    let invalidServerToolInput = false;
    for await (const event of anthropicSse(
      response.body,
      this.provider.anthropic?.streamIdleTimeoutMs ?? 600000,
      request.signal,
    )) {
      request.signal?.throwIfAborted();
      if (event.type === "error") {
        const kind = event.error?.type;
        // Preserve retry classification without retaining arbitrary provider text.
        const statuses: Record<string, number> = {
          invalid_request_error: 400,
          authentication_error: 401,
          billing_error: 402,
          permission_error: 403,
          not_found_error: 404,
          conflict_error: 409,
          request_too_large: 413,
          rate_limit_error: 429,
          api_error: 500,
          timeout_error: 504,
          overloaded_error: 529,
        };
        // A new error type is not evidence of a server failure. Never invent
        // a retryable status for an unknown terminal; completed tools stay saved.
        const status =
          typeof kind === "string" && Object.hasOwn(statuses, kind) ? statuses[kind] : undefined;
        const rejection =
          status !== undefined
            ? providerRejection(
                status,
                event.error,
                response.headers,
                false,
                Boolean(this.provider.bedrock),
              )
            : undefined;
        if (rejection) throw rejection;
        const spendCode =
          status === 400 || status === 429 ? anthropicSpendLimitCode(event.error) : undefined;
        const contextExceeded =
          status === 400 && !spendCode && isClaudeContextOverflow(event.error?.message);
        const code =
          spendCode ??
          (contextExceeded
            ? "context_length_exceeded"
            : status === 402
              ? "anthropic_billing_error"
              : status === 429
                ? "rate_limit_exceeded"
                : "anthropic_stream_error");
        const failureMessage =
          status === undefined
            ? "Claude returned an unrecognized stream error. Automatic retries stopped."
            : contextExceeded
              ? "Claude context window exceeded"
              : `Claude stream failed (HTTP ${status})`;
        const cause = new AnthropicRequestError(
          failureMessage,
          status,
          code,
          event.error,
          response.headers,
          { subscription: this.provider.anthropic?.auth === "oauth", streamEvent: true },
        );
        if (this.refusedForCredits(this.responseApiKeys.get(response), cause)) {
          partial.message = undefined;
          partial.blocks = undefined;
          return undefined;
        }
        throw Object.assign(new Error(failureMessage), {
          ...(status !== undefined ? { status } : {}),
          code,
          request_id: response.headers.get("request-id"),
          headers: response.headers.has("retry-after")
            ? { "retry-after": response.headers.get("retry-after")! }
            : {},
          // Keep the structural stream wrapper stable for provider rejection
          // guards while the typed cause keeps provider text private.
          cause,
        });
      }
      switch (event.type) {
        case "message_start":
          if (message) throw new AnthropicProtocolError("Duplicate Claude message_start");
          message = object(event.message);
          partial.message = message;
          if (!started.value) {
            started.value = true;
            yield { type: "response_started" };
          }
          break;
        case "content_block_start":
          if (!message || blocks.has(event.index) || finalDelta)
            throw new AnthropicProtocolError("Invalid Claude block start");
          {
            const block = object(event.content_block);
            const previous = blocks.get(event.index - 1);
            const runStart =
              block.type !== "text"
                ? undefined
                : event.index === 0
                  ? continuation.textRunStart
                  : previous?.block.type === "text"
                    ? previous.item
                    : undefined;
            blocks.set(event.index, {
              block,
              json: "",
              stopped: false,
              item: runStart ?? continuation.offset + event.index,
            });
          }
          break;
        case "content_block_delta": {
          const state = blocks.get(event.index);
          if (!state || state.stopped)
            throw new AnthropicProtocolError("Claude delta has no open block");
          const delta = object(event.delta);
          const expected = {
            text_delta: "text",
            citations_delta: "text",
            thinking_delta: "thinking",
            signature_delta: "thinking",
          }[delta.type as string];
          if (expected && state.block.type !== expected)
            throw new AnthropicProtocolError("Claude delta type does not match its content block");
          if (
            delta.type === "input_json_delta" &&
            state.block.type !== "tool_use" &&
            state.block.type !== "server_tool_use"
          )
            throw new AnthropicProtocolError("Claude delta type does not match its content block");
          if (delta.type === "text_delta") {
            state.block.text += text(delta.text, "text delta");
            yield {
              type: "output_text_delta",
              itemId: `${continuation.baseId ?? message!.id}:${state.item}`,
              delta: delta.text,
            };
          } else if (delta.type === "citations_delta") {
            state.block.citations = [
              ...(Array.isArray(state.block.citations) ? state.block.citations : []),
              object(delta.citation),
            ];
          } else if (delta.type === "thinking_delta") {
            const chunk = text(delta.thinking, "thinking delta");
            state.block.thinking += chunk;
            // Thinking text (including a progress-update summary) streams as
            // reasoning, never as message text; empty reasoning streams nothing.
            if (chunk)
              yield {
                type: "model",
                event: { type: "anthropic.thinking.delta", delta: chunk },
              };
          } else if (delta.type === "signature_delta")
            state.block.signature =
              (state.block.signature ?? "") + text(delta.signature, "signature delta");
          else if (delta.type === "input_json_delta")
            state.json += text(delta.partial_json, "tool input delta");
          else throw new AnthropicProtocolError(`Unsupported Claude delta: ${delta.type}`);
          break;
        }
        case "content_block_stop": {
          const state = blocks.get(event.index);
          if (!state || state.stopped)
            throw new AnthropicProtocolError("Invalid Claude block stop");
          const { type } = state.block;
          if ((type === "tool_use" || type === "server_tool_use") && state.json) {
            const input = toolArgumentsObject(state.json);
            if (input) state.block.input = input;
            // Arguments that are no JSON object stay as Claude wrote them: the
            // tool step answers such a call with an error, as on every provider.
            else if (type === "tool_use") state.block.input = state.json;
            // Input cut off by the output limit is not whole JSON. The stop
            // reason that says so comes later, so message_stop decides.
            else invalidServerToolInput = true;
          }
          state.stopped = true;
          break;
        }
        case "message_delta":
          if (!message) throw new AnthropicProtocolError("Claude message_delta without a message");
          Object.assign(message, event.delta);
          message.usage = { ...message.usage, ...event.usage };
          partial.final = true;
          if (message.stop_reason === "refusal")
            throw claudeRefusal(message, response.headers.get("request-id") ?? undefined);
          // Raised here, not at message_stop: the block that failed its
          // schema or ran out of context can stay open or hold cut-off JSON.
          if (
            message.stop_reason === "schema_enforcement_failed" ||
            message.stop_reason === "model_context_window_exceeded"
          ) {
            const requestId = response.headers.get("request-id");
            this.acceptedApiKey(response);
            const UnfinishedError =
              message.stop_reason === "schema_enforcement_failed"
                ? AnthropicSchemaEnforcementError
                : AnthropicContextWindowError;
            throw new UnfinishedError({
              detail: anthropicResponseShape({
                ...message,
                content: [...blocks.values()].map((state) => state.block),
              }),
              ...(requestId ? { requestId } : {}),
            });
          }
          finalDelta = true;
          break;
        case "message_stop": {
          if (!message)
            throw new AnthropicProtocolError("Claude response ended before its blocks completed");
          const requestId = response.headers.get("request-id") ?? undefined;
          const states = [...blocks.entries()].sort(([a], [b]) => a - b).map(([, state]) => state);
          const cutOff = recoversCutOffToolCalls(request)
            ? anthropicCutOff(message, states, finalDelta)
            : undefined;
          const open = states.filter((state) => !state.stopped);
          if (!cutOff && (!finalDelta || open.length > 0)) {
            const diagnostic = {
              detail: anthropicStreamShape(message, states, finalDelta),
              ...(requestId ? { requestId } : {}),
            };
            // Asking again would most likely be cut off again inside the call,
            // so only a response without an unfinished call may be retried.
            throw open.some((state) => state.block.type === "tool_use")
              ? new AnthropicProtocolError(
                  "Claude response ended before its blocks completed",
                  diagnostic,
                )
              : new AnthropicStreamInterruptedError(
                  "Claude response ended before it was complete",
                  diagnostic,
                );
          }
          message.content = states.map((state) => state.block);
          this.acceptedApiKey(response);
          if (invalidServerToolInput && !cutOff) {
            throw new AnthropicProtocolError(
              message.stop_reason === "max_tokens"
                ? "Claude tool call did not finish with tool_use"
                : "Claude tool input was not valid JSON",
              { detail: anthropicResponseShape(message), ...(requestId ? { requestId } : {}) },
            );
          }
          return {
            message: withReplayTransformations(message, response),
            requestId,
            ...(cutOff ? { cutOff } : {}),
          };
        }
      }
    }
    throw new AnthropicStreamInterruptedError("Claude stream ended without message_stop", {
      ...(message ? { detail: anthropicStreamShape(message, blocks.values(), finalDelta) } : {}),
      ...(partial.requestId ? { requestId: partial.requestId } : {}),
    });
  }
}
