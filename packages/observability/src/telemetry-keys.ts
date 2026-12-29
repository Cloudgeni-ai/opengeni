import { createHash } from "node:crypto";

/**
 * Stable, non-reversible correlation key for one logical sandbox lease. Public
 * telemetry intentionally drops workspace/group identifiers; this key lets an
 * operator correlate API, worker, and reaper failures without publishing
 * either UUID. The domain separator prevents reuse as a generic identifier
 * digest.
 */
export function sandboxLeaseTelemetryKey(workspaceId: string, sandboxGroupId: string): string {
  return `slk_${createHash("sha256")
    .update("opengeni:sandbox-lease-telemetry:v1\0")
    .update(workspaceId)
    .update("\0")
    .update(sandboxGroupId)
    .digest("hex")
    .slice(0, 32)}`;
}

/** The `sessionKey` of error logs: finds a chat for whoever can read the
 * database (docs/session-storage-lifecycle.md), without its id in the log. */
export function sessionTelemetryKey(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}

/** Content-free lookup key for a worker execution attempt, never a metric label.
 * Operators derive it from authorized session/attempt records to find a trace
 * without publishing raw tenancy or conversation identifiers to telemetry. */
export function turnExecutionTelemetryKey(
  workspaceId: string,
  sessionId: string,
  attemptId: string,
): string {
  return `turn_${createHash("sha256")
    .update("opengeni:turn-execution-telemetry:v1\0")
    .update(workspaceId)
    .update("\0")
    .update(sessionId)
    .update("\0")
    .update(attemptId)
    .digest("hex")
    .slice(0, 32)}`;
}

/** Content-free key for one MCP server route in one workspace: the same on every
 * turn, so failures of one server can be told from failures of several. The
 * workspace scopes it, so a guessable server id cannot be looked up or matched
 * across workspaces. Logs only, never a metric label. */
export function mcpServerTelemetryKey(workspaceId: string, serverId: string): string {
  return `msk_${createHash("sha256")
    .update("opengeni:mcp-server-telemetry:v1\0")
    .update(workspaceId)
    .update("\0")
    .update(serverId)
    .digest("hex")
    .slice(0, 32)}`;
}

/** Content-free key for one logical turn. Unlike the execution key above it is
 * the same for every attempt, so distinct affected turns can be counted across
 * retries and worker restarts. Logs only, never a metric label. */
export function turnTelemetryKey(workspaceId: string, sessionId: string, turnId: string): string {
  return `ltk_${createHash("sha256")
    .update("opengeni:logical-turn-telemetry:v1\0")
    .update(workspaceId)
    .update("\0")
    .update(sessionId)
    .update("\0")
    .update(turnId)
    .digest("hex")
    .slice(0, 32)}`;
}
