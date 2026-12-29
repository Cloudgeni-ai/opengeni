import { HTTP2_CONNECTION_LOST_CODES } from "@opengeni/network";
import { AnthropicRequestError } from "./anthropic-request-error";
import { INCOMPLETE_MODEL_RESPONSE_CODE } from "./model-provider-errors";
import { chatStreamErrorCategory } from "./provider-stream-failure";
import { ResponsesStreamingTerminalError } from "./responses-terminal-error";

/**
 * The closed classes of a failed model request. The provider boundary that
 * owns an error's format decides the class here, once; the worker maps a
 * class to its recovery policy and never reads the error's text.
 *
 * - `safety_refusal`: the provider judged the request's content.
 * - `context_overflow`: the request does not fit the model's context window.
 * - `rate_limited`: a short throttle (HTTP 429 or the provider's rate code).
 * - `request_timeout`: the provider answered that it gave up waiting for the
 *   request (HTTP 408) before producing any response.
 * - `unavailable`: a provider-side fault (HTTP 5xx or a server error code).
 * - `unreachable`: the endpoint could not be reached at all (no route,
 *   temporary name lookup failure, refused connection).
 * - `connection_lost`: a connection that opened and then dropped or stalled,
 *   or a response stream that closed without its final event.
 * - `rejected`: any other answer; the same request cannot succeed by itself.
 */
export type ModelProviderFailureClass =
  | "safety_refusal"
  | "context_overflow"
  | "rate_limited"
  | "request_timeout"
  | "unavailable"
  | "unreachable"
  | "connection_lost"
  | "rejected";

/** Which kind of provider evidence decided the class. */
export type ModelProviderFailureEvidence =
  | "stream_terminal"
  | "http_status"
  | "provider_code"
  | "transport_code"
  | "fetch_message"
  | "sdk_connection"
  | "provider_message";

export type ModelProviderFailure = {
  failureClass: ModelProviderFailureClass;
  evidence: ModelProviderFailureEvidence;
  /** Closest real HTTP status on the error's cause chain. */
  status?: number;
  /** HTTP 529, `overloaded_error` or the provider's own "overloaded" wording. Presentation only. */
  overloaded?: boolean;
  /** Bounded provider text that established a safety refusal or a context overflow. */
  detail?: string;
  /** The provider's closed context-overflow code, when it sent one. */
  code?: string;
};

/**
 * Closed provider codes of a safety refusal: the provider judged this
 * request's content. Claude reports one with HTTP 200 (`stop_reason:
 * "refusal"`), others with a 400 or a failed response.
 */
export const PROVIDER_SAFETY_REFUSAL_CODE =
  /^(?:content_policy_violation|content_filter|safety_violation|bio_policy|cyber_policy|misalignment_policy_violation)$/;

/** Bun's exact fetch text when nothing accepted the connection. */
export const STATUSLESS_UPSTREAM_CONNECTIVITY_MESSAGE =
  "unable to connect. is the computer able to access the url?";
/** Bun's exact fetch text when an upstream drops an open connection. */
export const STATUSLESS_UPSTREAM_SOCKET_CLOSED_MESSAGE =
  "the socket connection was closed unexpectedly. for more information, pass `verbose: true` in the second argument to fetch()";

/** The OpenAI SDK's message for a request that never got a response. */
const OPAQUE_CONNECTION_ERROR_MESSAGE = "Connection error.";

/**
 * Codes that mean the provider could not be reached at all: its name did not
 * resolve for now, there was no route to it, or nothing accepted the
 * connection. A dropped or slow connection (ECONNRESET, ETIMEDOUT), a name
 * that does not exist (ENOTFOUND) and TLS failures are deliberately absent:
 * they say something about the provider or its configuration.
 */
const UNREACHABLE_TRANSPORT_CODE =
  /^(?:EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ConnectionRefused|FailedToOpenSocket)$/i;

// UND_ERR_CONNECT_TIMEOUT is undici's spelling of a connection that did not
// open in time (Node's ETIMEDOUT while connecting): nothing was sent.
const TRANSIENT_TRANSPORT_CODE =
  /^(?:ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|EAI_AGAIN|ECONNREFUSED|EPIPE|ENETUNREACH|EHOSTUNREACH|ENETDOWN)$/i;
