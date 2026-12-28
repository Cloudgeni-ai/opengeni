// Shared persistent Responses transport. Provider adapters supply endpoint,
// authentication headers and metadata framing; pooling, continuation, lifecycle,
// failure evidence and diagnostics are identical for every adapter.
// HTTP keeps its existing connection reuse when a socket cannot carry a call.

import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { FetchLike } from "./index";
import { jsonBodySource } from "./json-body-source";
import { holdsServerOnlyResults, replayedResponsesItem } from "./responses-replay";

export { jsonBodySource, rememberJsonBodySource } from "./json-body-source";

// Capture the module's bootstrap context, not a chat request. Socket I/O and
// idle timers outlive turns and must not pin the opener's execution context.
const inConnectionScope = AsyncResource.bind(<T>(operation: () => T): T => operation());

/**
 * Response header naming how this transport carried a Responses request, so
 * the request audit can report it per request. Read with
 * {@link parseModelRequestTransport}.
 */
export const MODEL_TRANSPORT_HEADER = "x-opengeni-model-transport";
export const MODEL_SOCKET_FAILURE_HEADER = "x-opengeni-model-socket-failure";

/** Per-response server critical path, never the cumulative logical-turn totals. */
export type ResponsesServerTiming = {
  responsesPreInferenceMs?: number;
  engineWallMs?: number;
  responsesOtherMs?: number;
  responsesHarnessUnblockedMs?: number;
  clientToolPauseMs?: number;
  numEngineCalls?: number;
};

export type ModelSocketTiming = {
  /** Local transport entry through serialization/handshake to socket send. */
  transportPreparationMs?: number;
  /** Actual socket send to the first non-metadata response event. */
  sendToFirstEventMs?: number;
  server?: ResponsesServerTiming;
};

/**
 * Record-only WebSocket ping/pong evidence for one request, so a stalled
 * response can be told apart as a dead network path (pongs stopped) or a
 * provider stall behind a live socket (pongs kept coming). Nothing reads it to
 * decide anything: a ping never closes, retires or retries a connection, and a
 * pong never counts as response progress.
 */
export type ModelSocketLiveness = {
  /** Protocol pings this request sent: one as it starts, then one per interval while it streams. */
  pingsSent: number;
  /** Pongs that arrived while this request was in flight. */
  pongsReceived: number;
  /** Wall clock (ms since epoch) of the socket's latest pong, from any request; absent before its first. */
  lastPongAt?: number;
  /** Milliseconds from {@link lastPongAt} to the receipt that carries this snapshot. */
  msSinceLastPong?: number;
  /** How long the socket had been open when this request started. */
  socketAgeMs: number;
  /** How long the socket sat idle between its previous request and this one; absent for its first. */
  idleBeforeMs?: number;
};

/**
 * How one Responses request was carried. A WebSocket request either
 * opened its connection or reused a warm one, and sent either its full input
 * or only the items after the previous response on that connection (see
 * {@link continuationInput}). An HTTP request names why the
 * socket did not carry it: the request was not a streaming Responses POST, the
 * conversation's connection was busy, the server refused the handshake, or
 * the durable step owner selected HTTP for the rest of this turn. There are
 * no fallback cooldowns. `stream_dropped` remains readable for older receipts.
 * `unavailable` means no socket transport was installed.
 */
export type ModelRequestTransport =
  | {
      kind: "websocket";
      connection: "new" | "reused";
      input: "full" | "incremental";
      /** Milliseconds this request waited for its new connection's handshake. */
      handshakeMs?: number;
      /** Populated as events arrive; request receipts snapshot these diagnostics. */
      timing?: ModelSocketTiming;
      /** Ping/pong evidence, when the socket implementation supports pings. */
      liveness?: ModelSocketLiveness;
    }
  | {
      kind: "http";
      reason:
        | "not_eligible"
        | "connection_busy"
        | "turn_fallback"
        | "handshake_failed"
        | "stream_dropped"
        | "unavailable";
    };

const HTTP_REASONS = new Set([
  "not_eligible",
  "connection_busy",
  "turn_fallback",
  "handshake_failed",
  "stream_dropped",
  "unavailable",
]);

export function formatModelRequestTransport(transport: ModelRequestTransport): string {
  if (transport.kind === "http") return `http; reason=${transport.reason}`;
  const base = `websocket; connection=${transport.connection}; input=${transport.input}`;
  return transport.handshakeMs === undefined
    ? base
    : `${base}; handshake_ms=${Math.max(0, Math.round(transport.handshakeMs))}`;
}

/** The transport a response was carried over; null when it does not say. */
export function parseModelRequestTransport(
  value: string | null | undefined,
): ModelRequestTransport | null {
  if (!value) return null;
  const [kind, ...parameters] = value.split(";").map((part) => part.trim());
  const fields = new Map(
    parameters.map((parameter) => {
      const index = parameter.indexOf("=");
      return [parameter.slice(0, index), parameter.slice(index + 1)] as const;
    }),
  );
  if (kind === "websocket") {
    const connection = fields.get("connection");
    const input = fields.get("input") ?? "full";
    if (connection !== "new" && connection !== "reused") return null;
    if (input !== "full" && input !== "incremental") return null;
    const handshakeMs = Number(fields.get("handshake_ms") ?? Number.NaN);
    return Number.isFinite(handshakeMs) && handshakeMs >= 0
      ? { kind: "websocket", connection, input, handshakeMs }
      : { kind: "websocket", connection, input };
  }
  if (kind === "http") {
    const reason = fields.get("reason");
    return reason && HTTP_REASONS.has(reason)
      ? {
          kind: "http",
          reason: reason as Extract<ModelRequestTransport, { kind: "http" }>["reason"],
        }
      : null;
  }
  return null;
}

/**
 * A receipt copy of a request's transport. Later frames never mutate it, and
 * its liveness says how long ago the socket last answered a ping.
 */
export function snapshotModelRequestTransport(
  transport: ModelRequestTransport,
  at = Date.now(),
): ModelRequestTransport {
  const snapshot = structuredClone(transport);
  if (snapshot.kind === "websocket" && snapshot.liveness?.lastPongAt !== undefined)
    snapshot.liveness.msSinceLastPong = Math.max(0, at - snapshot.liveness.lastPongAt);
  return snapshot;
}

