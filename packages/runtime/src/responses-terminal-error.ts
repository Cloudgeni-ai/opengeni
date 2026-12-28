import { classifyProviderQuotaRefusal, markProviderFailureBeforeOutput } from "./provider-quota";

const DIAGNOSTIC_MAX_BYTES = 4 * 1024;
const FIELD_MAX_BYTES = 256;
const TRUNCATION_MARKER = "… [truncated]";

function boundedField(value: unknown, maxBytes: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength <= maxBytes) return value;
  let end = maxBytes - new TextEncoder().encode(TRUNCATION_MARKER).byteLength;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return `${new TextDecoder().decode(bytes.subarray(0, end))}${TRUNCATION_MARKER}`;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const SAFETY_CODES = new Set([
  "content_policy_violation",
  "content_filter",
  "contentpolicyviolation",
  "contentfilter",
  "responsibleaipolicyviolation",
  "safety_violation",
  "bio_policy",
  "cyber_policy",
  "misalignment_policy_violation",
]);
const REQUEST_CODES = new Set([
  "invalid_request",
  "invalid_request_error",
  "invalidrequest",
  "invalid_prompt",
  "context_length_exceeded",
  "invalid_argument",
  // Configuration errors that can never succeed on retry, even if a provider
  // labels them with a broad server_error type.
  "deploymentnotfound",
  "model_not_found",
  "invalid_value",
  "unsupported_parameter",
]);
const RATE_CODES = new Set([
  "slow_down",
  "rate_limit_exceeded",
  "rate_limit_error",
  "rate_limited",
  "ratelimitexceeded",
  "too_many_requests",
  "toomanyrequests",
  "429",
]);
// Azure reports gateway/service failures with CamelCase codes (normalized to
// lower case like the safety and rate sets) and some proxies put the bare HTTP
// status in `code`. Each names a server-side 5xx, never a request problem.
const UNAVAILABLE_CODES = new Set([
  "server_is_overloaded",
  "server_error",
  "internal_server_error",
  "service_unavailable",
  "overloaded",
  "overloaded_error",
  "model_overloaded",
  "engine_overloaded",
  "server_overloaded",
  "serviceunavailable",
  "internalservererror",
  "badgateway",
  "gatewaytimeout",
  "500",
  "502",
  "503",
  "504",
]);
/**
 * Closed provider error `type`s that name an HTTP status class. Azure labels a
 * mid-stream `error` event by these types and documents server_error as a 500
 * and too_many_requests as a 429 (the stream itself is an HTTP 200); OpenAI
 * documents service_unavailable_error as its 503 type. The provider's specific
 * `code` beside them (Azure's no_capacity, for example) is open-ended, so an
 * unrecognized code defers to the status its type names, exactly as a real 5xx
 * or 429 HTTP status is authoritative before the stream opens. Recognized
 * safety and request codes still veto, and quota codes stay terminal upstream.
 * Quota detection needs rate evidence (a rate code or the too_many_requests
 * type), so an unrecognized code under server_error is never read as quota.
 */
const STATUS_TYPES = new Map<string, "rate_limit" | "unavailable">([
  ["server_error", "unavailable"],
  ["service_unavailable_error", "unavailable"],
  ["too_many_requests", "rate_limit"],
]);

export type StreamErrorCategory = "safety" | "request" | "rate_limit" | "unavailable" | "unknown";

/**
 * The closed category of an error a provider sent inside its response stream,
 * where no HTTP status exists. The code is the most specific evidence. A
 * recognized refusal code or type vetoes; an unrecognized code falls back only
 * to a closed status type, never to wording and never to an arbitrary type.
 */
export function streamErrorCategory(error: {
  code: string | undefined;
  type: string | undefined;
  detail: string;
}): StreamErrorCategory {
  const code = error.code?.toLowerCase();
  const type = error.type?.toLowerCase();
  const matches = (allowed: Set<string>) =>
    [code, type].some((value) => value !== undefined && allowed.has(value));
  if (
    matches(SAFETY_CODES) ||
    /\bthis request was blocked by our safety systems\b/i.test(error.detail)
  )
    return "safety";
  if (matches(REQUEST_CODES)) return "request";
  const recoveryCode = code || type;
  if (recoveryCode !== undefined && RATE_CODES.has(recoveryCode)) return "rate_limit";
  if (recoveryCode !== undefined && UNAVAILABLE_CODES.has(recoveryCode)) return "unavailable";
  return (type !== undefined && STATUS_TYPES.get(type)) || "unknown";
}

