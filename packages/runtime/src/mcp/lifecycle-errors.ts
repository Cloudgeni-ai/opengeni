import type { MCPServer } from "@openai/agents";
import type { McpServerOrigin } from "../metrics";
import { mcpErrorFields } from "./setup-errors";
import type { McpTransportErrorOptions } from "./transport-errors";

export type McpLifecyclePhase = "connect" | "close";

export type McpLifecycleAwareServer = MCPServer & {
  unwrapLifecycleError?: (error: Error, phase: McpLifecyclePhase) => Error | undefined;
};

export const MCP_SDK_LIFECYCLE_NAME = "opengeni-mcp-lifecycle";

export type McpLifecycleFailure = {
  phase: McpLifecyclePhase;
  publicError: Error;
  exactError: Error;
};

export function publicMcpLifecycleError(
  error: Error,
  phase: McpLifecyclePhase,
  serverId: string,
  options: McpTransportErrorOptions = {},
): Error {
  const errorCode = phase === "connect" ? "mcp_connect_failed" : "mcp_close_failed";
  const fields = mcpErrorFields(error, errorCode, serverId, options);
  const lifecycleError = new Error(`MCP lifecycle ${phase} failed`) as Error & {
    code?: string;
    serverId?: string;
    status?: number;
    retryable?: boolean;
    origin?: string;
  };
  lifecycleError.name = "McpLifecycleError";
  lifecycleError.code = fields.errorCode;
  if (fields.serverId !== undefined) lifecycleError.serverId = fields.serverId;
  if (fields.status !== undefined) lifecycleError.status = fields.status;
  if (fields.retryable !== undefined) lifecycleError.retryable = fields.retryable;
  lifecycleError.origin = fields.origin;
  return lifecycleError;
}

export function logPublicMcpLifecycleFailure(error: Error, serverOrigin: McpServerOrigin): void {
  // Agents SDK 0.14.3 deliberately reduces tool errors to their JavaScript
  // type when tool-data logging is disabled. Emit our already-sanitized error
  // once at the boundary so operators retain stable code/server/status fields
  // without exposing the exact transport failure returned to the caller.
  const structured = error as Error & {
    code?: string;
    serverId?: string;
    status?: number;
    retryable?: boolean;
    origin?: string;
  };
  console.warn("[mcp] lifecycle operation failed", error, {
    name: error.name,
    // Who runs the server (platform or customer); `origin` is the error's source.
    serverOrigin,
    ...(structured.code === undefined ? {} : { code: structured.code }),
    ...(structured.serverId === undefined ? {} : { serverId: structured.serverId }),
    ...(structured.status === undefined ? {} : { status: structured.status }),
    ...(structured.retryable === undefined ? {} : { retryable: structured.retryable }),
    ...(structured.origin === undefined ? {} : { origin: structured.origin }),
  });
}