/** The same response, labelled with how it was carried. */
function withTransport(response: Response, transport: ModelRequestTransport): Response {
  const value = formatModelRequestTransport(transport);
  try {
    response.headers.set(MODEL_TRANSPORT_HEADER, value);
    return response;
  } catch {
    // A fetch response's headers can be immutable; carry the same body.
    const headers = new Headers(response.headers);
    headers.set(MODEL_TRANSPORT_HEADER, value);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

/** The subset of the WHATWG/Bun WebSocket this transport uses. */
export type ModelWebSocketLike = {
  readonly readyState: number;
  readonly handshakeStatus?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** Sends a protocol ping, where the implementation can (the `ws` package can). */
  ping?(): void;
  /** Subscribes to protocol events; only `pong` is used, and only to record it. */
  on?(event: "pong", listener: () => void): unknown;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
};

export type ModelWebSocketFactory = (
  url: string,
  headers: Record<string, string>,
) => ModelWebSocketLike;

export type ResponsesTransportOptions = {
  /** Opens a WebSocket with handshake headers; absent means HTTP only. */
  createSocket?: ModelWebSocketFactory | null;
  /** Close a connection that has carried no request for this long. */
  idleMs?: number;
  /** Never start a request on a connection older than this. */
  maxAgeMs?: number;
  connectTimeoutMs?: number;
  /** Record-only ping interval while a request streams. */
  pingIntervalMs?: number;
  now?: () => number;
  /** Provider framing and endpoint identity; lifecycle policy is shared. */
  endpoint: ResponsesWebSocketEndpoint;
};

const DEFAULT_IDLE_MS = 5 * 60_000;
// The backend retires connections after about an hour; never start a request
// on one that could be closed underneath it.
const DEFAULT_MAX_AGE_MS = 45 * 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_PING_INTERVAL_MS = 30_000;

// Per-request headers stay off the shared handshake: they would split every
// request onto its own connection, and the WebSocket protocol has no
// per-message equivalent the backend reads. The model SDK's own client
// telemetry headers (x-stainless-*) are not sent either, so a connection opened
// ahead of the first request has the same identity as the request itself.
const PER_REQUEST_HEADERS = new Set([
  "accept",
  "content-type",
  "content-length",
  "idempotency-key",
  "openai-beta",
]);

function isPerRequestHeader(name: string): boolean {
  return PER_REQUEST_HEADERS.has(name) || name.startsWith("x-stainless-");
}

/**
 * A Responses endpoint that also accepts WebSocket mode, and what its
 * handshake and `response.create` messages need.
 */
export type ResponsesWebSocketEndpoint = {
  /** Names the provider in transport errors, for example "Codex". */
  label: string;
  /** Streaming POSTs to matching URLs may be carried over the socket. */
  url: RegExp;
  /** `OpenAI-Beta` value the handshake carries, when the endpoint needs one. */
  beta?: string;
  /** HTTP-only body fields left out of `response.create` (WebSocket mode always streams). */
  httpOnlyFields?: readonly string[];
  /**
   * Provider request headers that, like {@link PER_REQUEST_HEADERS}, stay off
   * the handshake and out of the connection's identity (lower case).
   */
  perRequestHeaders?: readonly string[];
  /**
   * Give each conversation (see {@link withResponsesConversation}) its own
   * connection, and leave requests outside a conversation on HTTP. Needed
   * even when a side request carries the same session-affinity header. Only an
   * explicitly scoped conversation owns its persistent connection.
   */
  conversationScoped?: boolean;
  /** Connection-level framing that projects provider metadata into HTTP headers. */
  eventHeaders?: (event: Record<string, unknown>) => Array<[string, string]> | null;
};

/**
 * The OpenAI API (`/v1/responses`) and Azure OpenAI's v1 API
 * (`/openai/v1/responses`). Other OpenAI-compatible hosts (gateways, local
 * servers) are not assumed to support WebSocket mode and stay on HTTP.
 */
export const OPENAI_RESPONSES_WEBSOCKET_ENDPOINT: ResponsesWebSocketEndpoint = {
  label: "OpenAI",
  url: /^https:\/\/(?:api\.openai\.com\/v1|[a-z0-9-]+\.(?:openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com)\/openai\/v1)\/responses(?:\?|$)/i,
  httpOnlyFields: ["stream", "background"],
  conversationScoped: true,
};

export type ResponsesTransportDiagnostic = {
  phase: "prefix_ready_to_send" | "send" | "handshake" | "headers" | "terminal";
  position: "first" | "later";
  transport: ModelRequestTransport;
  durationMs: number;
  /** Transport termination, not the model's semantic outcome. HTTP consumers
   * may cancel after reading a successful terminal event but before wire EOF. */
  outcome?: "completed" | "failed" | "cancelled";
  inputBytes?: number;
  fullInputBytes?: number;
  promptTokens?: number;
  cachedTokens?: number;
};
type ResponsesTurn = {
  conversationId: string;
  requests: number;
  readyAt?: number;
  observe?: (event: ResponsesTransportDiagnostic) => void;
  httpOnly: boolean;
  onFallback?: () => void | Promise<void>;
  fallbackWrite?: Promise<void>;
};
const responsesConversation = new AsyncLocalStorage<ResponsesTurn>();
export function hasResponsesTurn(): boolean {
  return responsesConversation.getStore() !== undefined;
}
const continuationAdmission = new AsyncLocalStorage<(signal: AbortSignal) => Promise<void>>();
const dispatchObservation = new AsyncLocalStorage<(transport: ModelRequestTransport) => void>();
const warmupOnly = new AsyncLocalStorage<true>();

/**
 * Run `fn` so that a Responses request it makes only opens (warms) the current
 * conversation's connection with that request's exact URL and headers, and
 * resolves to an empty 204 response. Nothing is sent to the provider, over a
 * socket or HTTP: the provider client builds the headers exactly as for a real
 * request, so the first real request finds this connection.
 */
export function withResponsesWarmup<T>(fn: () => T): T {
  return warmupOnly.run(true, fn);
}

export function isResponsesWarmup(): boolean {
  return warmupOnly.getStore() === true;
}

/** The response a warm-up request resolves to; never a provider response. */
export function responsesWarmupResponse(): Response {
  return new Response(null, { status: 204 });
}

export function withModelTransportObservation<T>(
  observe: (transport: ModelRequestTransport) => void,
  fn: () => T,
): T {
  const previous = dispatchObservation.getStore();
  return dispatchObservation.run((transport) => {
    for (const observer of [previous, observe]) {
      try {
        observer?.(transport);
      } catch {
        /* Diagnostics never gate dispatch. */
      }
    }
  }, fn);
}

/** Preserve timeout classification while retaining the selected socket route. */
export function markModelSocketFailure(error: Error): void {
  if (isModelSocketTransportError(error)) return;
  const cause = new ModelSocketTransportError(
    "Persistent model socket did not complete",
    "response",
  );
  cause.cause = error.cause;
  error.cause = cause;
}

/** The custody owner settles a definitive continuation refusal and admits the
 * replacement physical request. No second request bypasses that boundary. */
export function withResponsesContinuationAdmission<T>(
  admit: (signal: AbortSignal) => Promise<void>,
  fn: () => T,
): T {
  // A provider custody owner outside the generic checkpoint wrapper remains
  // responsible for settlement and re-admission of the physical request.
  if (continuationAdmission.getStore()) return fn();
  return continuationAdmission.run(admit, fn);
}

/** One object per accepted turn, reused across all its model calls. */
export function createResponsesTurn(
  conversationId: string,
  observe?: ResponsesTurn["observe"],
  policy: { httpOnly?: boolean; onFallback?: () => void | Promise<void> } = {},
): ResponsesTurn {
  return {
    conversationId,
    requests: 0,
    httpOnly: policy.httpOnly ?? false,
    ...(policy.onFallback ? { onFallback: policy.onFallback } : {}),
    ...(observe ? { observe } : {}),
  };
}

/** A dropped transport, not a provider terminal. The durable model-step owner
 * decides whether to replay it; this layer never concatenates partial responses. */
export class ModelSocketTransportError extends Error {
  readonly status = 503;
  constructor(
    message: string,
    readonly phase: "handshake" | "response",
    readonly refused = false,
  ) {
    super(message);
    this.name = "ModelSocketTransportError";
  }
}

export function isModelSocketTransportError(error: unknown): boolean {
  const seen = new Set<unknown>();
  while (error && typeof error === "object" && !seen.has(error)) {
    if (error instanceof ModelSocketTransportError) return true;
    const headers = (error as { headers?: Headers }).headers;
    if (headers instanceof Headers && headers.get(MODEL_SOCKET_FAILURE_HEADER) === "1") return true;
    seen.add(error);
    error = (error as { cause?: unknown }).cause;
  }
  return false;
}

/** Instructions/tools have their final provider-normalized shape at this point. */
export function markResponsesPrefixReady(): void {
  const turn = responsesConversation.getStore();
  if (turn) turn.readyAt = performance.now();
}

/**
 * Run `fn` as part of one conversation, so its Responses requests share that
 * conversation's WebSocket connection (and can continue its previous response)
 * without sharing it with other conversations.
 */
export function withResponsesConversation<T>(
  conversation: string | ResponsesTurn | undefined,
  fn: () => T,
): T {
  return conversation
    ? responsesConversation.run(
        typeof conversation === "string" ? createResponsesTurn(conversation) : conversation,
        fn,
      )
    : responsesConversation.exit(fn);
}

/**
 * A Responses FetchLike that can also open a conversation's connection before
 * its first request. `warm` takes the URL and headers that request will carry;
 * it never throws, and the request reuses the connection (or waits for its
 * handshake to finish) instead of opening its own.
 */
export type ResponsesTransport = FetchLike & {
  warm(url: string, headers: HeadersInit): void;
};

const TERMINAL_EVENTS = new Set([
  "response.completed",
  "response.done",
  "response.failed",
  "response.incomplete",
  "response.error",
  "error",
]);

// Connection-level events that the SSE endpoint conveys as response headers.
const TIMING_EVENT = "responsesapi.websocket_timing";

function responseServerTiming(
  event: Record<string, unknown>,
  responseId: string | undefined,
): ResponsesServerTiming | undefined {
  const metrics = event.timing_metrics as Record<string, unknown> | undefined;
  if (!responseId || metrics?.response_id !== responseId) return undefined;
  const path = metrics.critical_path as Record<string, unknown> | undefined;
  if (path?.scope !== "response") return undefined;
  const result: ResponsesServerTiming = {};
  for (const [wire, key] of [
    ["responses_pre_inference_ms", "responsesPreInferenceMs"],
    ["engine_wall_ms", "engineWallMs"],
    ["responses_other_ms", "responsesOtherMs"],
    ["responses_harness_unblocked_ms", "responsesHarnessUnblockedMs"],
    ["client_tool_pause_ms", "clientToolPauseMs"],
    ["num_engine_calls", "numEngineCalls"],
  ] as const) {
    const value = path[wire];
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0 &&
      (key !== "numEngineCalls" || Number.isSafeInteger(value))
    )
      result[key] = value;
  }
  return Object.keys(result).length ? result : undefined;
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * The last completed response on a connection, which the backend keeps so the
 * next request may continue it with `previous_response_id` (even with
 * `store: false`) and send only its new input items.
 */
type ResponseChain = {
  /** SHA-256 of every request field except `input`. */
  shape: string;
  /** One SHA-256 per input item; never retain prompt bodies on idle sockets. */
  input: string[];
  /** The response's output items, as the model sees them. */
  output: string[];
  responseId: string;
};

const CONTINUATION_EXCLUDED_FIELDS = new Set(["input", "previous_response_id", "type"]);

function canonicalJson(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input && typeof input === "object") {
      const { toJSON } = input as { toJSON?: unknown };
      if (typeof toJSON === "function") return normalize(toJSON.call(input));
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>)
          .filter(([, child]) => child !== undefined)
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .map(([key, child]) => [key, normalize(child)]),
      );
    }
    return input;
  };
  return JSON.stringify(normalize(value));
}

