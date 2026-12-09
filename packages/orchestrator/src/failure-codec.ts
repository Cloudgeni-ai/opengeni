import {
  ActivityFailure,
  ApplicationFailure,
  CancelledFailure,
  TimeoutFailure,
} from "@temporalio/workflow";

/** `RetryState` values (the enum lives in @temporalio/common, not a direct dependency). */
export const RetryState = {
  NON_RETRYABLE_FAILURE: "NON_RETRYABLE_FAILURE",
  TIMEOUT: "TIMEOUT",
  MAXIMUM_ATTEMPTS_REACHED: "MAXIMUM_ATTEMPTS_REACHED",
  CANCEL_REQUESTED: "CANCEL_REQUESTED",
} as const satisfies Record<string, ActivityFailure["retryState"]>;

/**
 * Activity failures cross processes as JSON in the dispatch row. The session
 * loop decodes them into the same @temporalio/common classes a Temporal
 * workflow receives, so every classifier in workflows/session.ts
 * (`workerDeathFailure`, `preClaimFailureDetail`, `isTurnActivityFenceCancellation`,
 * `workflowFailureMessage`, ...) runs unchanged.
 *
 * Encoding mirrors the Temporal worker: a thrown ApplicationFailure keeps its
 * type, message, details and non-retryable flag; any other error becomes an
 * ApplicationFailure typed by its constructor name with its cause dropped
 * (`ensureApplicationFailure`); a CancelledFailure thrown after cancellation
 * was requested is a cancellation. Details round-trip through JSON, as with
 * Temporal's default payload converter.
 */
export type EncodedFailure =
  | {
      kind: "application";
      message: string;
      type: string | null;
      nonRetryable: boolean;
      details: unknown[];
      cause?: EncodedFailure;
    }
  | { kind: "cancelled"; message: string; details?: unknown[] }
  | {
      kind: "timeout";
      message: string;
      timeoutType: "HEARTBEAT" | "SCHEDULE_TO_START" | "START_TO_CLOSE" | "SCHEDULE_TO_CLOSE";
    };

const MAX_CAUSE_DEPTH = 8;

function jsonSafe(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return null;
  }
}

function encodeCause(error: unknown, depth: number): EncodedFailure {
  if (error instanceof ApplicationFailure) {
    return {
      kind: "application",
      message: error.message,
      type: error.type ?? null,
      nonRetryable: error.nonRetryable === true,
      details: Array.isArray(error.details) ? error.details.map(jsonSafe) : [],
      ...(error.cause !== undefined && depth < MAX_CAUSE_DEPTH
        ? { cause: encodeCause(error.cause, depth + 1) }
        : {}),
    };
  }
  if (error instanceof CancelledFailure) {
    return {
      kind: "cancelled",
      message: error.message,
      details: Array.isArray(error.details) ? error.details.map(jsonSafe) : [],
    };
  }
  if (error instanceof TimeoutFailure && error.timeoutType) {
    return {
      kind: "timeout",
      message: error.message,
      timeoutType: error.timeoutType as "HEARTBEAT",
    };
  }
  const record =
    typeof error === "object" && error !== null ? (error as Record<string, unknown>) : null;
  const message = (record && String(record.message)) || String(error);
  const constructorName =
    record && typeof (record.constructor as { name?: unknown } | undefined)?.name === "string"
      ? (record.constructor as { name: string }).name
      : typeof record?.name === "string"
        ? (record.name as string)
        : null;
  return { kind: "application", message, type: constructorName, nonRetryable: false, details: [] };
}

/** Encode what a turn activity threw, as the Temporal worker would report it. */
export function encodeActivityFailure(
  error: unknown,
  options: { cancelRequested: boolean },
): EncodedFailure {
  if (options.cancelRequested && error instanceof CancelledFailure) {
    return { kind: "cancelled", message: error.message };
  }
  if (options.cancelRequested && error instanceof Error && error.name === "AbortError") {
    return { kind: "cancelled", message: "Activity cancelled" };
  }
  if (error instanceof ApplicationFailure) return encodeCause(error, 0);
  // ensureApplicationFailure: the cause chain of a non-ApplicationFailure is
  // not carried; a CancelledFailure with no cancel request is reported as an
  // ApplicationFailure of type "CancelledFailure".
  const flat = encodeCause(error, MAX_CAUSE_DEPTH);
  if (flat.kind === "application") {
    const { cause: _cause, ...withoutCause } = flat;
    return withoutCause;
  }
  return {
    kind: "application",
    message: flat.message,
    type: flat.kind === "cancelled" ? "CancelledFailure" : "TimeoutFailure",
    nonRetryable: false,
    details: [],
  };
}

export function decodeCause(encoded: EncodedFailure): Error {
  switch (encoded.kind) {
    case "application":
      return new ApplicationFailure(
        encoded.message,
        encoded.type,
        encoded.nonRetryable,
        encoded.details,
        encoded.cause ? decodeCause(encoded.cause) : undefined,
      );
    case "cancelled":
      return new CancelledFailure(encoded.message, encoded.details ?? []);
    case "timeout":
      return new TimeoutFailure(encoded.message, undefined, encoded.timeoutType as never);
  }
}

export function isEncodedFailure(value: unknown): value is EncodedFailure {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === "application" || kind === "cancelled" || kind === "timeout";
}

/** The failure a session workflow sees for a failed `runAgentTurn` call. */
export function decodeTurnActivityFailure(
  encoded: EncodedFailure,
  identity: { activityId: string; activityType?: string; workerIdentity?: string },
): ActivityFailure {
  const cause = decodeCause(encoded);
  return new ActivityFailure(
    "Activity task failed",
    identity.activityType ?? "runAgentTurn",
    identity.activityId,
    encoded.kind === "timeout"
      ? RetryState.TIMEOUT
      : encoded.kind === "cancelled"
        ? RetryState.CANCEL_REQUESTED
        : encoded.kind === "application" && encoded.nonRetryable
          ? RetryState.NON_RETRYABLE_FAILURE
          : RetryState.MAXIMUM_ATTEMPTS_REACHED,
    identity.workerIdentity ?? "opengeni-postgres-orchestrator",
    cause,
  );
}

/**
 * A dispatch the sweeper (or the turn worker's own heartbeat watchdog)
 * declared lost: the same failure Temporal reports after a heartbeat timeout.
 */
export function lostTurnActivityFailure(activityId: string): ActivityFailure {
  return decodeTurnActivityFailure(
    { kind: "timeout", message: "activity Heartbeat timeout", timeoutType: "HEARTBEAT" },
    { activityId },
  );
}
