import {
  interactionDriverErrorClass,
  interactionDriverFrame,
  interactionDriverReason,
  parseInteractionDriverDiagnostic,
  redactInteractionDriverMessage,
} from "@opengeni/contracts";
import {
  boundClientErrorText,
  CLIENT_ERROR_DETAIL_MAX_BYTES,
  isProjectedClientErrorText,
  scrubClientErrorText,
} from "@opengeni/contracts/client-error-report";

/**
 * Bounded classification of the error underneath an operational failure, so a
 * 500 says which component refused it (the browser controller, the connected
 * machine, the database) instead of only "unexpected".
 *
 * Only reviewed closed values cross this boundary: an allowlisted error class
 * name, a closed interaction-controller error code, a connected-machine error
 * enum number, an HTTP status and a SQLSTATE. Never messages, stacks, paths,
 * identifiers or arbitrary `code` properties.
 *
 * One reviewed exception: an interaction controller's `driver_failed` adds the
 * driver's error class and failing function (code names) and its own
 * code-written message with every variable part (window titles, page text,
 * paths, free-text reasons) redacted, so an operator can tell driver failures
 * apart. The message is redacted again at the log boundary.
 *
 * A second reviewed exception: an API request that fails with an unclassified
 * internal error (500 `internal_error`, not mapped to a response by any route)
 * logs its cause's message as `causeMessage`, so the server log says why. The
 * message is scrubbed of credentials and query strings and bounded exactly
 * like a web client error message, and only the server log carries it.
 */

/** Reviewed error classes whose names carry no data. Wrappers that only
 * translate another error into a response are skipped to reach the cause. */
export const PUBLIC_ERROR_CAUSE_NAMES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "AggregateError",
  "AbortError",
  "TimeoutError",
  "ZodError",
  "PostgresError",
  "DrizzleQueryError",
  "BrowserControlActionDeadlineError",
  "BrowserControlRequestError",
  "BrowserControlProtocolError",
  "BrowserControlTransportError",
  "BrowserControlServerError",
  "BrowserControlUnsupportedError",
  "BrowserControlServerUnsupportedError",
  "BrowserSessionNotFoundError",
  "BrowserSessionOperationConflictError",
  "BrowserSessionStateError",
  "BrowserIdentityNotFoundError",
  "BrowserIdentityConflictError",
  "BrowserIdentityStateError",
  "BrowserStateUploadStateError",
  "ComputerSessionNotFoundError",
  "ComputerSessionOperationConflictError",
  "ComputerSessionStateError",
  "InteractionResourceNotFoundError",
  "InteractionResourceConflictError",
  "InteractionResourceStateError",
  "SelfhostedControlError",
  "SandboxProviderError",
  // Sandbox Channel-A and internal command outcomes, so an "unexpected"
  // file operation (an artifact publish, for example) says which step failed.
  "SynchronousCommandOutcomeUnknownError",
  "RoutingMutationOutcomeUnknownError",
  "ChannelAUnavailableError",
  "ChannelAUnsupportedError",
  "ChannelAPartialMutationError",
  "ChannelAFileSystemRouteChangedError",
  // Sandbox lease/process fences (packages/db), so a reaper or API failure
  // says which durable fence refused it.
  "SandboxWorkspaceMutationFencedError",
  "SandboxRetainedProcessTerminalError",
]);

/** The closed `code` of a sandbox workspace mutation fence
 * (packages/db SandboxWorkspaceMutationFencedError). */
export const PUBLIC_SANDBOX_FENCE_CODES: ReadonlySet<string> = new Set([
  "attempt_fenced",
  "holder_fenced",
  "lease_fenced",
  "rotation_in_progress",
  "route_fenced",
  "process_fenced",
  "capture_in_progress",
  "admission_fenced",
  "operation_invalid",
  "generation_exhausted",
  "authority_unattributed",
  "authority_revoked",
]);

const SANDBOX_FENCE_ERROR_NAMES = new Set([
  "SandboxWorkspaceMutationFencedError",
  "SandboxRetainedProcessTerminalError",
]);

/** The interaction controller's closed error codes (contracts InteractionError). */
export const PUBLIC_INTERACTION_ERROR_CODES: ReadonlySet<string> = new Set([
  "resource_not_found",
  "resource_unavailable",
  "controller_stale",
  "target_not_found",
  "target_stale",
  "observation_stale",
  "document_stale",
  "frame_stale",
  "locator_not_found",
  "locator_ambiguous",
  "unsupported",
  "permission_denied",
  "machine_locked",
  "capacity_exhausted",
  "attempt_stale",
  "operation_conflict",
  "outcome_unknown",
  "invalid_action",
  "timeout",
  "tab_not_responding",
  "tab_crashed",
  "controller_lost",
  "driver_failed",
]);