function requestShape(payload: Record<string, unknown>): string {
  return fingerprint(
    Object.fromEntries(
      Object.entries(payload).filter(([key]) => !CONTINUATION_EXCLUDED_FIELDS.has(key)),
    ),
  );
}

/** What the next request on a connection is compared by. Throws when a field has no JSON form. */
function requestKeys(payload: Record<string, unknown>): { shape: string; input: string[] | null } {
  return {
    shape: requestShape(payload),
    input: Array.isArray(payload.input) ? payload.input.map(fingerprint) : null,
  };
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("base64");
}

/**
 * An item as replay sends it back, for comparing a response's output with the
 * input that replays it. Both sides go through {@link replayedResponsesItem},
 * the same normalization the Codex request normalizer applies on replay, so an
 * item of any type that differs only in what replay strips (its provider id,
 * its output-only status) continues the chain. Without this, every response
 * with an item the check did not know (image generation, an MCP call) ended
 * the chain, and the next request resent the full input for no reason.
 * Hosted calls whose results the backend keeps out of the item (see
 * {@link holdsServerOnlyResults}) are the exception: their response never
 * starts a chain, whatever the replay.
 *
 * Everything replay keeps still compares exactly: content, arguments, actions,
 * results, phase and a status the Responses input schema requires, so a real
 * difference still sends the full request. Beyond replay, only demonstrated SDK
 * round-trip equivalences are recognized: an empty reasoning summary and empty
 * output-text annotations and logprobs, which the SDK drops.
 */
