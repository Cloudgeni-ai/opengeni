import { randomUUID } from "node:crypto";

import { SseProgressScanner } from "@opengeni/network/stream-progress";
import {
  XAI_CLIENT_MODE,
  XAI_RESPONSE_STREAM_IDLE_TIMEOUT_MS,
  XAI_RESPONSE_STREAM_PROGRESS_TIMEOUT_MS,
  XAI_SUBSCRIPTION_MODEL_SLUGS,
  XAI_TOKEN_AUTH_HEADER_VALUE,
} from "./constants";
import { adoptXaiClientVersionFloor, currentXaiClientVersion } from "./client-version";
import {
  isXaiSubscriptionRateLimitDiagnostic,
  XaiSubscriptionStreamIdleTimeoutError,
  XaiSubscriptionStreamingTerminalError,
  XaiSubscriptionStreamInterruptedError,
} from "./errors";
import { normalizeXaiResponseEventJson, normalizeXaiSubscriptionRequestBody } from "./normalize";
import { hasMeaningfulXaiOutput } from "./meaningful-output";
import {
  type XaiFinalContextUsage,
  type XaiModelRequestEvent,
  type XaiProviderRequestSettlement,
  type XaiStreamTimeoutClass,
  type XaiSubscriptionRequestContext,
  xaiSubscriptionRequestStorage,
} from "./request-context";

export type XaiFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const REPLAYABLE_REQUEST_BODY_FACTORY = Symbol.for("opengeni.replayable-request-body-factory");
type ReplayableRequestInit = RequestInit & {
  [REPLAYABLE_REQUEST_BODY_FACTORY]?: () => ReadableStream<Uint8Array>;
};

export const XAI_SUBSCRIPTION_TRANSPORT_ERROR_HEADER =
  "x-opengeni-xai-subscription-transport-error";
export const XAI_SUBSCRIPTION_REQUEST_BODY_NORMALIZED_HEADER =
  "x-opengeni-xai-subscription-body-normalized";
export const XAI_SUBSCRIPTION_REQUEST_MODEL_HEADER = "x-opengeni-xai-subscription-model";
export const XAI_SUBSCRIPTION_REQUEST_ID_HEADER = "x-opengeni-xai-subscription-request-id";

const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_STREAM_IDLE_TIMEOUT_MS = 24 * 60 * 60_000;
const MAX_TERMINAL_ERROR_FIELD_BYTES = 256;
const MAX_TERMINAL_ERROR_MESSAGE_BYTES = 4 * 1024;
const TERMINAL_ERROR_TRUNCATION_MARKER = "… [truncated]";
const NON_RETRYABLE_SSE_ERROR_CODES = new Set([
  "context_length_exceeded",
  "invalid_prompt",
  "invalid_request",
  "insufficient_quota",
  "usage_limit_reached",
]);

type RequestAudit = {
  ctx: XaiSubscriptionRequestContext;
  requestId: string;
  transportAttempt: number;
  model: string;
  startedAt: number;
  streamIdleTimeoutMs: number;
  streamProgressTimeoutMs: number;
  eventCount: number;
  lastEventType: string | null;
  lastProgressAt: number | null;
  terminal: boolean;
  terminalEventEmitted: boolean;
  /** The custody fence admitted this physical request (it may be on the wire). */
  admitted: boolean;
  /** The one custody settlement of an admitted request. */
  settlement: Promise<void> | null;
  /** A definite refusal observed in the stream (a capacity terminal before output). */
  refused: boolean;
  /** The stream carried an event beyond the response lifecycle preamble. */
  outputObserved: boolean;
  /** The response carried real work (see `hasMeaningfulXaiOutput`). */
  meaningfulOutput: boolean;
};

/** SSE terminal codes that are a capacity refusal: the provider did no model work. */
const CAPACITY_SSE_ERROR_CODES = new Set(["insufficient_quota", "usage_limit_reached"]);
/** Lifecycle events that precede any model output. */
const PREAMBLE_SSE_EVENT_TYPES = new Set([
  "response.created",
  "response.in_progress",
  "response.queued",
]);

type SseProgress = {
  valid: boolean;
  eventType: string | null;
  terminal: "completed" | "failed" | null;
  payload: Record<string, unknown> | null;
};

