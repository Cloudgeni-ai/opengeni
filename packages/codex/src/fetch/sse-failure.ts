import type { CodexTerminalDiagnostics } from "../request-context";
import { CODEX_TRANSPORT_ERROR_HEADER } from "./transport-headers";
import { CODEX_USAGE_LIMIT_ERROR_TYPE, codexUsageLimitResetSeconds } from "./usage-limit";

const NON_RETRYABLE_SSE_ERROR_CODES = new Set([
  "bio_policy",
  "context_length_exceeded",
  "cyber_policy",
  "insufficient_quota",
  "invalid_prompt",
  "usage_limit_reached",
]);

const CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES = 256;

const CODEX_TERMINAL_ERROR_MESSAGE_MAX_BYTES = 4 * 1024;

const CODEX_TERMINAL_ERROR_TRUNCATION_MARKER = "… [truncated]";

function boundedTerminalErrorField(
  value: unknown,
  maxBytes: number,
): { value?: string; truncated: boolean } {
  if (typeof value !== "string") return { truncated: false };
  const encoder = new TextEncoder();
  const encoded = encoder.encode(value);
  if (encoded.byteLength <= maxBytes) return { value, truncated: false };

  const markerBytes = encoder.encode(CODEX_TERMINAL_ERROR_TRUNCATION_MARKER).byteLength;
  let prefixEnd = Math.max(0, maxBytes - markerBytes);
  while (prefixEnd > 0 && (encoded[prefixEnd]! & 0xc0) === 0x80) {
    prefixEnd -= 1;
  }
  return {
    value: `${new TextDecoder().decode(encoded.subarray(0, prefixEnd))}${CODEX_TERMINAL_ERROR_TRUNCATION_MARKER}`,
    truncated: true,
  };
}

export type CodexSseFailureProjection = {
  status: number;
  error: {
    type: string;
    code: string;
    message: string;
    param?: string;
    event_type?: string;
    response_id?: string;
    response_status?: string;
    resets_in_seconds?: number;
    diagnostic_truncated?: true;
  };
  headers: Headers;
};

export function codexSseFailureProjection(
  source: Response,
  rawError: unknown,
  fallbackCode: string,
  fallbackMessage: string,
  metadata: {
    eventType?: unknown;
    responseId?: unknown;
    responseStatus?: unknown;
  } = {},
): CodexSseFailureProjection {
  const record =
    rawError && typeof rawError === "object" && !Array.isArray(rawError)
      ? (rawError as Record<string, unknown>)
      : {};
  const typeField = boundedTerminalErrorField(record.type, CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES);
  const codeField = boundedTerminalErrorField(record.code, CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES);
  const messageField = boundedTerminalErrorField(
    record.message ?? (typeof rawError === "string" ? rawError : undefined),
    CODEX_TERMINAL_ERROR_MESSAGE_MAX_BYTES,
  );
  const paramField = boundedTerminalErrorField(record.param, CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES);
  const eventTypeField = boundedTerminalErrorField(
    metadata.eventType,
    CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES,
  );
  const responseIdField = boundedTerminalErrorField(
    metadata.responseId,
    CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES,
  );
  const responseStatusField = boundedTerminalErrorField(
    metadata.responseStatus,
    CODEX_TERMINAL_ERROR_FIELD_MAX_BYTES,
  );
  const providerType =
    typeField.value === "error" ||
    typeField.value === "response.error" ||
    typeField.value === "response.failed"
      ? undefined
      : typeField.value;
  const code =
    (codeField.value?.length ? codeField.value : undefined) ??
    (providerType?.length ? providerType : undefined) ??
    fallbackCode;
  const resetsInSeconds =
    code === CODEX_USAGE_LIMIT_ERROR_TYPE || providerType === CODEX_USAGE_LIMIT_ERROR_TYPE
      ? codexUsageLimitResetSeconds(record)
      : undefined;
  const projectedKeys = ["type", "code", "message", "param"];
  if (resetsInSeconds !== undefined) projectedKeys.push("resets_in_seconds", "resets_at");
  const diagnosticTruncated =
    typeField.truncated ||
    codeField.truncated ||
    messageField.truncated ||
    paramField.truncated ||
    eventTypeField.truncated ||
    responseIdField.truncated ||
    responseStatusField.truncated ||
    Object.keys(record).some((key) => !projectedKeys.includes(key)) ||
    (rawError !== null &&
      rawError !== undefined &&
      typeof rawError !== "string" &&
      (typeof rawError !== "object" || Array.isArray(rawError)));
  const error: CodexSseFailureProjection["error"] = {
    type: providerType?.length ? providerType : code,
    code,
    message: messageField.value?.length ? messageField.value : fallbackMessage,
    ...(paramField.value?.length ? { param: paramField.value } : {}),
    ...(eventTypeField.value?.length ? { event_type: eventTypeField.value } : {}),
    ...(responseIdField.value?.length ? { response_id: responseIdField.value } : {}),
    ...(responseStatusField.value?.length ? { response_status: responseStatusField.value } : {}),
    ...(resetsInSeconds !== undefined ? { resets_in_seconds: resetsInSeconds } : {}),
    ...(diagnosticTruncated ? { diagnostic_truncated: true } : {}),
  };
  const status =
    code === "rate_limit_exceeded" ||
    code === "usage_limit_reached" ||
    code === "insufficient_quota"
      ? 429
      : NON_RETRYABLE_SSE_ERROR_CODES.has(code)
        ? 400
        : 502;
  const headers = new Headers(source.headers);
  headers.set("content-type", "application/json");
  headers.set(CODEX_TRANSPORT_ERROR_HEADER, "1");
  // A terminal event means the provider already accepted and completed this
  // request. Never let the OpenAI SDK replay it merely because we synthesized
  // a non-2xx response to preserve the terminal failure.
  headers.set("x-should-retry", "false");
  headers.delete("content-length");
  headers.delete("content-encoding");
  return { status, error, headers };
}

