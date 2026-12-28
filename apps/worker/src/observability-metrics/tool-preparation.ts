import {
  mcpServerTelemetryKey,
  type Observability,
  turnTelemetryKey,
} from "@opengeni/observability";
import type { McpToolListFailure, ToolPreparationPhaseMeasurement } from "@opengeni/runtime";
import { TURN_STARTUP_DURATION_BUCKETS, recordTurnStartupPhase } from "./turn-startup";
import { completedOperationSpan } from "./values";

/** One remote MCP server's cross-turn tool list lookup. */
export function recordMcpToolListCacheLookup(
  observability: Observability,
  outcome: "hit" | "miss",
): void {
  observability.incrementCounter({
    name: "opengeni_mcp_tool_list_cache_lookups_total",
    help: "Remote MCP tool lists served from the cross-turn cache (hit) or listed live (miss).",
    labels: { outcome },
  });
}

/**
 * One MCP server that lost its whole tool list. The counter counts every
 * attempt; the log line's `turnKey` is the same across a turn's attempts, so
 * the turns one server affected are the distinct `turnKey`s of its `mcpServerKey`.
 */
export function recordMcpToolListFailure(
  observability: Observability,
  turn: { workspaceId: string; sessionId: string; turnId: string },
  failure: McpToolListFailure,
): void {
  observability.incrementCounter({
    name: "opengeni_mcp_tool_list_failures_total",
    help: "MCP servers whose whole tool list was unavailable to a turn attempt, by reason.",
    labels: { reason: failure.reason, origin: failure.origin },
  });
  observability.warn("mcp tool list unavailable", {
    reason: failure.reason,
    mcpServerOrigin: failure.origin,
    mcpServerKey: mcpServerTelemetryKey(turn.workspaceId, failure.serverId),
    turnKey: turnTelemetryKey(turn.workspaceId, turn.sessionId, turn.turnId),
  });
}

/** Background MCP preparation must not inflate startup phase distributions. */
export function recordToolPreparationPhase(
  observability: Observability,
  input: ToolPreparationPhaseMeasurement & { provider: string; backend: string },
): void {
  if (input.execution === "blocking") {
    recordTurnStartupPhase(observability, {
      ...input,
      phase: `tool_${input.phase}`,
    });
    return;
  }
  completedOperationSpan(
    observability,
    `worker.tool_prepare.${input.phase}`,
    input.durationSeconds,
    {
      provider: input.provider,
      backend: input.backend,
      outcome: input.outcome,
    },
  );
  observability.observeHistogram({
    name: "opengeni_tool_background_preparation_duration_seconds",
    help: "Nonblocking MCP preparation operations; may overlap startup and later execution.",
    buckets: TURN_STARTUP_DURATION_BUCKETS,
    labels: {
      phase: input.phase,
      provider: input.provider,
      backend: input.backend,
      outcome: input.outcome,
    },
    value: Math.max(0, input.durationSeconds),
  });
}
