import {
  AnthropicRequestError,
  modelProviderHttpStatus,
  providerStreamFailureOf,
} from "@opengeni/runtime";

/**
 * Additive `turn.failed` code: a model provider's response stream failed after
 * it had started answering (HTTP success, first event read, no terminal
 * response; marked by the runtime's `observeProviderStream`), and nothing more
 * specific classified the error. Clients that do not know it show the
 * recorded copy with the provider's text as its detail. Attribution reads it
 * in `failureOrigin` (packages/observability).
 */
export const PROVIDER_STREAM_FAILED_CODE = "provider_stream_failed";

const PROVIDER_STREAM_FAILED_MESSAGE = "The model provider ended its response with an error.";

const STRUCTURAL_IDENTIFIER = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * A provider's own label for a rejected request (for example OpenAI's
 * `invalid_request_error`, or a proxy's bare `"400"`). That can be our
 * request's shape, so such a failure keeps its uncoded, platform-attributed
 * record, as an HTTP 400 does (the request-shape statuses `failureOrigin`
 * keeps on the platform).
 */
const REQUEST_REJECTION =
  /invalid[_-]?request|bad[_-]?request|invalid[_-]?argument|validation|context[_-]?length|^(?:400|404|405|413|422)$/i;

function structuralIdentifier(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return typeof value === "string" && STRUCTURAL_IDENTIFIER.test(value) ? value : undefined;
}

/**
 * Content-free facts about a provider error: its class, the provider's own
 * `code` and `type` when they are short identifiers, and an HTTP status when
 * the error carries one. Never its message, which can quote the request.
 */
export function providerStreamErrorFacts(error: unknown): {
  errorClass: string;
  providerErrorCode?: string;
  providerErrorType?: string;
  httpStatus?: number;
} {
  const record =
    error !== null && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const nested =
    record.error !== null && typeof record.error === "object"
      ? (record.error as Record<string, unknown>)
      : {};
  const constructorName =
    error !== null && typeof error === "object" ? (error as object).constructor?.name : undefined;
  const errorClass =
    structuralIdentifier(constructorName) ??
    structuralIdentifier(record.name) ??
    (error === null ? "null" : typeof error);
  // Claude sends only a type; the `code` on its error is our own label.
  const providerErrorCode =
    error instanceof AnthropicRequestError
      ? undefined
      : (structuralIdentifier(record.code) ?? structuralIdentifier(nested.code));
  // Claude's request error exposes its type as `errorType`.
  const providerErrorType =
    structuralIdentifier(record.type) ??
    structuralIdentifier(nested.type) ??
    structuralIdentifier(record.errorType);
  // A Claude stream event's status is mapped from its type, not an HTTP answer.
  const httpStatus =
    error instanceof AnthropicRequestError && error.streamEvent
      ? undefined
      : modelProviderHttpStatus(error);
  return {
    errorClass,
    ...(providerErrorCode ? { providerErrorCode } : {}),
    ...(providerErrorType ? { providerErrorType } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  };
}

/**
 * Give an otherwise unclassified failure of a provider stream its own code.
 * Every failure a classifier already named keeps its code, copy and retry
 * decision; this one stays non-retryable, as it was without a code. The
 * provider's own text moves to `detail`.
 */
export function withProviderStreamFailure<
  T extends {
    error: string;
    code?: string;
    retryable?: boolean;
    detail?: string;
    providerErrorCode?: string;
    providerErrorType?: string;
  },
>(error: unknown, failure: T): T {
  if (failure.code !== undefined || failure.retryable !== undefined) return failure;
  const marked = providerStreamFailureOf(error);
  if (marked === undefined) return failure;
  // The provider's own facts, not a wrapper's.
  const facts = providerStreamErrorFacts(marked);
  if (
    (facts.providerErrorCode && REQUEST_REJECTION.test(facts.providerErrorCode)) ||
    (facts.providerErrorType && REQUEST_REJECTION.test(facts.providerErrorType))
  )
    return failure;
  const detail = failure.detail ?? failure.error;
  return {
    ...failure,
    error: PROVIDER_STREAM_FAILED_MESSAGE,
    code: PROVIDER_STREAM_FAILED_CODE,
    retryable: false,
    ...(detail && detail !== PROVIDER_STREAM_FAILED_MESSAGE ? { detail } : {}),
    ...(facts.providerErrorCode ? { providerErrorCode: facts.providerErrorCode } : {}),
    ...(facts.providerErrorType ? { providerErrorType: facts.providerErrorType } : {}),
  };
}

/**
 * Log a model stream that failed after its first event, without its message,
 * the request or any content: the attempt's content-free correlation key
 * (`turnExecutionTelemetryKey`, which operators derive from the session and
 * attempt), the route, the timing and the error's structural facts. Every
 * field name is one the public log projection admits (packages/observability).
 * Best effort: never throws.
 */
export function logProviderStreamFailure(
  observability: { warn(message: string, attributes?: Record<string, unknown>): void },
  input: {
    correlationId: () => string;
    provider: string;
    providerKind?: string | undefined;
    model?: string | undefined;
    durationMs: number;
    msAfterFirstByte?: number | undefined;
    /** The code the turn records, read inside this best-effort guard. */
    failureCode: () => string | undefined;
    error: unknown;
  },
): void {
  try {
    const facts = providerStreamErrorFacts(providerStreamFailureOf(input.error) ?? input.error);
    const failureCode = input.failureCode();
    observability.warn("model stream failed after first byte", {
      correlationId: input.correlationId(),
      streamStage: "after_first_byte",
      provider: input.provider,
      ...(input.providerKind ? { providerKind: input.providerKind } : {}),
      ...(input.model ? { model: input.model } : {}),
      durationMs: Math.round(input.durationMs),
      ...(input.msAfterFirstByte !== undefined
        ? { msAfterFirstByte: Math.round(input.msAfterFirstByte) }
        : {}),
      ...(failureCode ? { failureCode } : {}),
      providerErrorClass: facts.errorClass,
      ...(facts.providerErrorCode ? { providerErrorCode: facts.providerErrorCode } : {}),
      ...(facts.providerErrorType ? { providerErrorType: facts.providerErrorType } : {}),
      ...(facts.httpStatus !== undefined ? { providerStatus: facts.httpStatus } : {}),
    });
  } catch {
    // Logging never affects the turn.
  }
}
