import type { ToolAuthNeededPayload } from "@opengeni/contracts";
import type { DestinationPolicyReason } from "@opengeni/network";
import { mcpDestinationRefusal } from "../mcp-network";
import {
  type McpTransportErrorOptions,
  isMcpRequestTimeoutError,
  isMcpTransportConnectivityError,
  isRawMcpTransportConnectivityError,
} from "./transport-errors";

type McpPublicErrorFields = {
  errorClass: "McpOperationError";
  errorCode: McpPublicFailureCode;
  serverId?: string;
  status?: number;
  retryable?: boolean;
  /** Error class name, SDK or numeric error code and validation violation; never message text. */
  causeName?: string;
  causeCode?: string;
  causeNumber?: number;
  violation?: string;
  origin: "runtime";
};

type McpPublicFailureCode =
  | "mcp_cleanup_failed"
  | "mcp_connect_failed"
  | "mcp_close_failed"
  | "mcp_transport_failed"
  | "mcp_tools_list_failed"
  | "mcp_tool_name_overlap"
  | "mcp_tool_call_failed"
  | "mcp_account_parameter_lookup_failed";

/** Bound for looking up a connected account's parameter values; past it the call goes on unfilled. */
export const MCP_ACCOUNT_PARAMETER_LOOKUP_MS = 10_000;

/** After a lookup that found nothing, calls go on unfilled for this long before it is tried again. */
export const MCP_ACCOUNT_PARAMETER_RETRY_MS = 60_000;

/** A shared promise, abandoned (not cancelled) when this caller's signal aborts. */
export async function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return await promise;
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}

export function safeMcpServerIdentity(serverId: string): string {
  return serverId.replace(/[\u0000-\u001f\u007f]/g, "_").slice(0, 128);
}

/** Allowlisted projection for public SDK/console telemetry; internal errors stay exact. */
export function mcpErrorFields(
  error: unknown,
  errorCode: McpPublicFailureCode,
  serverId?: string,
  options: McpTransportErrorOptions = {},
): McpPublicErrorFields {
  const fields: McpPublicErrorFields = {
    errorClass: "McpOperationError",
    errorCode,
    origin: "runtime",
  };
  if (serverId !== undefined) {
    fields.serverId = safeMcpServerIdentity(serverId);
  }
  try {
    const rawStatus =
      error && typeof error === "object"
        ? ((error as { status?: unknown; statusCode?: unknown }).status ??
          (error as { statusCode?: unknown }).statusCode)
        : undefined;
    const status = Number(rawStatus);
    if (Number.isInteger(status) && status >= 100 && status <= 599) fields.status = status;
  } catch {
    // Public diagnostics are best-effort. Hostile getters/proxies must never
    // replace the exact internal failure with a logging projection failure.
  }
  try {
    if (
      isMcpRequestTimeoutError(error) ||
      isMcpTransportConnectivityError(error) ||
      isRawMcpTransportConnectivityError(error, options)
    ) {
      fields.retryable = true;
    }
  } catch {
    // Retry classification is also a public projection and must remain inert.
  }
  try {
    if (error && typeof error === "object") {
      const name = (error as { name?: unknown }).name;
      if (typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)) {
        fields.causeName = name;
      }
      const code = (error as { code?: unknown }).code;
      if (typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code)) {
        fields.causeCode = code;
      } else if (typeof code === "number" && Number.isInteger(code)) {
        fields.causeNumber = code;
      }
      const data = (error as { data?: unknown }).data;
      const violation =
        data && typeof data === "object" ? (data as { violation?: unknown }).violation : undefined;
      if (typeof violation === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(violation)) {
        fields.violation = violation;
      }
    }
  } catch {
    // The cause projection is diagnostic only and must remain inert.
  }
  return fields;
}

/**
 * Why a best-effort server's tools are missing this turn, for the model. Built
 * only from the public diagnostic projection: status, error class and code,
 * never provider message text.
 */
/**
 * Why a connection-backed server's setup got no credential, in plain words with
 * what the person can do. The connect or list then fails with a bare 401, which
 * says nothing about the cause.
 */