const WRAPPER_NAMES = new Set(["HTTPException", "ApiHttpError"]);
const SQLSTATE = /^[0-9A-Z]{5}$/;

export type ErrorCauseAttributes = {
  causeName?: string;
  causeCode?: string;
  causeFenceCode?: string;
  causeDriverClass?: string;
  causeDriverFrame?: string;
  causeDriverReason?: string;
  causeDriverMessage?: string;
  causeAgentCode?: number;
  causeStatus?: number;
  causeSqlState?: string;
};

/** Classify the first non-wrapper error in a cause chain. */
export function errorCauseAttributes(error: unknown): ErrorCauseAttributes {
  const cause = firstCause(error);
  return cause ? classify(cause.error, cause.name) : {};
}

/** Largest UTF-8 byte length of a logged cause message. */
export const ERROR_CAUSE_MESSAGE_MAX_BYTES = CLIENT_ERROR_DETAIL_MAX_BYTES.message;

/**
 * The scrubbed, bounded message of the first non-wrapper error in a cause
 * chain, for the server log of an unclassified internal error only. A query
 * builder's error quotes its SQL and parameters, so its database cause's
 * message is used instead.
 */
export function errorCauseMessage(error: unknown): string | undefined {
  const message = errorCauseSourceMessage(error);
  if (message === undefined) return undefined;
  const projected = boundClientErrorText(
    scrubClientErrorText(message.slice(0, 16_384)).trim(),
    ERROR_CAUSE_MESSAGE_MAX_BYTES,
  );
  return projected.length > 0 ? projected : undefined;
}

/**
 * The raw message of the same cause `errorCauseAttributes` classifies (the
 * database cause for a query builder error). Only for one-way fingerprinting;
 * never log it.
 */
export function errorCauseSourceMessage(error: unknown): string | undefined {
  const cause = firstCause(error);
  if (!cause) return undefined;
  let message = ownValue(cause.error, "message");
  if (cause.name === "DrizzleQueryError") {
    const database = ownValue(cause.error, "cause");
    message = database && typeof database === "object" ? ownValue(database, "message") : undefined;
  }
  return typeof message === "string" && message.length > 0 ? message : undefined;
}

function firstCause(error: unknown): { error: object; name: string | null } | null {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const name = reviewedName(current);
    if (name === null || !WRAPPER_NAMES.has(name)) return { error: current, name };
    current = ownValue(current, "cause");
  }
  return null;
}

/** Re-validate attributes at the log boundary; callers may pass anything. */
export function projectErrorCauseAttributes(
  attributes: Record<string, unknown>,
): ErrorCauseAttributes {
  const { causeName, causeCode, causeFenceCode, causeAgentCode, causeStatus, causeSqlState } =
    attributes;
  const driverFailed = causeName === "BrowserControlRequestError" && causeCode === "driver_failed";
  // A read that kept failing reports resource_unavailable with the driver's
  // class and frame, as a driver failure does.
  const driverDiagnosed =
    driverFailed ||
    (causeName === "BrowserControlRequestError" && causeCode === "resource_unavailable");
  const causeDriverClass = driverDiagnosed
    ? interactionDriverErrorClass(attributes.causeDriverClass)
    : null;
  const causeDriverFrame = driverDiagnosed
    ? interactionDriverFrame(attributes.causeDriverFrame)
    : null;
  const causeDriverReason = driverDiagnosed
    ? interactionDriverReason(attributes.causeDriverReason)
    : null;
  const causeDriverMessage =
    (driverFailed || causeDriverClass !== null) &&
    typeof attributes.causeDriverMessage === "string" &&
    attributes.causeDriverMessage.length <= 4_096
      ? redactInteractionDriverMessage(attributes.causeDriverMessage)
      : null;
  return {
    ...(typeof causeName === "string" && PUBLIC_ERROR_CAUSE_NAMES.has(causeName)
      ? { causeName }
      : {}),
    ...(typeof causeCode === "string" && PUBLIC_INTERACTION_ERROR_CODES.has(causeCode)
      ? { causeCode }
      : {}),
    ...(typeof causeName === "string" &&
    SANDBOX_FENCE_ERROR_NAMES.has(causeName) &&
    typeof causeFenceCode === "string" &&
    PUBLIC_SANDBOX_FENCE_CODES.has(causeFenceCode)
      ? { causeFenceCode }
      : {}),
    ...(causeDriverClass ? { causeDriverClass } : {}),
    ...(causeDriverFrame ? { causeDriverFrame } : {}),
    ...(causeDriverReason ? { causeDriverReason } : {}),
    ...(causeDriverMessage ? { causeDriverMessage } : {}),
    ...(typeof causeAgentCode === "number" &&
    Number.isInteger(causeAgentCode) &&
    causeAgentCode >= 0 &&
    causeAgentCode <= 63
      ? { causeAgentCode }
      : {}),
    ...(typeof causeStatus === "number" &&
    Number.isInteger(causeStatus) &&
    causeStatus >= 100 &&
    causeStatus <= 599
      ? { causeStatus }
      : {}),
    ...(typeof causeSqlState === "string" && SQLSTATE.test(causeSqlState) ? { causeSqlState } : {}),
  };
}

