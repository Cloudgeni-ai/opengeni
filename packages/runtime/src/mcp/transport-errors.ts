import type { Settings } from "@opengeni/config";
import { errorMessage } from "@opengeni/contracts/values";
import { isMcpRequestNotSentMark } from "../mcp-network";
import type { McpServerOrigin } from "../metrics";
import { providerErrorFields } from "../model-provider-failure";
import { isCodexAppsMcpServer } from "./server-identity";

export function exactErrorMessage(error: unknown): string {
  try {
    return errorMessage(error);
  } catch {
    return "MCP tool call failed";
  }
}

type McpTransportError = Error & {
  status?: number;
  code?: number;
  mcpTransportFailureKind?: McpTransportFailureKind;
};

type McpTransportFailureKind = "request_timeout" | "connectivity_unavailable";

export type McpTransportErrorOptions = {
  /**
   * The failed operation was connect/tools-list for a required first-party MCP
   * server. Those setup requests have no external side effect; the worker
   * checkpoints any preceding model/tool truth before recovering the same turn.
   * A rolling API replacement can briefly surface either the old route's 404 or
   * a statusless plain transport Error.
   */
  recoverySafeSetup?: boolean;
};

// Lifecycle errors must cross the SDK boundary as structural safe errors while
// the authoritative caller receives the original Error object. Keep retry
// classification out-of-band so exact Error identity and content are unchanged.
const mcpTransportFailureKinds = new WeakMap<object, McpTransportFailureKind>();

const firstPartyMcpSetupFailures = new WeakSet<object>();

// Setup failures (connect, setup tools/list) of servers the customer attached.
// Attribution only (see MCP_SERVER_ORIGINS); never a retry or authorization input.
const customerMcpServerFailures = new WeakSet<object>();

// Those a 401 or 403 answer caused, where the SDK dropped the status because
// the server's URL holds a credential. Their text still names that server.
const redactedCustomerMcpAccessRefusals = new WeakSet<object>();

// Thrown setup failures that also carry a failure of one of our own servers.
// Wins over customerMcpServerFailures, so a joint failure stays ours.
const platformMcpServerFailures = new WeakSet<object>();

export function markCustomerMcpServerFailure(...errors: unknown[]): void {
  for (const error of errors) {
    if (error && typeof error === "object") customerMcpServerFailures.add(error);
  }
}

/**
 * `thrown` is the one failure surfaced for several concurrent server setups.
 * When any of `failures` is not a customer server's, or a setup of ours had
 * not finished when it was surfaced, it stays ours.
 */
export function attributeMcpSetupFailure(
  thrown: unknown,
  failures: readonly unknown[],
  oursStillRunning = false,
): void {
  if (!thrown || typeof thrown !== "object") return;
  if (oursStillRunning || failures.some((failure) => !isCustomerMcpServerFailure(failure))) {
    platformMcpServerFailures.add(thrown);
  }
}

/**
 * Whether a turn failed because a server the customer attached (not one
 * Opengeni runs) could not be set up: its connect or setup tools/list failed.
 * Follows `cause` links a bounded depth; an AggregateError counts only when
 * every member does, and a failure surfaced for several servers counts only
 * when none of them is ours, so a failure of one of our own servers stays ours.
 */
export function isCustomerMcpServerFailure(error: unknown): boolean {
  return customerMcpServerFailureAt(error, 0, { nodes: 0 });
}

function customerMcpServerFailureAt(
  error: unknown,
  depth: number,
  budget: { nodes: number },
): boolean {
  if (!error || typeof error !== "object" || depth > MCP_TRANSPORT_ERROR_MAX_DEPTH) return false;
  // One node budget for the whole walk, like inspectMcpTransportError.
  budget.nodes += 1;
  if (budget.nodes > MCP_TRANSPORT_ERROR_MAX_NODES) return false;
  if (platformMcpServerFailures.has(error)) return false;
  if (customerMcpServerFailures.has(error)) return true;
  try {
    if (error instanceof AggregateError) {
      const members = Array.isArray(error.errors) ? error.errors : [];
      return (
        members.length > 0 &&
        members.every((member) => customerMcpServerFailureAt(member, depth + 1, budget))
      );
    }
    return customerMcpServerFailureAt((error as { cause?: unknown }).cause, depth + 1, budget);
  } catch {
    // Hostile getters cannot move a failure off our own books.
    return false;
  }
}

