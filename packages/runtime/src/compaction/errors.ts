/**
 * Active history is large in a dimension other than provider tokens: its
 * stored size against the worker's materialization guard, or the number of
 * images one request would carry against the provider's per-request limit.
 */
export type HistoryFootprintCompactionSignal = {
  dimension: "json_bytes" | "rows" | "json_nodes" | "json_properties" | "images";
  actual: number;
  threshold: number;
  /** The stored history is already over its materialization guard. */
  exceeded?: boolean;
};

export class CompactionNeededError extends Error {
  readonly signalTokens: number;
  readonly thresholdTokens: number;
  readonly signalSource: "provider" | "operator" | "history_footprint";
  readonly trigger: "threshold" | "operator";
  readonly historyFootprint: HistoryFootprintCompactionSignal | null;
  /**
   * Token threshold only: estimated history since the newest checkpoint in
   * the request that raised it (see {@link historyTokensSinceCheckpoint}).
   */
  readonly newHistoryTokens: number | null;

  constructor(input: {
    signalTokens: number;
    thresholdTokens: number;
    signalSource: "provider" | "operator" | "history_footprint";
    trigger?: "threshold" | "operator";
    historyFootprint?: HistoryFootprintCompactionSignal;
    newHistoryTokens?: number;
  }) {
    const trigger = input.trigger ?? "threshold";
    const footprint = input.historyFootprint ?? null;
    super(
      trigger === "operator"
        ? "Context compaction requested by the operator"
        : footprint
          ? `Context compaction needed: active history ${footprint.dimension} ${footprint.actual} reached threshold ${footprint.threshold}`
          : `Context compaction needed: signal ${input.signalTokens} tokens exceeded threshold ${input.thresholdTokens}`,
    );
    this.name = "CompactionNeededError";
    this.signalTokens = input.signalTokens;
    this.thresholdTokens = input.thresholdTokens;
    this.signalSource = input.signalSource;
    this.trigger = trigger;
    this.historyFootprint = footprint;
    this.newHistoryTokens = input.newHistoryTokens ?? null;
  }
}

export class EmptyCompactionSummaryError extends Error {
  readonly diagnostics: Record<string, unknown>;

  constructor(diagnostics: Record<string, unknown> = {}) {
    const compact = JSON.stringify(diagnostics).slice(0, 2_000);
    super(
      `Compaction could not produce a usable checkpoint; active history was preserved${compact ? ` (${compact})` : ""}`,
    );
    this.name = "EmptyCompactionSummaryError";
    this.diagnostics = diagnostics;
  }
}

/**
 * The checkpoint model request ended in a provider/transport failure rather
 * than a successful response with an empty assistant message. Diagnostics are
 * deliberately bounded and content-free so this error can be persisted on a
 * turn without copying provider messages or conversation input into events.
 * The provider's own error message is kept apart in {@link providerMessage}:
 * it can quote conversation input, so it is recorded only on the session's
 * own events (which the conversation's readers can already see), never in
 * diagnostics, logs or metrics.
 */
export class CompactionProviderResponseError extends Error {
  readonly diagnostics: Record<string, unknown>;
  readonly status?: number;
  readonly code?: string;
  readonly type?: string;
  /** Provider-named request field that was rejected (`error.param`), bounded. */
  readonly param?: string;
  /**
   * The provider's error message, bounded and single-line; null when it sent
   * none. Not enumerable, like `cause`, so serializers that dump error fields
   * never carry it.
   */
  declare readonly providerMessage: string | null;
  override readonly cause?: unknown;

  /**
   * `messageSource` is where the provider's message is read from when it is
   * not the cause, such as a failed response object.
   */
  constructor(diagnostics: Record<string, unknown> = {}, cause?: unknown, messageSource?: unknown) {
    const compact = JSON.stringify(diagnostics).slice(0, 2_000);
    const rejection = compactionProviderRejectionFromDiagnostics(diagnostics);
    super(
      `${
        rejection
          ? `Compaction provider request was rejected (${describeCompactionProviderRejection(rejection)})`
          : "Compaction provider request failed"
      }; active history was preserved${compact ? ` (${compact})` : ""}`,
    );
    this.name = "CompactionProviderResponseError";
    this.diagnostics = diagnostics;
    if (typeof diagnostics.httpStatus === "number") this.status = diagnostics.httpStatus;
    if (typeof diagnostics.code === "string") this.code = diagnostics.code;
    if (typeof diagnostics.type === "string") this.type = diagnostics.type;
    if (typeof diagnostics.param === "string") this.param = diagnostics.param;
    Object.defineProperty(this, "providerMessage", {
      value: compactionProviderMessage(messageSource ?? cause),
      enumerable: false,
    });
    if (cause !== undefined) {
      Object.defineProperty(this, "cause", { value: cause, enumerable: false });
    }
  }
}