/**
 * A provider terminal carried inside an accepted HTTP-200 stream. The OpenAI
 * SDK cannot turn that late terminal into a non-2xx APIError because headers
 * have already been accepted, so the body transform throws this equivalent
 * bounded shape. Provider-supplied message/param text remains exact within the
 * explicit terminal-field byte contract; retry classification is additive and
 * never substitutes for the source diagnostic.
 */
export class CodexStreamingTerminalError extends Error {
  readonly status: number;
  readonly code: string;
  readonly type: string;
  readonly eventType?: string;
  readonly responseId?: string;
  readonly responseStatus?: string;
  readonly headers: Headers;
  readonly error: Record<string, unknown>;
  /** For the request's diagnostic event. Not enumerable, so no log copies it. */
  declare readonly providerDiagnostics?: CodexTerminalDiagnostics;

  constructor(projection: CodexSseFailureProjection) {
    super(projection.error.message);
    this.name = "CodexStreamingTerminalError";
    this.status = projection.status;
    this.code = projection.error.code;
    this.type = projection.error.type;
    if (projection.error.event_type !== undefined) {
      this.eventType = projection.error.event_type;
    }
    if (projection.error.response_id !== undefined) {
      this.responseId = projection.error.response_id;
    }
    if (projection.error.response_status !== undefined) {
      this.responseStatus = projection.error.response_status;
    }
    this.headers = projection.headers;
    this.error = {
      type: projection.error.type,
      code: projection.error.code,
      message: projection.error.message,
      ...(projection.error.param ? { param: projection.error.param } : {}),
      ...(projection.error.event_type ? { event_type: projection.error.event_type } : {}),
      ...(projection.error.response_id ? { response_id: projection.error.response_id } : {}),
      ...(projection.error.response_status
        ? { response_status: projection.error.response_status }
        : {}),
      ...(projection.error.resets_in_seconds !== undefined
        ? { resets_in_seconds: projection.error.resets_in_seconds }
        : {}),
      ...(projection.error.diagnostic_truncated ? { diagnostic_truncated: true } : {}),
    };
  }
}

export function codexSseFailureError(
  source: Response,
  rawError: unknown,
  fallbackCode: string,
  publicMessage: string,
  metadata: {
    eventType?: unknown;
    responseId?: unknown;
    responseStatus?: unknown;
  } = {},
): CodexStreamingTerminalError {
  return new CodexStreamingTerminalError(
    codexSseFailureProjection(source, rawError, fallbackCode, publicMessage, metadata),
  );
}

/**
 * A response body whose connection broke before any terminal event. The
 * original transport error stays the cause; the typed failure is the same
 * one an SSE body that ends without a terminal event produces.
 */
export function interruptedCodexStreamError(
  source: Response,
  cause: unknown,
): CodexStreamingTerminalError {
  const error = codexSseFailureError(
    source,
    null,
    "invalid_sse_terminal",
    "The Codex response stream ended without a terminal response",
  );
  error.cause = cause;
  return error;
}