/** ECONNRESET's counterparts on a multiplexed HTTP/2 connection. */
const HTTP2_CONNECTION_LOST_CODE: ReadonlySet<string> = new Set(HTTP2_CONNECTION_LOST_CODES);
/**
 * Our own codes for a response stream that closed, or went silent, before its
 * final event. A proxy in between often turns a dropped connection into such a
 * clean close, so it means the same: nothing after it will arrive.
 */
const INTERRUPTED_STREAM_CODE: ReadonlySet<string> = new Set([
  INCOMPLETE_MODEL_RESPONSE_CODE,
  "anthropic_stream_interrupted",
]);

/**
 * The provider's own wording, in the OpenAI-compatible error format, for a
 * statusless fault that a retry can clear. Such an error is typically an error
 * event in the middle of a streamed response. One that tells the caller to
 * retry (for example a server that produced a malformed tool call) is a bad
 * generation, not a request fault. An error event this wording does not cover
 * is read by its closed code and type (see `fromChatStreamError`).
 */
const STATUSLESS_TRANSIENT_WORDING =
  /overloaded|an error occurred while processing your request|connection error|service unavailable|bad gateway|gateway timeout|\bplease (?:retry|try again)\b/i;
const STATUSLESS_RATE_LIMIT_WORDING = /(?:too many requests|rate.?limit|\b429\b)/i;
const OVERLOAD_WORDING = /\boverload(?:ed)?(?:_error)?\b/i;
const SAFETY_REFUSAL_WORDING = /\bthis request was blocked by our safety systems\b/i;
const CONTEXT_OVERFLOW_CODE = /context[_\s-]*length[_\s-]*exceeded/i;
const CONTEXT_OVERFLOW_WORDING = [
  CONTEXT_OVERFLOW_CODE,
  /exceeds?\s+(?:the\s+)?context\s+window/i,
  /maximum\s+context\s+length/i,
  /context\s+window[^.]*exceed/i,
  /\bprompt is too long\b/i,
  /^input_too_large$/i,
  /\bmaximum prompt length is \d/i,
  /\binput token count\b.{0,40}\bexceeds the maximum number of tokens\b/i,
];

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether a provider's error text says the request exceeds the model's context window. */
export function isContextOverflowText(text: string): boolean {
  return CONTEXT_OVERFLOW_WORDING.some((pattern) => pattern.test(text));
}

/**
 * The provider-format fields of an error and the errors it wraps: message,
 * code, type, name and param, through `error`, `cause`, `response` and
 * `data`. A streamed Responses terminal adds its own bounded diagnostic.
 */
export function providerErrorFields(value: unknown, seen = new WeakSet<object>()): string[] {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];
  if (seen.has(value)) return [];
  seen.add(value);
  const out: string[] = [];
  // This diagnostic is already provider-owned and byte-bounded. Do not widen
  // generic detail traversal to arbitrary application payloads.
  if (value instanceof ResponsesStreamingTerminalError) out.push(value.detail);
  const record = value as Record<string, unknown>;
  for (const key of ["message", "code", "type", "name", "param"]) {
    const field = record[key];
    if (typeof field === "string" && field.length > 0) out.push(field);
  }
  for (const key of ["error", "cause", "response", "data"]) {
    out.push(...providerErrorFields(record[key], seen));
  }
  return out;
}

/** The closest real HTTP status through SDK `Error.cause` wrappers. */
export function modelProviderHttpStatus(error: unknown): number | undefined {
  let current = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const value = current as { status?: unknown; statusCode?: unknown; cause?: unknown };
    const status = Number(value.status ?? value.statusCode);
    if (Number.isInteger(status) && status >= 100 && status < 600) return status;
    current = value.cause;
  }
  return undefined;
}

function anthropicRequestError(error: unknown): AnthropicRequestError | undefined {
  let current = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth += 1) {
    if (current instanceof AnthropicRequestError) return current;
    current = current.cause;
  }
  return undefined;
}

