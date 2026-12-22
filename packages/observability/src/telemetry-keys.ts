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