function modelVisibleItem(item: unknown): string {
  const replayed = replayedResponsesItem(item);
  if (!replayed || typeof replayed !== "object" || Array.isArray(replayed))
    return fingerprint(replayed);
  const type = (replayed as Record<string, unknown>).type;
  const visible: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(replayed as Record<string, unknown>)) {
    if (key === "summary" && type === "reasoning" && Array.isArray(value) && value.length === 0)
      continue;
    visible[key] =
      key === "content" && Array.isArray(value)
        ? value.map((part) => {
            if (!part || typeof part !== "object" || Array.isArray(part)) return part;
            const rest = { ...part } as Record<string, unknown>;
            if (rest.type !== "output_text") return part;
            for (const field of ["annotations", "logprobs"]) {
              if (Array.isArray(rest[field]) && rest[field].length === 0) delete rest[field];
            }
            return rest;
          })
        : value;
  }
  return fingerprint(visible);
}

/**
 * The input items a request adds after the previous response on its
 * connection, or null when it does not continue that response exactly: the
 * same request fields, the previous input unchanged, then the previous
 * response's output as the model saw it, then at least one new item.
 */
export function continuationInput(
  chain: Pick<ResponseChain, "shape" | "input" | "output">,
  payload: Record<string, unknown>,
  input: readonly string[],
  shape = requestShape(payload),
): number | null {
  if (payload.previous_response_id != null || payload.conversation != null) return null;
  if (shape !== chain.shape) return null;
  const items = payload.input as unknown[];
  const continued = chain.input.length + chain.output.length;
  if (items.length <= continued) return null;
  for (let index = 0; index < chain.input.length; index += 1) {
    if (input[index] !== chain.input[index]) return null;
  }
  for (let index = 0; index < chain.output.length; index += 1) {
    if (modelVisibleItem(items[chain.input.length + index]) !== chain.output[index]) return null;
  }
  return continued;
}

/** The backend no longer holds the response a continuation named. */
function previousResponseRefused(event: Record<string, unknown>): boolean {
  if (event.status !== 400) return false;
  const error = event.error;
  if (!error || typeof error !== "object") return false;
  const { code, param, message } = error as Record<string, unknown>;
  return (
    param === "previous_response_id" ||
    code === "previous_response_not_found" ||
    (typeof message === "string" && message.includes("previous_response_id"))
  );
}

type Connection = {
  key: string;
  slot: string;
  socket: ModelWebSocketLike;
  openedAt: number;
  busy: boolean;
  closed: boolean;
  /** Requests this connection has started carrying. */
  requests: number;
  /**
   * The model of its first request; null before that. A provider may bind a
   * connection to that model and keep answering with it whatever later requests
   * name, so a connection never carries a request for another model.
   */
  model: string | null;
  /** Opened ahead of its first request by {@link ResponsesTransport.warm}. */
  warmed: boolean;
  /** The response the next request may continue; null after anything else. */
  chain: ResponseChain | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** Receives every message while a request is in flight. */
  onEvent: ((event: Record<string, unknown>) => void) | null;
  /** Receives the close of the socket while a request is in flight. */
  onClose: ((reason: Error) => void) | null;
  /** Wall clock of the socket's latest pong. */
  lastPongAt: number | null;
  /** When the socket last finished carrying a request. */
  idleSince: number | null;
  /** The in-flight request's ping/pong record; null while idle. */
  liveness: ModelSocketLiveness | null;
  pingTimer: ReturnType<typeof setInterval> | null;
};

export function nodeWebSocketFactory(): ModelWebSocketFactory {
  // An explicit package file bypasses Bun's built-in `ws` shim. Its native
  // socket retains the largest sent frame for the lifetime of the connection.
  // The JS implementation releases sent frames after the TCP write drains.
  const require = createRequire(import.meta.url);
  const Socket = require(
    join(dirname(require.resolve("ws/package.json")), "index.js"),
  ) as typeof import("ws").WebSocket;
  return (url, headers) => {
    const socket = new Socket(url, { headers, perMessageDeflate: false });
    socket.on("unexpected-response", (_request, response) => {
      Object.defineProperty(socket, "handshakeStatus", { value: response.statusCode });
      response.resume();
      socket.terminate();
    });
    return socket as unknown as ModelWebSocketLike;
  };
}

function eventData(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  return null;
}

/**
 * The request body as text when it is a complete JSON body the socket can
 * carry (a string, bytes, or the client's replayable stream). Anything else,
 * such as form data, stays on HTTP untouched.
 */
async function requestBodyText(body: RequestInit["body"] | undefined): Promise<string | null> {
  if (typeof body === "string") return body;
  if (
    body instanceof ReadableStream ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer ||
    body instanceof Blob
  ) {
    return await new Response(body).text();
  }
  return null;
}

/** A Responses request as this transport uses it. */
type SocketRequest = {
  /** The request's fields, or null when its body isn't a JSON object. */
  payload: Record<string, unknown> | null;
  /** The body's text, for HTTP. Built when asked for and never kept here. */
  text: () => Promise<string>;
};

function jsonObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function requestModel(payload: Record<string, unknown> | null | undefined): string | null {
  return typeof payload?.model === "string" ? payload.model : null;
}

/** The request as the model client's own object, when its body stream names one. */
function sourceRequest(body: RequestInit["body"] | undefined): SocketRequest | null {
  const payload = jsonObject(jsonBodySource(body)?.source);
  return payload && typeof payload.toJSON !== "function"
    ? { payload, text: async () => (await requestBodyText(body))! }
    : null;
}

/** The request parsed from its body's text, or null when the body isn't text. */
function textRequest(text: string | null): SocketRequest | null {
  if (text === null) return null;
  let payload: Record<string, unknown> | null = null;
  try {
    payload = jsonObject(JSON.parse(text));
  } catch {
    // Not JSON: HTTP sends it as it is.
  }
  return { payload, text: async () => text };
}