/**
 * Who runs this server, for metrics and failure attribution only. Our own
 * first-party servers, in-process connector bridges and Codex Apps are ours
 * whatever the config says. So is any server reached through our connection
 * broker (`connectionRef`): a broker, credential or egress fault there is
 * ours to fix. Otherwise only a server the customer attached by its URL
 * (tagged `origin: "customer"` where it enters settings) is the customer's.
 */
export function mcpServerOriginFor(
  config: Settings["mcpServers"][number],
  firstParty: boolean,
  bridge: boolean,
): McpServerOrigin {
  return config.connectionRef ? "platform" : mcpToolCallOriginFor(config, firstParty, bridge);
}

/**
 * Who answers a tool call sent to this server. Our broker takes part in
 * connecting (`serverOrigin`); a call's outcome, including a sign-in the
 * account needs, belongs to the server, so a brokered customer server is
 * theirs here. A broker fault across many customers shows in the customer
 * tool-failure safety-net alert.
 */
export function mcpToolCallOriginFor(
  config: Settings["mcpServers"][number],
  firstParty: boolean,
  bridge: boolean,
): McpServerOrigin {
  if (firstParty || bridge || isCodexAppsMcpServer(config)) return "platform";
  return config.origin === "customer" ? "customer" : "platform";
}

function mcpTransportFailureKind(error: object): McpTransportFailureKind | undefined {
  try {
    const inline = (error as Record<string, unknown>).mcpTransportFailureKind;
    if (inline === "request_timeout" || inline === "connectivity_unavailable") return inline;
  } catch {
    // Hostile getters/proxies cannot replace the exact internal failure or
    // widen its retry classification.
  }
  return mcpTransportFailureKinds.get(error);
}

const MCP_CONNECTIVITY_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EPIPE",
]);