/** Longest provider error message recorded for a failed compaction request. */
export const COMPACTION_PROVIDER_MESSAGE_MAX_CHARS = 500;

/**
 * The provider's own error message for a failed compaction request: the error
 * body's `error.message` (or a bare string `error`) anywhere in the cause
 * chain, or the message an earlier {@link CompactionProviderResponseError}
 * already captured. SDK, transport and runtime error text is never taken.
 * Control characters and runs of whitespace become single spaces, and the
 * result is cut to {@link COMPACTION_PROVIDER_MESSAGE_MAX_CHARS} characters.
 */
export function compactionProviderMessage(source: unknown): string | null {
  let current = source;
  const seen = new Set<object>();
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    if (current instanceof CompactionProviderResponseError && current.providerMessage) {
      return current.providerMessage;
    }
    const record = current as Record<string, unknown>;
    const nested = record.error;
    const bodyMessage =
      typeof nested === "string"
        ? nested
        : nested && typeof nested === "object"
          ? (nested as Record<string, unknown>).message
          : undefined;
    const fromBody = typeof bodyMessage === "string" ? boundProviderMessage(bodyMessage) : null;
    if (fromBody) return fromBody;
    current = record.cause;
  }
  return null;
}

function boundProviderMessage(message: string): string | null {
  // eslint-disable-next-line no-control-regex
  const flat = message.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  if (!flat) return null;
  return flat.length > COMPACTION_PROVIDER_MESSAGE_MAX_CHARS
    ? `${flat.slice(0, COMPACTION_PROVIDER_MESSAGE_MAX_CHARS - 1).trimEnd()}…`
    : flat;
}

/**
 * Closed, content-free description of a definitive provider rejection of the
 * compaction request. Every field is a bounded provider-owned identifier
 * (status, error type/code, rejected parameter path, request id); the provider
 * message is never carried because it can quote conversation input.
 */
export type CompactionProviderRejection = {
  httpStatus: number;
  type: string | null;
  code: string | null;
  param: string | null;
  requestId: string | null;
};

/**
 * HTTP statuses that prove the provider parsed and refused the exact request.
 * Repeating the same request cannot succeed; only changed input can.
 */
const DEFINITIVE_PROVIDER_REJECTION_STATUSES = new Set([400, 413, 422]);

export function compactionProviderRejectionFromDiagnostics(
  diagnostics: Record<string, unknown>,
): CompactionProviderRejection | null {
  const httpStatus = diagnostics.httpStatus;
  if (typeof httpStatus !== "number" || !DEFINITIVE_PROVIDER_REJECTION_STATUSES.has(httpStatus)) {
    return null;
  }
  const text = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 ? value : null;
  return {
    httpStatus,
    type: text(diagnostics.type),
    code: text(diagnostics.code),
    param: text(diagnostics.param),
    requestId: text(diagnostics.requestId),
  };
}

export function compactionProviderRejection(error: unknown): CompactionProviderRejection | null {
  return error instanceof CompactionProviderResponseError
    ? compactionProviderRejectionFromDiagnostics(error.diagnostics)
    : null;
}

/** Human-readable, content-free summary such as `HTTP 400 invalid_request_error; param input[3].encrypted_content`. */
export function describeCompactionProviderRejection(
  rejection: CompactionProviderRejection,
): string {
  const parts = [
    `HTTP ${rejection.httpStatus}${rejection.type ? ` ${rejection.type}` : ""}${
      rejection.code ? ` ${rejection.code}` : ""
    }`,
  ];
  if (rejection.param) parts.push(`param ${rejection.param}`);
  if (rejection.requestId) parts.push(`request ${rejection.requestId}`);
  return parts.join("; ");
}

export function findCompactionNeededError(
  error: unknown,
  seen = new WeakSet<object>(),
): CompactionNeededError | null {
  if (error instanceof CompactionNeededError) {
    return error;
  }
  if (!error || typeof error !== "object") {
    return null;
  }
  if (seen.has(error)) {
    return null;
  }
  seen.add(error);
  const record = error as Record<string, unknown>;
  return (
    findCompactionNeededError(record.cause, seen) ?? findCompactionNeededError(record.error, seen)
  );
}