function mcpSetupAuthNeededReason(reason: ToolAuthNeededPayload["reason"]): string {
  switch (reason) {
    case "missing_connection":
      return "no signed-in account is available for it; the person can sign in to it and try again";
    case "expired":
    case "refresh_failed":
      return "its sign-in expired or could not be renewed; the person can sign in to it again";
    case "insufficient_scope":
      return "its sign-in lacks a permission these tools need; the person can sign in again and grant it";
    case "personal_authority_unavailable":
      return "the person's own sign-in for it is not usable in this workspace for this turn, for example right after their workspace access changed; this can clear within minutes, otherwise they can sign in to it again";
    case "resource_scope_unavailable":
      return "its sign-in does not cover the resource these tools need; the person can sign in again and choose it";
    case "designated_credential_unavailable":
      return "the account this workspace designated for it cannot be used right now; whoever manages this workspace's connectors can reconnect it";
    case "unsupported_auth":
      return "it uses a sign-in method that is not supported; it needs to be connected again";
    case "account_scope_fixed":
      return "the connected account does not include the access these tools need, and it cannot be added here";
  }
}

export function mcpUnavailableReason(
  error: unknown,
  phase: "connect" | "list",
  /** The credential refusal behind the failure, when its setup had one. */
  authNeededReason?: ToolAuthNeededPayload["reason"],
  /** What the transport knew about the address, when the request never got an answer. */
  address: { destinationPolicyReason?: DestinationPolicyReason; unreachable?: boolean } = {},
): string {
  const what = phase === "connect" ? "could not connect" : "connected but could not list its tools";
  if (authNeededReason) return `${what}: ${mcpSetupAuthNeededReason(authNeededReason)}.`;
  const fields = mcpErrorFields(
    error,
    phase === "connect" ? "mcp_connect_failed" : "mcp_tools_list_failed",
  );
  // The MCP SDK's HTTP transports (StreamableHTTPError, SseError) report the
  // response status as a numeric `code`, with no `status`. McpError's `code` is
  // the server's JSON-RPC error code, which can be any integer (including
  // positive ones such as 403) and is never an HTTP status. Match McpError by
  // name, which its subclasses inherit, so duplicate SDK copies are covered.
  const status =
    fields.status ??
    (fields.causeName !== "McpError" &&
    fields.causeNumber !== undefined &&
    fields.causeNumber >= 100 &&
    fields.causeNumber <= 599
      ? fields.causeNumber
      : undefined);
  // An HTTP or JSON-RPC answer means the address was reached, whatever the
  // transport's retry classification says.
  const answered = status !== undefined || fields.causeName === "McpError";
  const addressReason = mcpAddressUnavailableReason({
    ...address,
    unreachable: address.unreachable === true && !answered,
  });
  if (addressReason) return `${what}: ${addressReason}.`;
  const code =
    fields.causeCode ??
    (fields.causeNumber === undefined || fields.causeNumber === status
      ? undefined
      : `code ${fields.causeNumber}`);
  const detail = [
    status === undefined ? undefined : `HTTP ${status}`,
    [fields.causeName, code].filter(Boolean).join(" ") || undefined,
  ]
    .filter(Boolean)
    .join(", ");
  const next =
    status === 401 || status === 403
      ? "; its connection may need to be signed in again"
      : fields.retryable
        ? "; this may be temporary"
        : "";
  return `${what}${detail ? ` (${detail})` : ""}${next}`;
}

/**
 * Why the connector's address gave no answer, in plain words. None of these
 * is a credential problem: the connection stays as it is and every turn tries
 * the address again, so the model must not send the person to reconnect.
 */
function mcpAddressUnavailableReason(address: {
  destinationPolicyReason?: DestinationPolicyReason;
  unreachable?: boolean;
}): string | undefined {
  const reason = address.destinationPolicyReason;
  const refusal = mcpDestinationRefusal(reason);
  if (reason === "dns_failed" || refusal === "unresolvable")
    return "this deployment could not find the connector's address (its DNS lookup failed). This is not a sign-in problem and nothing needs reconnecting: the address is tried again automatically on every turn, so it works again by itself once it can be found";
  if (refusal === "blocked")
    return "this deployment's network rules do not allow the connector's address. This is not a sign-in problem: whoever manages this deployment can allow the address, and it is tried again automatically on every turn";
  if (address.unreachable)
    return "the connector's address could not be reached (the connection was refused or timed out). This is not a sign-in problem and nothing needs reconnecting: it is tried again automatically on every turn";
  return undefined;
}