// Undici's typed transport failures, retried only at the required first-party
// connect/tools-list boundary: a socket lost mid-request, and a connection
// that did not open in time (undici's own spelling of ETIMEDOUT while
// connecting, as when the API is being replaced or briefly overloaded).
const MCP_SETUP_TRANSPORT_ERROR_CODES = new Set(["UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);

const MCP_REQUEST_TIMEOUT_MESSAGES = new Set([
  "Request timed out",
  "MCP error -32001: Request timed out",
  "Maximum total timeout exceeded",
  "MCP error -32001: Maximum total timeout exceeded",
]);

// The client SDK's own RequestTimeout for its version negotiation probe, the
// first request to a server it has not negotiated with yet (as when a connect
// never completes on first contact).
const MCP_PROBE_TIMEOUT_MESSAGE =
  /^(?:MCP error -32001: )?Version negotiation probe timed out after \d+ms$/;

// -32000 also sits at the edge of JSON-RPC's implementation-defined server
// error range, so the numeric code alone cannot prove a transport closure.
const MCP_CONNECTION_CLOSED_MESSAGES = new Set([
  "Connection closed",
  "MCP error -32000: Connection closed",
]);

const MCP_TRANSPORT_ERROR_MAX_DEPTH = 8;

const MCP_TRANSPORT_ERROR_MAX_NODES = 32;

const MCP_TRANSPORT_ERROR_NESTED_KEYS = ["error", "cause", "response", "data"] as const;

export function inspectMcpTransportError(
  error: unknown,
  seen = new WeakSet<object>(),
): {
  complete: boolean;
  hasConnectionClosed: boolean;
  hasConnectivityCode: boolean;
  hasSetupTransportCode: boolean;
  hasConnectivityMarker: boolean;
  hasTypedError: boolean;
  hasRequestTimeout: boolean;
  hasNotSentCode: boolean;
  httpStatuses: number[];
  statuses: number[];
} {
  const pending: Array<{ depth: number; value: unknown }> = [{ depth: 0, value: error }];
  const httpStatuses: number[] = [];
  const statuses: number[] = [];
  let hasConnectionClosed = false;
  let hasConnectivityCode = false;
  let hasSetupTransportCode = false;
  let hasConnectivityMarker = false;
  let hasTypedError = false;
  let hasRequestTimeout = false;
  let hasNotSentCode = false;
  let inspectedNodes = 0;
  let complete = true;

  while (pending.length > 0 && inspectedNodes < MCP_TRANSPORT_ERROR_MAX_NODES) {
    const current = pending.shift()!;
    if (!current.value || typeof current.value !== "object" || seen.has(current.value)) {
      continue;
    }
    seen.add(current.value);
    inspectedNodes += 1;
    const record = current.value as Record<string, unknown>;
    let httpStatusValues: unknown[];
    let statusValues: unknown[];
    let code: unknown;
    let failureKind: unknown;
    let message: unknown;
    try {
      const status = record.status;
      const statusCode = record.statusCode;
      code = record.code;
      httpStatusValues = [status, statusCode];
      statusValues = [...httpStatusValues, code];
      failureKind = record.mcpTransportFailureKind;
      message = record.message;
      if (
        current.value instanceof Error &&
        Object.getPrototypeOf(current.value) !== Error.prototype
      ) {
        hasTypedError = true;
      }
    } catch {
      complete = false;
      continue;
    }
    for (const value of httpStatusValues) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 100 && value <= 599) {
        httpStatuses.push(value);
      }
    }
    for (const value of statusValues) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 100 && value <= 599) {
        statuses.push(value);
      }
    }
    if (typeof code === "string" && MCP_SETUP_TRANSPORT_ERROR_CODES.has(code)) {
      hasSetupTransportCode = true;
    }
    if (typeof code === "string" && MCP_CONNECTIVITY_ERROR_CODES.has(code.toUpperCase())) {
      hasConnectivityCode = true;
    }
    if (failureKind === "connectivity_unavailable") {
      hasConnectivityMarker = true;
    }
    // Only the exact error the physical MCP request rejected with (see
    // guardedMcpFetch); never another error carrying the same code.
    if (isMcpRequestNotSentMark(current.value)) hasNotSentCode = true;
    if (
      code === -32_000 &&
      typeof message === "string" &&
      MCP_CONNECTION_CLOSED_MESSAGES.has(message)
    ) {
      hasConnectionClosed = true;
    }
    const timeoutCode = typeof code === "number" ? code : statusValues[0];
    if (
      failureKind === "request_timeout" ||
      (timeoutCode === -32_001 &&
        typeof message === "string" &&
        (MCP_REQUEST_TIMEOUT_MESSAGES.has(message) || MCP_PROBE_TIMEOUT_MESSAGE.test(message)))
    ) {
      hasRequestTimeout = true;
    }

    for (const key of MCP_TRANSPORT_ERROR_NESTED_KEYS) {
      let nested: unknown;
      try {
        nested = record[key];
      } catch {
        complete = false;
        continue;
      }
      if (!nested || typeof nested !== "object" || seen.has(nested)) {
        continue;
      }
      if (current.depth >= MCP_TRANSPORT_ERROR_MAX_DEPTH) {
        complete = false;
        continue;
      }
      pending.push({ depth: current.depth + 1, value: nested });
    }
  }

  if (pending.length > 0) {
    complete = false;
  }
  return {
    complete,
    hasConnectionClosed,
    hasConnectivityCode,
    hasSetupTransportCode,
    hasConnectivityMarker,
    hasTypedError,
    hasRequestTimeout,
    hasNotSentCode,
    httpStatuses,
    statuses,
  };
}

/**
 * Whether a server the customer attached answered its setup with HTTP 401 or
 * 403 and nothing else. For wording a failed turn only: never a retry or
 * authorization input.
 */
export function isCustomerMcpAccessRefusal(error: unknown): boolean {
  if (!isCustomerMcpServerFailure(error)) return false;
  // The client SDK carries a refused request's HTTP status as a numeric `code`.
  const { complete, statuses } = inspectMcpTransportError(error);
  return (
    complete &&
    statuses.every((status) => status === 401 || status === 403) &&
    (statuses.length > 0 || isRedactedCustomerMcpAccessRefusal(error))
  );
}

export function markRedactedCustomerMcpAccessRefusal(...errors: object[]): void {
  for (const error of errors) redactedCustomerMcpAccessRefusals.add(error);
}

/**
 * Whether that refusal came from a server whose URL holds a credential, so the
 * error's own text (its host and path) must not be shown or stored.
 */
