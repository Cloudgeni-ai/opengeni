import type { McpServerOrigin } from "../metrics";
import { mcpErrorFields } from "./setup-errors";
import {
  inspectMcpTransportError,
  isMcpRequestTimeoutError,
  isMcpServerUnreachableError,
} from "./transport-errors";

/** Every reason a server's tool list can fail for. Closed: these are metric labels. */
export const MCP_TOOL_LIST_FAILURE_REASONS = [
  "auth_needed",
  "destination_blocked",
  "too_large",
  "timeout",
  "unreachable",
  "invalid_result",
  "server_error",
  "other",
] as const;
export type McpToolListFailureReason = (typeof MCP_TOOL_LIST_FAILURE_REASONS)[number];

/** One server that lost its whole tool list in one turn attempt. `serverId` is
 * for correlation only: hash it before logging and never label a metric with it. */
export type McpToolListFailure = {
  serverId: string;
  reason: McpToolListFailureReason;
  origin: McpServerOrigin;
};

export function mcpToolListFailureReason(
  error: unknown,
  known: { authNeeded: boolean; destinationBlocked: boolean; tooLarge: boolean },
): McpToolListFailureReason {
  if (known.tooLarge) return "too_large";
  if (known.authNeeded) return "auth_needed";
  if (known.destinationBlocked) return "destination_blocked";
  try {
    const fields = mcpErrorFields(error, "mcp_tools_list_failed");
    if (fields.causeCode === "INVALID_RESULT") return "invalid_result";
    // A server's own JSON-RPC error code can be any integer, 403 included, and
    // is never an HTTP status.
    const answeredError = fields.causeName === "McpError" || fields.causeName === "ProtocolError";
    const { httpStatuses, statuses } = inspectMcpTransportError(error);
    const status = answeredError ? httpStatuses[0] : (httpStatuses[0] ?? statuses[0]);
    if (status === 401 || status === 403) return "auth_needed";
    if (isMcpRequestTimeoutError(error)) return "timeout";
    if (status !== undefined) return "server_error";
    if (isMcpServerUnreachableError(error)) return "unreachable";
    if (answeredError) return "server_error";
  } catch {
    // Classification is diagnostic and must never replace the failure.
  }
  return "other";
}