function safetyRefusalDetail(error: unknown): string | undefined {
  if (error instanceof ResponsesStreamingTerminalError) {
    return error.category === "safety" ? error.detail : undefined;
  }
  return providerErrorFields(error).find(
    (value) => PROVIDER_SAFETY_REFUSAL_CODE.test(value) || SAFETY_REFUSAL_WORDING.test(value),
  );
}

function contextOverflow(error: unknown): ModelProviderFailure | undefined {
  const fields = providerErrorFields(error);
  const matched = fields.find((value) =>
    CONTEXT_OVERFLOW_WORDING.some((pattern) => pattern.test(value)),
  );
  if (!matched) return undefined;
  const code = fields.find((value) => CONTEXT_OVERFLOW_CODE.test(value));
  return {
    failureClass: "context_overflow",
    evidence: code ? "provider_code" : "provider_message",
    detail: matched,
    ...(code ? { code } : {}),
  };
}

/** A transport fault code anywhere on the `Error.cause` chain. */
function transientTransportCode(error: unknown): string | undefined {
  let current = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const value = current as { code?: unknown; cause?: unknown };
    if (
      typeof value.code === "string" &&
      (TRANSIENT_TRANSPORT_CODE.test(value.code) ||
        HTTP2_CONNECTION_LOST_CODE.has(value.code) ||
        INTERRUPTED_STREAM_CODE.has(value.code))
    ) {
      return value.code;
    }
    current = value.cause;
  }
  return undefined;
}

/**
 * Whether a statusless transport failure shows the endpoint was never
 * reached. The OpenAI SDK can drop the transport cause of its opaque
 * "Connection error.": with no code anywhere, nothing shows a provider fault.
 */
function unreachableEvidence(error: unknown): ModelProviderFailureEvidence | undefined {
  let current = error;
  const seen = new Set<unknown>();
  let opaqueConnectionError = false;
  let otherCode = false;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const value = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof value.code === "string" && value.code.length > 0) {
      if (UNREACHABLE_TRANSPORT_CODE.test(value.code)) return "transport_code";
      otherCode = true;
    }
    if (typeof value.message === "string") {
      if (value.message.trim().toLowerCase() === STATUSLESS_UPSTREAM_CONNECTIVITY_MESSAGE) {
        return "fetch_message";
      }
      if (value.message === OPAQUE_CONNECTION_ERROR_MESSAGE) opaqueConnectionError = true;
    }
    current = value.cause;
  }
  return opaqueConnectionError && !otherCode ? "sdk_connection" : undefined;
}

function isExactFetchMessage(message: string): boolean {
  const normalized = message.trim().toLowerCase();
  return (
    normalized === STATUSLESS_UPSTREAM_CONNECTIVITY_MESSAGE ||
    normalized === STATUSLESS_UPSTREAM_SOCKET_CLOSED_MESSAGE
  );
}

function overloaded(error: unknown, status: number | undefined): boolean {
  if (status === 529) return true;
  const anthropic = anthropicRequestError(error);
  if (anthropic?.errorType === "overloaded_error") return true;
  return [...providerErrorFields(error), anthropic?.detail].some(
    (value) => typeof value === "string" && OVERLOAD_WORDING.test(value),
  );
}

function fromHttpStatus(error: unknown, status: number): ModelProviderFailure {
  if (status === 429) return { failureClass: "rate_limited", evidence: "http_status", status };
  // The provider stopped waiting for the request before it produced anything.
  if (status === 408) return { failureClass: "request_timeout", evidence: "http_status", status };
  if (status >= 500 && status < 600) {
    return {
      failureClass: "unavailable",
      evidence: "http_status",
      status,
      overloaded: overloaded(error, status),
    };
  }
  return { failureClass: "rejected", evidence: "http_status", status };
}

function fromStreamTerminal(error: ResponsesStreamingTerminalError): ModelProviderFailure {
  switch (error.category) {
    case "safety":
      return { failureClass: "safety_refusal", evidence: "stream_terminal", detail: error.detail };
    case "rate_limit":
      return { failureClass: "rate_limited", evidence: "stream_terminal" };
    case "unavailable":
      return {
        failureClass: "unavailable",
        evidence: "stream_terminal",
        overloaded: overloaded(error, undefined),
      };
    default:
      return { failureClass: "rejected", evidence: "stream_terminal" };
  }
}

