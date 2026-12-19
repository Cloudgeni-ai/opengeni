import { modelProviderHttpStatus } from "@opengeni/runtime";

/**
 * Additive `turn.failed` code: a model provider's response stream failed after
 * it had started answering (HTTP success, first event read, no terminal
 * response), and nothing more specific classified the error. Clients that do
 * not know it show the recorded copy with the provider's text as its detail.
 * Attribution reads it in `failureOrigin` (packages/observability).
 */
export const PROVIDER_STREAM_FAILED_CODE = "provider_stream_failed";

const PROVIDER_STREAM_FAILED_MESSAGE = "The model provider ended its response with an error.";

/** Errors a model stream raised after its first event, before its terminal response. */
const providerStreamFailures = new WeakSet<object>();

/**
 * Record that the provider's stream raised `error` after it started
 * answering. Only the stream read that rejected may call this, never our own
 * processing of an event it returned. Evidence only: it changes no retry.
 */
export function markProviderStreamFailure(error: unknown): void {
  if (error !== null && typeof error === "object") providerStreamFailures.add(error);
}

/** Whether `error`, or an error it wraps, was marked by {@link markProviderStreamFailure}. */
export function isProviderStreamFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    if (providerStreamFailures.has(current)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const STRUCTURAL_IDENTIFIER = /^[A-Za-z0-9_.:-]{1,64}$/;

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
  const providerErrorCode = structuralIdentifier(record.code) ?? structuralIdentifier(nested.code);
  const providerErrorType = structuralIdentifier(record.type) ?? structuralIdentifier(nested.type);
  const httpStatus = modelProviderHttpStatus(error);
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
  if (!isProviderStreamFailure(error)) return failure;
  const facts = providerStreamErrorFacts(error);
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
    correlationId: string;
    provider: string;
    providerKind?: string | undefined;
    model?: string | undefined;
    durationMs: number;
    msAfterFirstByte: number;
    failureCode?: string | undefined;
    error: unknown;
  },
): void {
  try {
    const facts = providerStreamErrorFacts(input.error);
    observability.warn("model stream failed after first byte", {
      correlationId: input.correlationId,
      streamStage: "after_first_byte",
      provider: input.provider,
      ...(input.providerKind ? { providerKind: input.providerKind } : {}),
      ...(input.model ? { model: input.model } : {}),
      durationMs: Math.round(input.durationMs),
      msAfterFirstByte: Math.round(input.msAfterFirstByte),
      ...(input.failureCode ? { failureCode: input.failureCode } : {}),
      providerErrorClass: facts.errorClass,
      ...(facts.providerErrorCode ? { providerErrorCode: facts.providerErrorCode } : {}),
      ...(facts.providerErrorType ? { providerErrorType: facts.providerErrorType } : {}),
      ...(facts.httpStatus !== undefined ? { providerStatus: facts.httpStatus } : {}),
    });
  } catch {
    // Logging never affects the turn.
  }
}