export function xaiSubscriptionFetch(base: XaiFetchLike): XaiFetchLike {
  return async (input, init) => {
    const context = xaiSubscriptionRequestStorage.getStore();
    if (!context) throw new Error("SuperGrok subscription request context is unavailable");

    const originalUrl = input instanceof Request ? input.url : String(input);
    const url = new URL(originalUrl);
    if (!url.pathname.endsWith("/responses")) {
      throw new Error("SuperGrok subscription models require the Responses API");
    }
    const originalHeaders = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => originalHeaders.set(key, value));
    }
    const normalized = originalHeaders.get(XAI_SUBSCRIPTION_REQUEST_BODY_NORMALIZED_HEADER) === "1";
    const requestId =
      originalHeaders.get(XAI_SUBSCRIPTION_REQUEST_ID_HEADER) ??
      context.nextRequestId?.() ??
      randomUUID();
    const handedOffModel = originalHeaders.get(XAI_SUBSCRIPTION_REQUEST_MODEL_HEADER);
    originalHeaders.delete(XAI_SUBSCRIPTION_REQUEST_BODY_NORMALIZED_HEADER);
    originalHeaders.delete(XAI_SUBSCRIPTION_REQUEST_ID_HEADER);
    originalHeaders.delete(XAI_SUBSCRIPTION_REQUEST_MODEL_HEADER);

    const replayableBodyFactory = (init as ReplayableRequestInit | undefined)?.[
      REPLAYABLE_REQUEST_BODY_FACTORY
    ];
    const body = await requestBodyText(input, init, replayableBodyFactory);
    const parsed = body ? (JSON.parse(body) as unknown) : {};
    const normalizedBody = normalized
      ? (parsed as Record<string, unknown>)
      : normalizeXaiSubscriptionRequestBody(parsed, context.resolveModel, context.hostedSearch);
    const model =
      handedOffModel ??
      (typeof normalizedBody.model === "string"
        ? normalizedBody.model
        : XAI_SUBSCRIPTION_MODEL_SLUGS[0]);

    const streamIdleTimeoutMs = boundedStreamIdleTimeout(
      context.streamIdleTimeoutMs ?? context.hostedToolContinuationTimeoutMs,
    );
    const streamProgressTimeoutMs = boundedStreamProgressTimeout(
      context.streamProgressTimeoutMs,
      streamIdleTimeoutMs,
    );
    let presentedClientVersion = currentXaiClientVersion(context.clientVersion);
    const send = async (
      refresh: boolean,
      transportAttempt: number,
    ): Promise<{ response: Response; audit: RequestAudit }> => {
      // An already-cancelled request resolves no token and reserves nothing.
      init?.signal?.throwIfAborted();
      const token = refresh ? await context.refresh() : await context.getToken();
      // A cancellation while the token resolved reserves nothing either.
      init?.signal?.throwIfAborted();
      const headers = new Headers(originalHeaders);
      presentedClientVersion = currentXaiClientVersion(context.clientVersion);
      headers.set("authorization", `Bearer ${token.accessToken}`);
      headers.set("content-type", "application/json");
      headers.set("accept", "text/event-stream");
      headers.set("user-agent", `opengeni/${presentedClientVersion}`);
      headers.set("x-grok-client-version", presentedClientVersion);
      headers.set("x-grok-client-identifier", "opengeni");
      headers.set("x-grok-client-mode", XAI_CLIENT_MODE);
      headers.set("x-authenticateresponse", "authenticate-response");
      headers.set("x-xai-token-auth", XAI_TOKEN_AUTH_HEADER_VALUE);
      headers.set("x-userid", token.userId);
      headers.set("x-grok-user-id", token.userId);
      headers.set("x-grok-conv-id", context.sessionId);
      headers.set("x-grok-session-id", context.sessionId);
      headers.set("x-grok-req-id", requestId);
      headers.set("x-grok-agent-id", context.turnId);
      headers.set("x-grok-model-override", model);
      const audit: RequestAudit = {
        ctx: context,
        requestId,
        transportAttempt,
        model,
        startedAt: performance.now(),
        streamIdleTimeoutMs,
        streamProgressTimeoutMs,
        eventCount: 0,
        lastEventType: null,
        lastProgressAt: null,
        terminal: false,
        terminalEventEmitted: false,
        admitted: false,
        settlement: null,
        refused: false,
        outputObserved: false,
        meaningfulOutput: false,
      };
      let response: Response | undefined;
      try {
        await emitRequestEvent(audit, {
          phase: "started",
          responseObserved: false,
        });
        // The one-shot custody admission is the last awaited step before the
        // physical fetch; a refusal here sends nothing.
        await context.beforeProviderDispatch?.({ requestId, transportAttempt });
        audit.admitted = true;
        if (init?.signal?.aborted) {
          // Cancelled between admission and the send: nothing reached the
          // provider, so the admitted request settles as refused, not unknown.
          audit.refused = true;
          throw init.signal.reason ?? new DOMException("The request was aborted", "AbortError");
        }
        response = await base(url, {
          ...init,
          method: init?.method ?? (input instanceof Request ? input.method : "POST"),
          headers,
          body: JSON.stringify(normalizedBody),
        });
        await emitRequestEvent(audit, {
          phase: "headers",
          responseObserved: true,
          status: response.status,
          ...providerRequestIdFields(response.headers),
        });
        return { response, audit };
      } catch (error) {
        await response?.body?.cancel(error).catch(() => undefined);
        await emitRequestEvent(audit, {
          phase: "failed",
          responseObserved: response !== undefined,
          ...(response
            ? {
                status: response.status,
                ...providerRequestIdFields(response.headers),
              }
            : {}),
        }).catch(() => undefined);
        throw error;
      }
    };

    let sent = await send(false, 1);
    if (sent.response.status === 401) {
      await sent.response.body?.cancel().catch(() => undefined);
      await emitRequestEvent(sent.audit, {
        phase: "failed",
        responseObserved: true,
        status: sent.response.status,
        willRetry: true,
        ...providerRequestIdFields(sent.response.headers),
      });
      sent = await send(true, 2);
    }
    if (!sent.response.ok && definiteErrorStatus(sent.response.status)) {
      // xAI refuses a Grok client below its minimum and names the version it
      // requires. The refusal is definite (nothing ran), so adopt that
      // minimum and send this request once more presenting it.
      const refused = sent.response;
      const bytes = new Uint8Array(
        await readBodySettled(sent.audit, refused, () => refused.arrayBuffer()),
      );
      const text = new TextDecoder().decode(bytes.subarray(0, MAX_ERROR_BODY_BYTES));
      if (adoptXaiClientVersionFloor(text, presentedClientVersion)) {
        await emitRequestEvent(sent.audit, {
          phase: "failed",
          responseObserved: true,
          status: refused.status,
          willRetry: true,
          ...providerRequestIdFields(refused.headers),
        });
        sent = await send(false, sent.audit.transportAttempt + 1);
      } else {
        sent = {
          audit: sent.audit,
          response: new Response(bytes, {
            status: refused.status,
            statusText: refused.statusText,
            headers: refused.headers,
          }),
        };
      }
    }
    return await normalizeResponse(sent.response, sent.audit, context.onFinalContextUsage);
  };
}