export function isRedactedCustomerMcpAccessRefusal(error: unknown): boolean {
  let current = error;
  try {
    for (let depth = 0; depth <= MCP_TRANSPORT_ERROR_MAX_DEPTH; depth += 1) {
      if (!current || typeof current !== "object") return false;
      if (redactedCustomerMcpAccessRefusals.has(current)) return true;
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // A hostile getter names no refusal.
  }
  return false;
}

/**
 * Classify an allowlisted transport-connectivity meaning across MCP SDK
 * wrappers. HTTP client failures remain authoritative and fail closed even if
 * a nested object also carries a socket-looking code. Classification never
 * rewrites the source diagnostic.
 */
export function isRawMcpTransportConnectivityError(
  error: unknown,
  options: McpTransportErrorOptions = {},
): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const inspection = inspectMcpTransportError(error);
  if (inspection.hasConnectivityMarker) {
    return true;
  }
  if (!inspection.complete) {
    return false;
  }
  if (
    inspection.statuses.some(
      (status) =>
        status >= 400 && status < 500 && !(options.recoverySafeSetup === true && status === 404),
    )
  ) {
    return false;
  }
  if (inspection.statuses.some((status) => status >= 500 && status < 600)) {
    return true;
  }
  if (options.recoverySafeSetup === true && inspection.statuses.includes(404)) {
    return true;
  }
  // Undici's typed socket loss and connect timeout are safe to recover only
  // during the explicit first-party initialize/tools-list boundary, never
  // after a tool invocation.
  if (
    inspection.hasConnectivityCode ||
    (options.recoverySafeSetup === true && inspection.hasSetupTransportCode)
  ) {
    return true;
  }
  // The MCP SDK can erase the transport's socket code while wrapping a failed
  // first-party initialize/tools-list request. Retry only its plain statusless
  // Error shape. Typed parser, validation, and programming errors remain
  // terminal so a broken protocol implementation cannot masquerade as rollout
  // unavailability.
  let isPlainError = false;
  try {
    isPlainError = error instanceof Error && Object.getPrototypeOf(error) === Error.prototype;
  } catch {
    // A hostile proxy is not a rollout-safe plain transport Error.
  }
  return (
    options.recoverySafeSetup === true &&
    inspection.statuses.length === 0 &&
    !inspection.hasTypedError &&
    isPlainError
  );
}

/**
 * Test only the typed marker emitted by `mcpTransportErrorWithRetryMetadata`. Callers
 * outside the MCP boundary must not infer MCP ownership from a generic 5xx or
 * socket-shaped provider error.
 */
export function isMcpTransportConnectivityError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    mcpTransportFailureKind(error) === "connectivity_unavailable"
  );
}

/** The connection under a call ended, or a proxy lost the server behind it.
 * Only for calls that change nothing: the server may have run this one. */
export function isMcpConnectionLostError(error: unknown): boolean {
  const inspection = inspectMcpTransportError(error);
  return (
    inspection.hasConnectivityCode ||
    inspection.hasSetupTransportCode ||
    inspection.hasConnectionClosed ||
    inspection.httpStatuses.some((status) => status === 502 || status === 503 || status === 504)
  );
}

/**
 * An MCP server that could not be reached: its transport failed to connect,
 * timed out, or carried a typed socket/DNS failure. Used to say "try again"
 * for a server that dropped out of a preparation, never to retry a call.
 */
export function isMcpServerUnreachableError(error: unknown): boolean {
  try {
    if (!error || typeof error !== "object") return false;
    if (isMcpRequestTimeoutError(error) || isMcpTransportConnectivityError(error)) return true;
    if (isRawMcpTransportConnectivityError(error)) return true;
    return isMcpRequestNotSentError(error);
  } catch {
    return false;
  }
}

/**
 * A failure that proves the request never left: its chain holds the exact
 * error a physical MCP POST rejected with while connecting (marked by
 * guardedMcpFetch), with no HTTP response, timeout or closed connection. A
 * caller may say the outcome is known (nothing happened) and retrying is safe.
 */
export function isMcpRequestNotSentError(error: unknown): boolean {
  try {
    if (!error || typeof error !== "object") return false;
    const inspection = inspectMcpTransportError(error);
    return (
      inspection.complete &&
      inspection.hasNotSentCode &&
      inspection.httpStatuses.length === 0 &&
      !inspection.hasConnectionClosed &&
      !inspection.hasRequestTimeout
    );
  } catch {
    return false;
  }
}