/** Translate the WebSocket rate-limit event into the SSE endpoint's headers. */
export function metadataHeaders(event: Record<string, unknown>): Array<[string, string]> {
  const headers = event.headers;
  if (!headers || typeof headers !== "object") return [];
  return Object.entries(headers as Record<string, unknown>).flatMap(([name, value]) =>
    HEADER_NAME.test(name) && typeof value === "string" && !/[\r\n]/.test(value)
      ? [[name.toLowerCase(), value] as [string, string]]
      : [],
  );
}

function sseBlock(event: Record<string, unknown>): Uint8Array {
  const type = typeof event.type === "string" ? event.type : "message";
  return new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function requestUrl(input: string | URL | Request): string | null {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return null;
}

async function waitForConnection<T>(pending: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return pending;
  return await new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function responsesTransport(
  http: FetchLike,
  options: ResponsesTransportOptions,
): ResponsesTransport {
  const createSocket =
    options.createSocket === undefined ? nodeWebSocketFactory() : options.createSocket;
  if (!createSocket) {
    return Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        // No socket to open: a warm-up has nothing to do and sends nothing.
        if (isResponsesWarmup()) return responsesWarmupResponse();
        dispatchObservation.getStore()?.({ kind: "http", reason: "unavailable" });
        return await http(input, init);
      },
      {
        warm: () => undefined,
      },
    );
  }
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const endpoint = options.endpoint;
  const pool = new Map<string, Connection>();
  const slots = new Map<string, string>();
  // Every opener joins the same handshake, including simultaneous cold calls.
  const warming = new Map<string, Promise<Connection>>();

  // Pings are measurement only. A failed ping is ignored, a missing pong is
  // only recorded, and neither reaches the request's events or timers.
  const ping = (connection: Connection) => {
    const liveness = connection.liveness;
    if (!liveness || connection.closed) return;
    try {
      connection.socket.ping?.();
      liveness.pingsSent += 1;
    } catch {
      // Not open any more; the close event settles the request.
    }
  };

  const stopPinging = (connection: Connection) => {
    if (connection.pingTimer) clearInterval(connection.pingTimer);
    connection.pingTimer = null;
    connection.liveness = null;
  };

  /** Record pings for the request starting on this connection, when the socket can ping. */
  const startPinging = (connection: Connection): ModelSocketLiveness | undefined => {
    stopPinging(connection);
    if (typeof connection.socket.ping !== "function") return undefined;
    const at = now();
    const liveness: ModelSocketLiveness = {
      pingsSent: 0,
      pongsReceived: 0,
      ...(connection.lastPongAt === null ? {} : { lastPongAt: connection.lastPongAt }),
      socketAgeMs: Math.max(0, at - connection.openedAt),
      ...(connection.idleSince === null
        ? {}
        : { idleBeforeMs: Math.max(0, at - connection.idleSince) }),
    };
    connection.liveness = liveness;
    ping(connection);
    connection.pingTimer = inConnectionScope(() =>
      setInterval(() => ping(connection), pingIntervalMs),
    );
    (connection.pingTimer as { unref?: () => void }).unref?.();
    return liveness;
  };

  const retire = (connection: Connection) => {
    if (connection.idleTimer) clearTimeout(connection.idleTimer);
    connection.idleTimer = null;
    stopPinging(connection);
    connection.chain = null;
    connection.onEvent = null;
    connection.onClose = null;
    if (pool.get(connection.key) === connection) {
      pool.delete(connection.key);
      if (slots.get(connection.slot) === connection.key) slots.delete(connection.slot);
    }
    if (!connection.closed) {
      connection.closed = true;
      try {
        connection.socket.close(1000, "done");
      } catch {
        // Already closing.
      }
    }
  };

  const release = (connection: Connection) => {
    connection.busy = false;
    connection.onEvent = null;
    connection.onClose = null;
    stopPinging(connection);
    // A fresh connection is released once after its handshake; only a request
    // starts the idle gap the next request reports.
    if (connection.requests > 0) connection.idleSince = now();
    if (connection.closed) return;
    if (connection.idleTimer) clearTimeout(connection.idleTimer);
    connection.idleTimer = inConnectionScope(() => setTimeout(() => retire(connection), idleMs));
    (connection.idleTimer as { unref?: () => void }).unref?.();
  };

  const connect = (url: string, key: string, slot: string, headers: Record<string, string>) =>
    inConnectionScope(
      () =>
        new Promise<Connection>((resolve, reject) => {
          let socket: ModelWebSocketLike;
          try {
            socket = createSocket(url, headers);
          } catch {
            reject(
              new ModelSocketTransportError(
                `${endpoint.label} response WebSocket could not open`,
                "handshake",
              ),
            );
            return;
          }
          const connection: Connection = {
            key,
            slot,
            socket,
            openedAt: now(),
            busy: false,
            closed: false,
            requests: 0,
            model: null,
            warmed: false,
            chain: null,
            idleTimer: null,
            onEvent: null,
            onClose: null,
            lastPongAt: null,
            idleSince: null,
            liveness: null,
            pingTimer: null,
          };
          try {
            socket.on?.("pong", () => {
              const at = Date.now();
              connection.lastPongAt = at;
              if (connection.liveness) {
                connection.liveness.pongsReceived += 1;
                connection.liveness.lastPongAt = at;
              }
            });
          } catch {
            // Pongs are only recorded; a socket without them still carries requests.
          }
          let opened = false;
          const timer = setTimeout(() => {
            if (opened) return;
            connection.closed = true;
            try {
              socket.close();
            } catch {
              // Never opened.
            }
            reject(
              new ModelSocketTransportError(
                `${endpoint.label} response WebSocket handshake timed out`,
                "handshake",
              ),
            );
          }, connectTimeoutMs);
          socket.onopen = () => {
            if (connection.closed) {
              socket.close();
              return;
            }
            opened = true;
            clearTimeout(timer);
            resolve(connection);
          };
          socket.onerror = () => {
            // A close event always follows and settles the state.
          };
          socket.onclose = (event) => {
            clearTimeout(timer);
            connection.closed = true;
            if (pool.get(key) === connection) {
              pool.delete(key);
              if (slots.get(slot) === key) slots.delete(slot);
            }
            if (connection.idleTimer) clearTimeout(connection.idleTimer);
            stopPinging(connection);
            if (!opened) {
              reject(
                new ModelSocketTransportError(
                  `${endpoint.label} response WebSocket handshake failed (${event?.code ?? "closed"})`,
                  "handshake",
                  socket.handshakeStatus !== undefined &&
                    // A redirect also refuses this upgrade. Never follow it:
                    // providers can put credentials in the Location URL.
                    socket.handshakeStatus >= 300 &&
                    socket.handshakeStatus < 500 &&
                    socket.handshakeStatus !== 429,
                ),
              );
              return;
            }
            const onClose = connection.onClose;
            connection.chain = null;
            connection.onEvent = null;
            connection.onClose = null;
            onClose?.(
              new ModelSocketTransportError(
                `${endpoint.label} response WebSocket closed before the response finished (${event?.code ?? "closed"})`,
                "response",
              ),
            );
          };
          socket.onmessage = (message) => {
            const text = eventData(message.data);
            if (text === null) return;
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch {
              return;
            }
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              connection.onEvent?.(parsed as Record<string, unknown>);
            }
          };
        }),
    );

  const identity = (url: string, headers: HeadersInit | undefined) => {
    const handshake: Record<string, string> = {};
    for (const [name, value] of new Headers(headers).entries()) {
      if (!isPerRequestHeader(name) && !endpoint.perRequestHeaders?.includes(name))
        handshake[name] = value;
    }
    if (endpoint.beta) handshake["openai-beta"] = endpoint.beta;
    const wsUrl = url.replace(/^https:/, "wss:");
    const turn = responsesConversation.getStore();
    if (endpoint.conversationScoped && !turn) return null;
    const conversation = turn?.conversationId ?? handshake.session_id;
    return {
      wsUrl,
      handshake,
      slot: fingerprint([wsUrl, conversation ?? Object.entries(handshake).sort()]),
      key: fingerprint([
        wsUrl,
        Object.entries(handshake).sort(),
        ...(conversation ? [conversation] : []),
      ]),
    };
  };

  // The pooled connection a request for this model may start on, retiring one
  // that closed, aged out or belongs to another model.
  const pooled = (key: string, model: string | null): Connection | undefined => {
    const connection = pool.get(key);
    if (!connection || connection.busy) return connection;
    const otherModel = model !== null && connection.model !== null && connection.model !== model;
    if (connection.closed || now() - connection.openedAt > maxAgeMs || otherModel) {
      retire(connection);
      return undefined;
    }
    return connection;
  };

  const open = (target: NonNullable<ReturnType<typeof identity>>, warmed: boolean) => {
    const { wsUrl, key, slot, handshake } = target;
    const pending = warming.get(key);
    if (pending) return pending;
    slots.set(slot, key);
    const turn = responsesConversation.getStore();
    const opening = connect(wsUrl, key, slot, handshake).then(
      (connection) => {
        if (connection.closed) {
          if (slots.get(slot) === key) slots.delete(slot);
          throw new ModelSocketTransportError(
            `${endpoint.label} response WebSocket closed during handshake`,
            "handshake",
          );
        }
        connection.warmed = warmed;
        pool.set(key, connection);
        release(connection);
        return connection;
      },
      async (error) => {
        if (slots.get(slot) === key) slots.delete(slot);
        if (error instanceof ModelSocketTransportError && error.refused && turn) {
          turn.httpOnly = true;
          turn.fallbackWrite ??= Promise.resolve().then(() => turn.onFallback?.());
          await turn.fallbackWrite;
        }
        throw error;
      },
    );
    warming.set(key, opening);
    void opening
      .finally(() => {
        if (warming.get(key) === opening) warming.delete(key);
      })
      .catch(() => undefined);
    return opening;
  };

  const prepareSlot = (target: NonNullable<ReturnType<typeof identity>>) => {
    const previous = slots.get(target.slot);
    if (previous && previous !== target.key) {
      const connection = pool.get(previous);
      if (connection?.busy || warming.has(previous)) return false;
      if (connection) retire(connection);
    }
    return true;
  };

  const warm = (url: string, headers: HeadersInit, model: string | null = null): void => {
    try {
      if (!endpoint.url.test(url)) return;
      const target = identity(url, headers);
      if (!target) return;
      if (!prepareSlot(target)) return;
      const { key } = target;
      if (responsesConversation.getStore()?.httpOnly || pooled(key, model) || warming.has(key))
        return;
      void open(target, true).catch(() => undefined);
    } catch {
      // Warming is an optimization; the request opens its own connection.
    }
  };

  const send = async (input: string | URL | Request, init?: RequestInit) => {
    const signal = init?.signal ?? null;
    signal?.throwIfAborted();
    const url = requestUrl(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body;
    if (isResponsesWarmup()) {
      if (url && method === "POST")
        warm(url, init?.headers ?? {}, requestModel(sourceRequest(body)?.payload));
      return responsesWarmupResponse();
    }
    if (!url || method !== "POST" || !endpoint.url.test(url)) {
      dispatchObservation.getStore()?.({ kind: "http", reason: "not_eligible" });
      return await http(input, init);
    }
    const turn = responsesConversation.getStore();
    const position = turn && turn.requests++ === 0 ? "first" : "later";
    const startedAt = performance.now();
    const observe = (event: Omit<ResponsesTransportDiagnostic, "position">) => {
      try {
        turn?.observe?.({ ...event, position });
      } catch {
        /* Observation never gates dispatch. */
      }
    };
    // A response can stream for minutes. While it does, this request keeps the
    // model client's own object, never the body's text or a parsed copy of it.
    let request = sourceRequest(body) ?? textRequest(await requestBodyText(body));
    const viaHttp = async (
      reason: Extract<ModelRequestTransport, { kind: "http" }>["reason"],
    ): Promise<Response> => {
      const transport = { kind: "http", reason } as const;
      const text = await request?.text();
      const httpInit =
        text === undefined || typeof body === "string" ? init : { ...init, body: text };
      await turn?.fallbackWrite;
      dispatchObservation.getStore()?.(transport);
      let response: Response;
      try {
        response = withTransport(await http(input, httpInit), transport);
      } catch (error) {
        observe({
          phase: "terminal",
          transport,
          durationMs: performance.now() - startedAt,
          outcome: "failed",
        });
        throw error;
      }
      observe({ phase: "headers", transport, durationMs: performance.now() - startedAt });
      if (!turn?.observe || !response.body) return response;
      const reader = response.body.getReader();
      let settled = false;
      const settle = (outcome: NonNullable<ResponsesTransportDiagnostic["outcome"]>) => {
        if (settled) return;
        settled = true;
        observe({
          phase: "terminal",
          transport,
          durationMs: performance.now() - startedAt,
          outcome,
        });
      };
      return new Response(
        new ReadableStream({
          async pull(controller) {
            try {
              const chunk = await reader.read();
              if (chunk.done) {
                settle(response.ok ? "completed" : "failed");
                reader.releaseLock();
                controller.close();
              } else controller.enqueue(chunk.value);
            } catch (error) {
              settle("failed");
              reader.releaseLock();
              controller.error(error);
            }
          },
          async cancel(cancelReason) {
            // A reader may stop at response.completed without draining to EOF.
            // Cancellation alone proves neither model success nor failure.
            settle("cancelled");
            try {
              await reader.cancel(cancelReason);
            } finally {
              reader.releaseLock();
            }
          },
        }),
        { status: response.status, statusText: response.statusText, headers: response.headers },
      );
    };
    if (request?.payload?.stream !== true) return await viaHttp("not_eligible");

    const target = identity(url, init?.headers);
    if (!target) return await viaHttp("not_eligible");
    if (turn?.httpOnly) return await viaHttp("turn_fallback");
    let payload = request.payload;
    let keys: ReturnType<typeof requestKeys>;
    try {
      keys = requestKeys(payload);
    } catch {
      // The object holds a value JSON has no form for (a bigint, a cycle). The
      // client's encoder converts those, so read what it wrote.
      request = textRequest(await requestBodyText(body));
      if (!request?.payload) return await viaHttp("not_eligible");
      payload = request.payload;
      keys = requestKeys(payload);
    }
    if (!prepareSlot(target)) return await viaHttp("connection_busy");
    const { key } = target;
    let handshakeMs: number | undefined;
    const opening = warming.get(key);
    if (opening && !pool.has(key)) {
      // This conversation's connection is already being opened; wait for it
      // rather than racing a second handshake.
      const waitStartedAt = now();
      try {
        await waitForConnection(opening, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ModelSocketTransportError && error.refused)
          return await viaHttp("handshake_failed");
        throw error;
      }
      handshakeMs = now() - waitStartedAt;
    }
    if (turn?.httpOnly) return await viaHttp("turn_fallback");

    signal?.throwIfAborted();
    const model = requestModel(payload);
    let connection = pooled(key, model);
    if (connection?.busy) return await viaHttp("connection_busy");
    if (connection?.warmed && connection.requests === 0) {
      // The first request on a connection opened ahead of it waited only for
      // whatever of the handshake was still left.
      handshakeMs ??= 0;
    } else if (connection) {
      handshakeMs = undefined;
    }
    if (!connection) {
      const handshakeStartedAt = now();
      let opened: Connection;
      try {
        opened = await waitForConnection(open(target, false), signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ModelSocketTransportError && error.refused)
          return await viaHttp("handshake_failed");
        throw error;
      }
      signal?.throwIfAborted();
      connection = opened;
      handshakeMs = now() - handshakeStartedAt;
      if (connection.busy) return await viaHttp("connection_busy");
    }
    const active = connection;
    // Continue the connection's previous response when this request extends
    // it exactly; otherwise send the full request. Either way the chain is
    // consumed here and only a completed response re-establishes it.
    const fullInput = Array.isArray(payload.input) ? (payload.input as unknown[]) : null;
    const chain = active.chain;
    active.chain = null;
    const continued =
      chain && fullInput && keys.input
        ? continuationInput(chain, payload, keys.input, keys.shape)
        : null;
    const transport: Extract<ModelRequestTransport, { kind: "websocket" }> = {
      kind: "websocket",
      connection: active.requests === 0 ? "new" : "reused",
      input: continued === null ? "full" : "incremental",
      // Only the request that waited for this handshake reports it; a request
      // that joined a connection another request opened waited for none.
      ...(handshakeMs !== undefined && connection.requests === 0 ? { handshakeMs } : {}),
    };
    active.requests += 1;
    active.model ??= model;
    active.busy = true;
    if (active.idleTimer) clearTimeout(active.idleTimer);
    active.idleTimer = null;
    const liveness = startPinging(active);
    if (liveness) transport.liveness = liveness;
    if (handshakeMs !== undefined)
      observe({ phase: "handshake", transport, durationMs: handshakeMs });

    return await new Promise<Response>((resolve, reject) => {
      const admitContinuation = continuationAdmission.getStore();
      const headers = new Headers({ "content-type": "text/event-stream" });
      const output = new Map<number, unknown>();
      let validOutput = true;
      let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
      let started = false;
      let answered: Response | undefined;
      let finished = false;
      let continuationPending: Promise<void> | null = null;
      let preparationStartedAt = startedAt;
      let sentAt: number | undefined;
      let responseId: string | undefined;
      const continuationAbort = new AbortController();
      let cacheUsage: Pick<ResponsesTransportDiagnostic, "promptTokens" | "cachedTokens"> = {};
      const pending: Uint8Array[] = [];

      const finish = (error?: unknown, successful = error === undefined) => {
        if (finished) return;
        if (continuationPending) {
          // Closing cannot outrun an in-flight custody reservation. The owner
          // joins admission and settles a newly admitted, unsent request first.
          if (error !== undefined) continuationAbort.abort(error);
          void continuationPending.then(
            () => finish(error, successful),
            (admissionError) => finish(admissionError, false),
          );
          return;
        }
        finished = true;
        observe({
          phase: "terminal",
          transport,
          durationMs: performance.now() - startedAt,
          outcome: successful ? "completed" : "failed",
          ...cacheUsage,
        });
        signal?.removeEventListener("abort", onAbort);
        if (error !== undefined) {
          // The provider may still be working on a request we can no longer
          // follow; that socket is never reused.
          retire(active);
          active.busy = false;
          if (started) controller?.error(error);
          else reject(error);
          return;
        }
        release(active);
        try {
          controller?.close();
        } catch {
          // The reader already cancelled.
        }
      };
      const onAbort = AsyncResource.bind(() =>
        finish(signal?.reason ?? new Error("Model request aborted")),
      );
      signal?.addEventListener("abort", onAbort, { once: true });

      const stream = new ReadableStream<Uint8Array>({
        start(streamController) {
          controller = streamController;
          for (const block of pending.splice(0)) streamController.enqueue(block);
          if (finished) streamController.close();
        },
        cancel() {
          if (!finished) finish(new Error("Model response stream cancelled"));
        },
      });

      const begin = (status = 200, errorBody?: string) => {
        started = true;
        if (sentAt !== undefined) {
          transport.timing = {
            ...transport.timing,
            sendToFirstEventMs: Math.max(0, performance.now() - sentAt),
          };
        }
        observe({ phase: "headers", transport, durationMs: performance.now() - startedAt });
        headers.set(MODEL_TRANSPORT_HEADER, formatModelRequestTransport(transport));
        if (errorBody !== undefined) {
          headers.set("content-type", "application/json");
          resolve(new Response(errorBody, { status, headers }));
          return;
        }
        answered = new Response(stream, { status, headers });
        resolve(answered);
      };

      const sendMessage = (message: Record<string, unknown>) => {
        if (finished) return;
        try {
          const fields = { ...message };
          for (const field of endpoint.httpOnlyFields ?? []) delete fields[field];
          const encoded = JSON.stringify({ ...fields, type: "response.create" });
          if (turn?.readyAt !== undefined) {
            observe({
              phase: "prefix_ready_to_send",
              transport,
              durationMs: performance.now() - turn.readyAt,
            });
            delete turn.readyAt;
          }
          observe({
            phase: "send",
            transport,
            durationMs: 0,
            inputBytes: Buffer.byteLength(encoded),
            fullInputBytes:
              transport.input === "full"
                ? Buffer.byteLength(encoded)
                : Buffer.byteLength(JSON.stringify(payload)),
          });
          sentAt = performance.now();
          responseId = undefined;
          transport.timing = { transportPreparationMs: Math.max(0, sentAt - preparationStartedAt) };
          dispatchObservation.getStore()?.(transport);
          active.socket.send(encoded);
        } catch {
          finish(
            new ModelSocketTransportError(
              `${endpoint.label} response WebSocket send failed`,
              "response",
            ),
          );
        }
      };

      active.onClose = AsyncResource.bind((error: Error) => {
        // The socket closed while this response was still streaming.
        finish(error);
      });
      // A socket outlives turns. Its emitter's context belongs to the opener,
      // never to a later request's custody, cancellation or dispatch checkpoint.
      active.onEvent = AsyncResource.bind((event: Record<string, unknown>) => {
        if (finished) return;
        const type = typeof event.type === "string" ? event.type : "";
        const eventHeaders = endpoint.eventHeaders?.(event);
        if (eventHeaders) {
          // Metadata has no fixed place among the events. What arrives after
          // the first one still reaches the response the caller holds.
          for (const [name, value] of eventHeaders) (answered?.headers ?? headers).set(name, value);
          return;
        }
        if (type === TIMING_EVENT) {
          const server = responseServerTiming(event, responseId);
          if (server) transport.timing = { ...transport.timing, server };
          return;
        }
        const eventResponseId = (event.response as { id?: unknown } | undefined)?.id;
        if (responseId === undefined && typeof eventResponseId === "string")
          responseId = eventResponseId;
        if (
          !started &&
          type === "error" &&
          transport.input === "incremental" &&
          previousResponseRefused(event)
        ) {
          // A definitive refusal before any event reaches the caller permits
          // full input, but it is a new physical request: settle/re-admit first.
          const resumeEvents = active.onEvent;
          active.onEvent = null;
          const pendingAdmission = (async () => {
            await admitContinuation?.(continuationAbort.signal);
            continuationAbort.signal.throwIfAborted();
            if (finished) return;
            signal?.throwIfAborted();
            // Like the first transport entry, replacement preparation begins
            // after custody admission, not during the refused request's wait.
            preparationStartedAt = performance.now();
            transport.input = "full";
            active.onEvent = resumeEvents;
            sendMessage(payload);
          })();
          continuationPending = pendingAdmission;
          void pendingAdmission.then(
            () => {
              continuationPending = null;
            },
            (error) => {
              continuationPending = null;
              finish(error);
            },
          );
          return;
        }
        if (!started && type === "error" && typeof event.status === "number") {
          // The SSE endpoint answers a refused request with an HTTP error and a
          // JSON body; keep that shape so limits and auth stay classified.
          for (const [name, value] of metadataHeaders(event)) headers.set(name, value);
          const status = event.status >= 400 && event.status < 600 ? event.status : 500;
          begin(status, JSON.stringify({ error: event.error ?? null }));
          // The connection stays usable after a refused request.
          finished = true;
          observe({
            phase: "terminal",
            transport,
            durationMs: performance.now() - startedAt,
            outcome: "failed",
          });
          signal?.removeEventListener("abort", onAbort);
          release(active);
          return;
        }
        if (!started) begin();
        if (type === "response.output_item.done" && event.item !== undefined) {
          const index = event.output_index;
          if (
            typeof index !== "number" ||
            !Number.isSafeInteger(index) ||
            index < 0 ||
            output.has(index)
          )
            validOutput = false;
          else output.set(index, event.item);
        }
        if (type === "response.completed" || type === "response.done") {
          const response = event.response as Record<string, unknown> | undefined;
          const usage = response?.usage as
            | { input_tokens?: number; input_tokens_details?: { cached_tokens?: number } }
            | undefined;
          if (
            Number.isSafeInteger(usage?.input_tokens) &&
            usage!.input_tokens! > 0 &&
            Number.isSafeInteger(usage?.input_tokens_details?.cached_tokens) &&
            usage!.input_tokens_details!.cached_tokens! >= 0
          ) {
            cacheUsage = {
              promptTokens: usage!.input_tokens!,
              cachedTokens: usage!.input_tokens_details!.cached_tokens!,
            };
          }
          const outputItems =
            Array.isArray(response?.output) && response.output.length > 0
              ? response.output
              : [...output.entries()]
                  .sort(([left], [right]) => left - right)
                  .map(([, item]) => item);
          if (
            fullInput &&
            keys.input &&
            validOutput &&
            payload.previous_response_id == null &&
            payload.conversation == null &&
            response &&
            typeof response.id === "string" &&
            response.id &&
            (response.status === undefined || response.status === "completed") &&
            response.error == null &&
            // The backend holds results replay cannot send back: the next
            // request replays them once, so later full requests match it.
            !outputItems.some(holdsServerOnlyResults)
          ) {
            active.chain = {
              shape: keys.shape,
              input: keys.input,
              output: outputItems.map(modelVisibleItem),
              responseId: response.id,
            };
          }
        }
        const block = sseBlock(event);
        if (controller) controller.enqueue(block);
        else pending.push(block);
        if (TERMINAL_EVENTS.has(type)) {
          const response = event.response as Record<string, unknown> | undefined;
          finish(
            undefined,
            (type === "response.completed" || type === "response.done") &&
              !!response &&
              (response.status === undefined || response.status === "completed") &&
              response.error == null,
          );
        }
      });

      sendMessage(
        continued === null || !fullInput || !chain
          ? payload
          : {
              ...payload,
              previous_response_id: chain.responseId,
              input: fullInput.slice(continued),
            },
      );
    });
  };
  return Object.assign(send, { warm });
}