/**
 * A Chat Completions error event whose wording says nothing: the provider's
 * closed code or type still names a server fault or a throttle, as it does in
 * a Responses stream. Refused and unrecognized requests stay unclassified.
 */
function fromChatStreamError(error: unknown): ModelProviderFailure | null {
  switch (chatStreamErrorCategory(error)) {
    case "rate_limit":
      return { failureClass: "rate_limited", evidence: "provider_code" };
    case "unavailable":
      return {
        failureClass: "unavailable",
        evidence: "provider_code",
        overloaded: overloaded(error, undefined),
      };
    default:
      return null;
  }
}

/**
 * Classify a failed model request into its closed class, or `null` when the
 * error carries no model provider evidence at all.
 *
 * A real HTTP status is authoritative: a 5xx is a provider fault, 429 a
 * throttle, 408 a request the provider timed out before answering, and any
 * other status a request fault, even if its body reads like "connection
 * error" or "overloaded". Wording is read only when no status survived (a
 * transport fault, or an error event in the middle of a stream), and only
 * in the formats this boundary owns: the OpenAI-compatible error body, the
 * runtime fetch's exact statusless messages and the SDK's opaque connection
 * error. What that leaves open, the closed code and type of the chat model's
 * own error event decide; the same code on any other error means nothing here.
 */
export function classifyModelProviderFailure(error: unknown): ModelProviderFailure | null {
  const safety = safetyRefusalDetail(error);
  if (safety !== undefined) {
    return {
      failureClass: "safety_refusal",
      evidence:
        error instanceof ResponsesStreamingTerminalError ? "stream_terminal" : "provider_code",
      detail: safety,
    };
  }
  const status =
    error instanceof ResponsesStreamingTerminalError ? undefined : modelProviderHttpStatus(error);
  // A throttle, a timeout or a provider fault keeps its retry class even if
  // its text mentions the context window.
  const statusClass = status !== undefined ? fromHttpStatus(error, status) : undefined;
  if (statusClass && statusClass.failureClass !== "rejected") return statusClass;
  if (
    !(error instanceof ResponsesStreamingTerminalError) ||
    error.category === "request" ||
    error.category === "unknown"
  ) {
    const overflow = contextOverflow(error);
    if (overflow) return { ...overflow, ...(status !== undefined ? { status } : {}) };
  }
  if (error instanceof ResponsesStreamingTerminalError) return fromStreamTerminal(error);
  if (statusClass) return statusClass;
  const message = messageOf(error);
  const ownCode =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : undefined;
  if (ownCode === "rate_limit_exceeded" || STATUSLESS_RATE_LIMIT_WORDING.test(message)) {
    return {
      failureClass: "rate_limited",
      evidence: ownCode ? "provider_code" : "provider_message",
    };
  }
  // The runtime fetch's exact text names the transport, whatever code it has.
  const fetchMessage = isExactFetchMessage(message);
  const transportCode = transientTransportCode(error);
  // Only this error's own transport evidence counts; a wrapper of a
  // connection failure (a checkpoint request, for example) keeps its own class.
  if (!transportCode && !fetchMessage && !STATUSLESS_TRANSIENT_WORDING.test(message))
    return fromChatStreamError(error);
  const unreachable = unreachableEvidence(error);
  if (unreachable) {
    return { failureClass: "unreachable", evidence: fetchMessage ? "fetch_message" : unreachable };
  }
  if (transportCode || fetchMessage) {
    return {
      failureClass: "connection_lost",
      evidence: fetchMessage ? "fetch_message" : "transport_code",
    };
  }
  return {
    failureClass: "unavailable",
    evidence: "provider_message",
    overloaded: overloaded(error, undefined),
  };
}

/** Classes a later request can clear without any change to the request. */
export function isTransientModelProviderFailure(failure: ModelProviderFailure | null): boolean {
  return (
    failure !== null &&
    (failure.failureClass === "request_timeout" ||
      failure.failureClass === "unavailable" ||
      failure.failureClass === "unreachable" ||
      failure.failureClass === "connection_lost")
  );
}