/** Only the verified required first-party connect/list boundary may grant this wait. */
export function isFirstPartyMcpSetupUnavailableError(error: unknown): boolean {
  return !!error && typeof error === "object" && firstPartyMcpSetupFailures.has(error);
}

/**
 * An MCP connectivity failure whose server answered HTTP 503 Service
 * Unavailable: it is reachable but refusing work for now, as a server does
 * while it is being deployed or maintained. Callers wait such a server out
 * for longer than a server that cannot be reached at all.
 */
export function isMcpServiceUnavailableError(error: unknown): boolean {
  if (!isMcpTransportConnectivityError(error)) return false;
  const inspection = inspectMcpTransportError(error as object);
  return inspection.statuses.includes(503);
}

/**
 * Preserve the MCP SDK's exact request-timeout meaning. The numeric code is not sufficient:
 * Streamable HTTP also uses -32001 for "Session not found" and arbitrary
 * AbortSignal reasons, so only the SDK's two owned timeout messages qualify.
 */
export function isMcpRequestTimeoutError(error: unknown, seen = new WeakSet<object>()): boolean {
  return inspectMcpTransportError(error, seen).hasRequestTimeout;
}

const MCP_TIMEOUT_WORDING =
  /(?:request\s+timed\s+out|request\s+timeout|\btimed\s+out\b|\btimeout\b|ETIMEDOUT)/i;

/**
 * An MCP transport/request timeout that escaped the SDK's per-tool error
 * boundary: the SDK's own typed timeout, or MCP-qualified timeout text in the
 * MCP error format (connect, tools/list or next-loop transport work can
 * reject after a prior tool output was published). An unrelated sandbox or
 * model timeout and MCP's application-defined "Authentication required"
 * signal never match. Returns the matched MCP text, if any, as evidence.
 */
export function classifyMcpTransportTimeout(error: unknown): { evidence?: string } | null {
  const fields = providerErrorFields(error);
  const matchedText = fields.find(
    (value) =>
      /\bmcp\b/i.test(value) &&
      MCP_TIMEOUT_WORDING.test(value) &&
      !/authentication\s+required/i.test(value),
  );
  if (!matchedText && !isMcpRequestTimeoutError(error)) return null;
  const matched = matchedText ?? fields.find((value) => /\bmcp\b/i.test(value));
  return matched ? { evidence: matched } : {};
}

function markFirstPartyMcpSetupFailure(error: object, options: McpTransportErrorOptions): void {
  if (options.recoverySafeSetup !== true) return;
  const inspection = inspectMcpTransportError(error);
  if (!inspection.complete || inspection.statuses.some((status) => status >= 400 && status < 500))
    return;
  // Generic statusless Errors and route 404s retain bounded recovery. They may
  // be configuration/programming faults, not evidence that our API is down.
  if (
    inspection.hasConnectivityCode ||
    inspection.hasSetupTransportCode ||
    inspection.statuses.some((status) => status === 502 || status === 503 || status === 504)
  ) {
    firstPartyMcpSetupFailures.add(error);
  }
}

export function mcpTransportErrorWithRetryMetadata(
  error: unknown,
  options: McpTransportErrorOptions = {},
): McpTransportError {
  const classified =
    error instanceof Error
      ? (error as McpTransportError)
      : (new Error(exactErrorMessage(error), {
          cause: error,
        }) as McpTransportError);
  if (isMcpRequestTimeoutError(error)) {
    mcpTransportFailureKinds.set(classified, "request_timeout");
  } else if (isRawMcpTransportConnectivityError(error, options)) {
    mcpTransportFailureKinds.set(classified, "connectivity_unavailable");
    markFirstPartyMcpSetupFailure(classified, options);
  }
  return classified;
}

export function exactMcpLifecycleError(
  error: unknown,
  options: McpTransportErrorOptions = {},
): Error {
  const exactError = error instanceof Error ? error : new Error(String(error), { cause: error });
  if (isMcpRequestTimeoutError(error)) {
    mcpTransportFailureKinds.set(exactError, "request_timeout");
  } else if (isRawMcpTransportConnectivityError(error, options)) {
    mcpTransportFailureKinds.set(exactError, "connectivity_unavailable");
    markFirstPartyMcpSetupFailure(exactError, options);
  }
  return exactError;
}