async function requestBodyText(
  input: string | URL | Request,
  init: RequestInit | undefined,
  replayableBodyFactory: (() => ReadableStream<Uint8Array>) | undefined,
): Promise<string> {
  if (typeof init?.body === "string") return init.body;
  if (input instanceof Request) return await input.clone().text();
  if (replayableBodyFactory) return await new Response(replayableBodyFactory()).text();
  if (init?.body === undefined || init.body === null) return "";
  throw new Error("SuperGrok subscription request body must be replayable JSON text");
}

async function normalizeResponse(
  response: Response,
  audit: RequestAudit,
  onFinalContextUsage: ((usage: XaiFinalContextUsage) => void) | undefined,
): Promise<Response> {
  if (!response.ok) {
    const bytes = new Uint8Array(
      await readBodySettled(audit, response, () => response.arrayBuffer()),
    );
    const bounded =
      bytes.byteLength > MAX_ERROR_BODY_BYTES ? bytes.slice(0, MAX_ERROR_BODY_BYTES) : bytes;
    const headers = new Headers(response.headers);
    headers.set(XAI_SUBSCRIPTION_TRANSPORT_ERROR_HEADER, "1");
    await emitRequestEvent(audit, {
      phase: "failed",
      responseObserved: true,
      status: response.status,
      ...providerRequestIdFields(response.headers),
    });
    return new Response(bounded, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  if (!response.body) {
    await emitRequestEvent(audit, {
      phase: "completed",
      responseObserved: true,
      status: response.status,
      meaningfulOutput: false,
      ...providerRequestIdFields(response.headers),
    });
    return response;
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    const { value, normalized } = await readBodySettled(audit, response, async () => {
      const decoded: unknown = await response.json();
      const decodedEvent = normalizeXaiResponseEventJson({
        type: "response.completed",
        response: decoded,
      });
      emitContextUsage(decodedEvent.value, decodedEvent.finalContextTokens, onFinalContextUsage);
      return { value: decoded, normalized: decodedEvent };
    });
    const responseValue =
      normalized.value && typeof normalized.value === "object" && !Array.isArray(normalized.value)
        ? (normalized.value as Record<string, unknown>).response
        : value;
    audit.meaningfulOutput ||= hasMeaningfulXaiOutput(
      responseValue && typeof responseValue === "object"
        ? (responseValue as Record<string, unknown>).output
        : undefined,
    );
    await emitRequestEvent(audit, {
      phase: "completed",
      responseObserved: true,
      status: response.status,
      meaningfulOutput: audit.meaningfulOutput,
      ...providerRequestIdFields(response.headers),
    });
    return Response.json(responseValue, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  // Every valid event proves the stream is alive; only model progress proves
  // the generation is. Status events (`response.in_progress`) behind a wedged
  // generation would otherwise reset the silence bound forever, so model
  // progress is bounded separately, classified as every transport does.
  const progressScanner = new SseProgressScanner();
  let pending = "";
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let progressTimer: ReturnType<typeof setTimeout> | null = null;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let silenceStartedAt = performance.now();
  let lastModelProgressAt = silenceStartedAt;
  let streamSettled = false;
  const errorStream = (error: unknown) => {
    if (streamSettled || !controllerRef) return;
    streamSettled = true;
    controllerRef.error(error);
  };
  const closeStream = () => {
    if (streamSettled || !controllerRef) return;
    streamSettled = true;
    controllerRef.close();
  };
  const clearIdleTimer = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = null;
  };
  const clearTimers = () => {
    clearIdleTimer();
    if (progressTimer !== null) clearTimeout(progressTimer);
    progressTimer = null;
  };
  const timeOut = (timeoutClass: XaiStreamTimeoutClass) => {
    if (audit.terminal || !controllerRef) return;
    audit.terminal = true;
    clearTimers();
    const now = performance.now();
    const silenceDurationMs = Math.max(
      0,
      now - (timeoutClass === "progress_stream" ? lastModelProgressAt : silenceStartedAt),
    );
    const error = new XaiSubscriptionStreamIdleTimeoutError(
      audit.requestId,
      audit.eventCount > 0,
      audit.eventCount,
      audit.lastEventType,
      silenceDurationMs,
      timeoutClass,
    );
    void reader.cancel(error).catch(() => undefined);
    void emitRequestEvent(audit, {
      phase: "timed_out",
      responseObserved: audit.eventCount > 0,
      status: response.status,
      silenceDurationMs,
      timeoutClass,
      ...providerRequestIdFields(response.headers),
    }).then(
      () => errorStream(error),
      () => errorStream(error),
    );
  };
  const armIdleTimer = () => {
    clearIdleTimer();
    idleTimer = setTimeout(() => timeOut("idle_stream"), audit.streamIdleTimeoutMs);
    idleTimer.unref?.();
  };
  const armProgressTimer = () => {
    if (progressTimer !== null) clearTimeout(progressTimer);
    lastModelProgressAt = performance.now();
    progressTimer = setTimeout(() => timeOut("progress_stream"), audit.streamProgressTimeoutMs);
    progressTimer.unref?.();
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      silenceStartedAt = performance.now();
      armIdleTimer();
      // The progress window opens with the response itself.
      armProgressTimer();
    },
    async pull(controller) {
      if (audit.terminal) return;
      try {
        // A provider may split one SSE event across several network chunks. A
        // pull that returns without enqueueing anything can leave the pending
        // downstream read parked indefinitely in Bun, so keep reading until we
        // can satisfy it with at least one complete block (or settle the stream).
        while (!audit.terminal) {
          const chunk = await reader.read();
          if (audit.terminal) return;
          if (chunk.value && progressScanner.push(chunk.value)) armProgressTimer();
          pending += decoder.decode(chunk.value, { stream: !chunk.done });
          const parts = pending.split(/\r?\n\r?\n/);
          pending = parts.pop() ?? "";
          if (chunk.done && pending) {
            parts.push(pending);
            pending = "";
          }
          let enqueued = false;
          for (const part of parts) {
            const progress = sseProgress(part);
            if (!progress.valid) {
              controller.enqueue(
                encoder.encode(`${normalizeSseEvent(part, onFinalContextUsage)}\n\n`),
              );
              enqueued = true;
              continue;
            }
            clearIdleTimer();
            const now = performance.now();
            const interEventGapMs = Math.max(0, now - (audit.lastProgressAt ?? audit.startedAt));
            audit.eventCount = Math.min(Number.MAX_SAFE_INTEGER, audit.eventCount + 1);
            audit.lastEventType = progress.eventType;
            audit.lastProgressAt = now;
            if (!progress.eventType || !PREAMBLE_SSE_EVENT_TYPES.has(progress.eventType)) {
              if (progress.terminal !== "failed") audit.outputObserved = true;
            }
            observeMeaningfulOutput(audit, progress);
            silenceStartedAt = now;
            if (audit.eventCount === 1) {
              await emitRequestEvent(audit, {
                phase: "first_event",
                responseObserved: true,
                status: response.status,
                ...providerRequestIdFields(response.headers),
              });
            } else {
              emitDiagnosticEvent(audit, {
                phase: "progress",
                responseObserved: true,
                status: response.status,
                interEventGapMs,
                ...providerRequestIdFields(response.headers),
              });
            }
            if (progress.terminal === "failed") {
              audit.terminal = true;
              clearTimers();
              await reader.cancel().catch(() => undefined);
              const terminalError = xaiSseTerminalError(response, audit, progress);
              audit.refused =
                !audit.outputObserved &&
                (terminalError.status === 429 || CAPACITY_SSE_ERROR_CODES.has(terminalError.code));
              await emitRequestEvent(audit, {
                phase: "failed",
                responseObserved: true,
                status: response.status,
                ...providerRequestIdFields(response.headers),
              });
              errorStream(terminalError);
              return;
            }
            controller.enqueue(
              encoder.encode(`${normalizeSseEvent(part, onFinalContextUsage)}\n\n`),
            );
            enqueued = true;
            if (progress.terminal === "completed") {
              audit.terminal = true;
              clearTimers();
              await reader.cancel().catch(() => undefined);
              await emitRequestEvent(audit, {
                phase: "completed",
                responseObserved: true,
                status: response.status,
                meaningfulOutput: audit.meaningfulOutput,
                ...providerRequestIdFields(response.headers),
              });
              closeStream();
              return;
            }
            armIdleTimer();
          }
          if (chunk.done) {
            audit.terminal = true;
            clearTimers();
            await emitRequestEvent(audit, {
              phase: "failed",
              responseObserved: true,
              status: response.status,
              ...providerRequestIdFields(response.headers),
            });
            errorStream(new XaiSubscriptionStreamInterruptedError(audit.requestId));
            return;
          }
          if (enqueued) return;
        }
      } catch (error) {
        if (audit.terminal) {
          errorStream(error);
          return;
        }
        audit.terminal = true;
        clearTimers();
        await reader.cancel(error).catch(() => undefined);
        await emitRequestEvent(audit, {
          phase: "failed",
          responseObserved: true,
          status: response.status,
          ...providerRequestIdFields(response.headers),
        }).catch(() => undefined);
        errorStream(error);
      }
    },
    async cancel(reason) {
      streamSettled = true;
      if (!audit.terminal) {
        audit.terminal = true;
        clearTimers();
        await emitRequestEvent(audit, {
          phase: "failed",
          responseObserved: true,
          status: response.status,
          ...providerRequestIdFields(response.headers),
        }).catch(() => undefined);
      }
      await reader.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function observeMeaningfulOutput(audit: RequestAudit, progress: SseProgress): void {
  if (audit.meaningfulOutput || !progress.payload) return;
  if (progress.eventType === "response.output_item.done") {
    audit.meaningfulOutput = hasMeaningfulXaiOutput([progress.payload.item]);
  } else if (progress.terminal === "completed") {
    const final = progress.payload.response;
    audit.meaningfulOutput = hasMeaningfulXaiOutput(
      final && typeof final === "object" ? (final as Record<string, unknown>).output : undefined,
    );
  }
}

function sseProgress(block: string): SseProgress {
  for (const line of block.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    if (data === "[DONE]") {
      return { valid: true, eventType: "done", terminal: "completed", payload: null };
    }
    try {
      const parsed = JSON.parse(data) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { valid: false, eventType: null, terminal: null, payload: null };
      }
      const payload = parsed as Record<string, unknown>;
      const rawType = payload.type;
      if (typeof rawType !== "string" || !/^[a-z0-9_.-]{1,96}$/i.test(rawType)) {
        return { valid: false, eventType: null, terminal: null, payload: null };
      }
      const type = rawType;
      // The Agents SDK accepts either event as a finished response.
      if (type === "response.completed" || type === "response.done") {
        return { valid: true, eventType: type, terminal: "completed", payload };
      }
      if (
        type === "error" ||
        type === "response.incomplete" ||
        type === "response.failed" ||
        type === "response.error"
      ) {
        return { valid: true, eventType: type, terminal: "failed", payload };
      }
      return { valid: true, eventType: type, terminal: null, payload };
    } catch {
      return { valid: false, eventType: null, terminal: null, payload: null };
    }
  }
  return { valid: false, eventType: null, terminal: null, payload: null };
}

function boundedTerminalErrorField(
  value: unknown,
  maxBytes: number,
): { value?: string; truncated: boolean } {
  if (typeof value !== "string") return { truncated: false };
  const encoder = new TextEncoder();
  const encoded = encoder.encode(value);
  if (encoded.byteLength <= maxBytes) return { value, truncated: false };
  const markerBytes = encoder.encode(TERMINAL_ERROR_TRUNCATION_MARKER).byteLength;
  let prefixEnd = Math.max(0, maxBytes - markerBytes);
  while (prefixEnd > 0 && (encoded[prefixEnd]! & 0xc0) === 0x80) {
    prefixEnd -= 1;
  }
  return {
    value: `${new TextDecoder().decode(encoded.subarray(0, prefixEnd))}${TERMINAL_ERROR_TRUNCATION_MARKER}`,
    truncated: true,
  };
}

function recordOrNull(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function terminalErrorSource(
  payload: Record<string, unknown> | null,
  eventType: string | null,
): unknown {
  if (!payload) return null;
  if (eventType === "error" || eventType === "response.error") {
    return payload.error ?? payload;
  }
  const response = payload.response;
  if (response && typeof response === "object" && !Array.isArray(response)) {
    const nested = (response as Record<string, unknown>).error;
    if (nested !== undefined && nested !== null) return nested;
  }
  return payload.error ?? payload;
}

function xaiSseTerminalError(
  source: Response,
  audit: RequestAudit,
  progress: SseProgress,
): XaiSubscriptionStreamingTerminalError {
  const rawError = terminalErrorSource(progress.payload, progress.eventType);
  const record =
    rawError && typeof rawError === "object" && !Array.isArray(rawError)
      ? (rawError as Record<string, unknown>)
      : {};
  const eventTypeField = boundedTerminalErrorField(
    progress.eventType,
    MAX_TERMINAL_ERROR_FIELD_BYTES,
  );
  const rawCode =
    record.code ??
    (typeof record.type === "string" &&
    record.type !== eventTypeField.value &&
    record.type !== "error"
      ? record.type
      : undefined);
  const codeField = boundedTerminalErrorField(rawCode, MAX_TERMINAL_ERROR_FIELD_BYTES);
  const messageField = boundedTerminalErrorField(
    record.message ?? (typeof rawError === "string" ? rawError : undefined),
    MAX_TERMINAL_ERROR_MESSAGE_BYTES,
  );
  const eventType = eventTypeField.value ?? "error";
  const fallbackCode =
    eventType === "response.failed"
      ? "response_failed"
      : eventType === "response.incomplete"
        ? "response_incomplete"
        : "response_error";
  const terminalResponse = recordOrNull(
    recordOrNull(normalizeXaiResponseEventJson(progress.payload).value)?.response,
  );
  const incompleteReason = boundedTerminalErrorField(
    recordOrNull(terminalResponse?.incomplete_details)?.reason,
    MAX_TERMINAL_ERROR_FIELD_BYTES,
  ).value;
  const fallbackMessage =
    eventType === "response.incomplete"
      ? `The SuperGrok response was incomplete${incompleteReason ? ` (${incompleteReason})` : ""}`
      : eventType === "response.failed"
        ? "The SuperGrok response failed"
        : "The SuperGrok response stream reported an error";
  const message = messageField.value?.length ? messageField.value : fallbackMessage;
  let code = codeField.value?.length ? codeField.value : fallbackCode;
  const rateLimited =
    !NON_RETRYABLE_SSE_ERROR_CODES.has(code) &&
    isXaiSubscriptionRateLimitDiagnostic({ code, message });
  if (rateLimited && (code === fallbackCode || code === "response_error")) {
    code = "rate_limit_exceeded";
  }
  const status = rateLimited ? 429 : NON_RETRYABLE_SSE_ERROR_CODES.has(code) ? 400 : 502;
  const headers = new Headers(source.headers);
  headers.set("content-type", "application/json");
  headers.set(XAI_SUBSCRIPTION_TRANSPORT_ERROR_HEADER, "1");
  headers.set("x-should-retry", "false");
  headers.delete("content-length");
  headers.delete("content-encoding");
  const error = new XaiSubscriptionStreamingTerminalError({
    message,
    code,
    eventType,
    requestId: audit.requestId,
    status,
    diagnosticTruncated: eventTypeField.truncated || codeField.truncated || messageField.truncated,
    headers,
  });
  const usage = recordOrNull(terminalResponse?.usage);
  if (usage) {
    // The provider bills these tokens, and this event never reaches the
    // model. Not enumerable, so no log or stored failure copies it.
    Object.defineProperty(error, "terminalResponse", {
      value: {
        id: terminalResponse?.id,
        status:
          eventType === "response.incomplete" || terminalResponse?.status === "incomplete"
            ? "incomplete"
            : "failed",
        usage,
      },
      enumerable: false,
    });
  }
  return error;
}

/**
 * Read and decode a whole non-stream body; a failure still settles the
 * request once: refused for a definite error status, unknown otherwise (a
 * 200 was produced).
 */
async function readBodySettled<T>(
  audit: RequestAudit,
  response: Response,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    await emitRequestEvent(audit, {
      phase: "failed",
      responseObserved: true,
      status: response.status,
      ...providerRequestIdFields(response.headers),
    }).catch(() => undefined);
    throw error;
  }
}

function settleProviderRequest(
  audit: RequestAudit,
  outcome: XaiProviderRequestSettlement["outcome"],
): Promise<void> {
  if (!audit.admitted) return Promise.resolve();
  audit.settlement ??= (async () => {
    await audit.ctx.onProviderRequestSettled?.({
      requestId: audit.requestId,
      transportAttempt: audit.transportAttempt,
      outcome,
    });
  })();
  return audit.settlement;
}

/**
 * An HTTP error status the provider returned is a definite answer: no model
 * response was produced. Timeouts (408, 504) and conflicts (409) stay
 * ambiguous because the provider may still be processing the request; an
 * absent response is ambiguous too. The same rule as the Codex transport.
 */
function definiteErrorStatus(status: number | undefined): boolean {
  return (
    status !== undefined &&
    status >= 400 &&
    status < 600 &&
    status !== 408 &&
    status !== 409 &&
    status !== 504
  );
}

function boundedStreamIdleTimeout(value: number | undefined): number {
  const resolved = value ?? XAI_RESPONSE_STREAM_IDLE_TIMEOUT_MS;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > MAX_STREAM_IDLE_TIMEOUT_MS) {
    throw new RangeError("SuperGrok response stream idle timeout is invalid");
  }
  return resolved;
}

/** Valid events are a superset of progress: the progress bound is never shorter. */
function boundedStreamProgressTimeout(value: number | undefined, idleTimeoutMs: number): number {
  const resolved = value ?? XAI_RESPONSE_STREAM_PROGRESS_TIMEOUT_MS;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > MAX_STREAM_IDLE_TIMEOUT_MS) {
    throw new RangeError("SuperGrok response stream progress timeout is invalid");
  }
  return Math.max(idleTimeoutMs, resolved);
}

function providerRequestId(headers: Headers): string | undefined {
  return headers.get("x-request-id") ?? headers.get("request-id") ?? undefined;
}

function providerRequestIdFields(headers: Headers): { providerRequestId: string } | object {
  const value = providerRequestId(headers);
  return value ? { providerRequestId: value } : {};
}

function requestEventFor(
  audit: RequestAudit,
  event: Omit<
    XaiModelRequestEvent,
    | "requestId"
    | "transportAttempt"
    | "model"
    | "durationMs"
    | "streamIdleTimeoutMs"
    | "streamProgressTimeoutMs"
    | "eventCount"
    | "lastEventType"
    | "lastProgressDurationMs"
  >,
): XaiModelRequestEvent {
  const now = performance.now();
  return {
    requestId: audit.requestId,
    transportAttempt: audit.transportAttempt,
    model: audit.model,
    durationMs: Math.max(0, now - audit.startedAt),
    streamIdleTimeoutMs: audit.streamIdleTimeoutMs,
    streamProgressTimeoutMs: audit.streamProgressTimeoutMs,
    eventCount: audit.eventCount,
    ...(audit.lastEventType ? { lastEventType: audit.lastEventType } : {}),
    ...(audit.lastProgressAt !== null
      ? {
          lastProgressDurationMs: Math.max(0, audit.lastProgressAt - audit.startedAt),
        }
      : {}),
    ...event,
  };
}

function emitDiagnosticEvent(
  audit: RequestAudit,
  event: Parameters<typeof requestEventFor>[1],
): XaiModelRequestEvent {
  const observed = requestEventFor(audit, event);
  try {
    audit.ctx.onModelRequestDiagnostic?.(observed);
  } catch {
    // Diagnostics are in-memory and must never affect provider transport.
  }
  return observed;
}

async function emitRequestEvent(
  audit: RequestAudit,
  event: Parameters<typeof requestEventFor>[1],
): Promise<void> {
  if (event.phase === "completed" || event.phase === "failed" || event.phase === "timed_out") {
    if (audit.terminalEventEmitted) return;
    audit.terminalEventEmitted = true;
    // Custody settles before the audit sink, independently of its delivery.
    await settleProviderRequest(
      audit,
      audit.refused || definiteErrorStatus(event.status)
        ? "refused"
        : event.phase === "completed"
          ? "response_received"
          : "unknown",
    );
  }
  const observed = emitDiagnosticEvent(audit, event);
  await audit.ctx.onModelRequestEvent?.(observed);
}

function normalizeSseEvent(
  block: string,
  onFinalContextUsage: ((usage: XaiFinalContextUsage) => void) | undefined,
): string {
  const lines = block.split("\n");
  return lines
    .map((line) => {
      if (!line.startsWith("data:")) return line;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") return line;
      try {
        const normalized = normalizeXaiResponseEventJson(JSON.parse(data));
        emitContextUsage(normalized.value, normalized.finalContextTokens, onFinalContextUsage);
        return `data: ${JSON.stringify(normalized.value)}`;
      } catch {
        return line;
      }
    })
    .join("\n");
}

function emitContextUsage(
  value: unknown,
  finalContextTokens: number | null,
  sink: ((usage: XaiFinalContextUsage) => void) | undefined,
): void {
  if (finalContextTokens === null || !sink) return;
  const response =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>).response
      : null;
  const usage =
    response && typeof response === "object" && !Array.isArray(response)
      ? (response as Record<string, unknown>).usage
      : null;
  const context =
    usage && typeof usage === "object" && !Array.isArray(usage)
      ? (usage as Record<string, unknown>).context_details
      : null;
  if (!context || typeof context !== "object" || Array.isArray(context)) return;
  const inputTokens = Number((context as Record<string, unknown>).input_tokens);
  const outputTokens = Number((context as Record<string, unknown>).output_tokens);
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens)) return;
  try {
    sink({ inputTokens, outputTokens, totalTokens: finalContextTokens });
  } catch {
    // Usage observation must never alter model transport.
  }
}

export function isXaiSubscriptionTransportError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (current instanceof XaiSubscriptionStreamingTerminalError) return true;
    const value = current as Record<string, unknown>;
    const headers = value.headers;
    if (
      headers &&
      typeof headers === "object" &&
      typeof (headers as { get?: unknown }).get === "function" &&
      (headers as Headers).get(XAI_SUBSCRIPTION_TRANSPORT_ERROR_HEADER) === "1"
    ) {
      return true;
    }
    current = value.cause;
  }
  return false;
}