/**
 * An unsuccessful Responses terminal, intercepted before the Agents SDK
 * replaces its provider code/diagnostic with a generic ModelBehaviorError.
 * Only closed provider codes grant recovery; diagnostic wording does not.
 * The exception message is structural so SDK logs/traces cannot expose detail.
 */
export class ResponsesStreamingTerminalError extends Error {
  readonly code: string | undefined;
  readonly type: string | undefined;
  readonly detail: string;
  readonly headers: Headers;
  readonly retryAfterSeconds: number | undefined;
  readonly category: StreamErrorCategory;

  constructor(
    readonly eventType: "response.failed" | "response.error" | "error",
    source: unknown,
    headers?: Headers,
  ) {
    super(`Responses request terminated unsuccessfully (${eventType}).`);
    this.name = "ResponsesStreamingTerminalError";
    const error = record(source);
    this.code = boundedField(error?.code, FIELD_MAX_BYTES);
    this.type = boundedField(error?.type, FIELD_MAX_BYTES);
    this.detail = boundedField(error?.message ?? source, DIAGNOSTIC_MAX_BYTES) ?? this.message;
    // Retain only the bounded retry header, never cookies or arbitrary provider
    // headers. Classification and durable recovery can use the same evidence.
    this.headers = new Headers();
    const retryAfter = boundedField(headers?.get("retry-after"), FIELD_MAX_BYTES);
    if (retryAfter !== undefined) this.headers.set("retry-after", retryAfter);
    const retryAfterMs = boundedField(headers?.get("retry-after-ms"), FIELD_MAX_BYTES);
    if (retryAfterMs !== undefined) this.headers.set("retry-after-ms", retryAfterMs);
    const milliseconds = Number(retryAfterMs);
    const directSeconds = Number(error?.retry_after_seconds ?? error?.retryAfterSeconds);
    const header = this.headers.get("retry-after");
    const headerSeconds = header ? Number(header) : Number.NaN;
    const headerDate = header && !Number.isFinite(headerSeconds) ? Date.parse(header) : Number.NaN;
    const seconds = Number.isFinite(directSeconds)
      ? directSeconds
      : Number.isFinite(headerSeconds)
        ? headerSeconds
        : Number.isFinite(headerDate)
          ? Math.max(0, (headerDate - Date.now()) / 1_000)
          : Number.NaN;
    this.retryAfterSeconds =
      Number.isFinite(milliseconds) && milliseconds > 0
        ? milliseconds / 1_000
        : Number.isFinite(seconds) && seconds > 0
          ? seconds
          : undefined;
    this.category = streamErrorCategory(this);
  }
}

export function responsesStreamingTerminalError(
  event: unknown,
  headers?: Headers,
): ResponsesStreamingTerminalError | undefined {
  const value = record(event);
  if (
    value?.type !== "response.failed" &&
    value?.type !== "response.error" &&
    value?.type !== "error"
  ) {
    return undefined;
  }
  const nested = value.error ?? record(value.response)?.error;
  // A flat `error` event carries its fields beside the event's own `type`,
  // which names the event, not a provider error type.
  return new ResponsesStreamingTerminalError(
    value.type,
    nested ?? { ...value, type: undefined },
    headers,
  );
}

/**
 * A non-streamed Responses answer that failed with no output and names the
 * account's exhaustion with a structured code (see
 * `classifyProviderQuotaRefusal`): the provider's refusal, as the same typed
 * error the streamed path throws for its `response.failed` event, so the
 * route fallback moves both alike. Null for every other response, which
 * keeps its existing handling.
 */
export function failedResponsesRefusal(
  response: unknown,
  nowMs = Date.now(),
): ResponsesStreamingTerminalError | null {
  const value = record(response);
  if (value?.status !== "failed") return null;
  if (Array.isArray(value.output) && value.output.length > 0) return null;
  const refusal = markProviderFailureBeforeOutput(
    new ResponsesStreamingTerminalError("response.failed", value.error ?? {}),
  );
  return classifyProviderQuotaRefusal(refusal, nowMs) ? refusal : null;
}