/** Re-validate a cause message at the log boundary: only an exact projection passes. */
export function projectErrorCauseMessage(attributes: Record<string, unknown>): {
  causeMessage?: string;
} {
  const { causeMessage } = attributes;
  return typeof causeMessage === "string" &&
    causeMessage.trim() === causeMessage &&
    isProjectedClientErrorText(causeMessage, "message")
    ? { causeMessage }
    : {};
}

function classify(error: object, name: string | null): ErrorCauseAttributes {
  if (name === null || !PUBLIC_ERROR_CAUSE_NAMES.has(name)) return {};
  const result: ErrorCauseAttributes = { causeName: name };
  const status = ownValue(error, "status");
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) {
    result.causeStatus = status;
  }
  if (name === "BrowserControlRequestError") {
    const interactionError = ownValue(error, "error");
    const code = ownValue(interactionError, "code");
    if (typeof code === "string" && PUBLIC_INTERACTION_ERROR_CODES.has(code)) {
      result.causeCode = code;
    }
    const diagnostic =
      code === "driver_failed" || code === "resource_unavailable"
        ? parseInteractionDriverDiagnostic(ownValue(error, "diagnostic"))
        : null;
    if (diagnostic) {
      result.causeDriverClass = diagnostic.errorClass;
      if (diagnostic.frame) result.causeDriverFrame = diagnostic.frame;
      if (diagnostic.reason) result.causeDriverReason = diagnostic.reason;
    }
    if (code === "driver_failed" || diagnostic) {
      const message = ownValue(interactionError, "message");
      if (typeof message === "string" && message.length > 0 && message.length <= 8_192) {
        result.causeDriverMessage = redactInteractionDriverMessage(message);
      }
    }
  }
  if (name === "SelfhostedControlError") {
    const code = ownValue(error, "code");
    if (typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 63) {
      result.causeAgentCode = code;
    }
  }
  if (name === "PostgresError") {
    const code = ownValue(error, "code");
    if (typeof code === "string" && SQLSTATE.test(code)) result.causeSqlState = code;
  }
  if (SANDBOX_FENCE_ERROR_NAMES.has(name)) {
    const code = ownValue(error, "code");
    if (typeof code === "string" && PUBLIC_SANDBOX_FENCE_CODES.has(code)) {
      result.causeFenceCode = code;
    }
  }
  return result;
}

function reviewedName(error: object): string | null {
  const own = ownValue(error, "name");
  if (typeof own === "string" && (PUBLIC_ERROR_CAUSE_NAMES.has(own) || WRAPPER_NAMES.has(own))) {
    return own;
  }
  try {
    const constructorName = (Object.getPrototypeOf(error) as { constructor?: { name?: unknown } })
      ?.constructor?.name;
    if (
      typeof constructorName === "string" &&
      (PUBLIC_ERROR_CAUSE_NAMES.has(constructorName) || WRAPPER_NAMES.has(constructorName))
    ) {
      return constructorName;
    }
  } catch {
    /* Untrusted proxies contribute no type information. */
  }
  return typeof own === "string" ? own : null;
}

function ownValue(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && "value" in descriptor) return descriptor.value;
    // Class fields like `readonly name = "X"` are own; prototype getters are not read.
    return undefined;
  } catch {
    return undefined;
  }
}
