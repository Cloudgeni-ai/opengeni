import type { Observability } from "@opengeni/observability";
import type { ToolPreparationPhaseMeasurement } from "@opengeni/runtime";
import { TURN_STARTUP_PHASE_BUCKETS, recordTurnStartupPhase } from "./turn-startup";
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
    buckets: TURN_STARTUP_PHASE_BUCKETS,
    labels: {
      phase: input.phase,
      provider: input.provider,
      backend: input.backend,
      outcome: input.outcome,
    },
    value: Math.max(0, input.durationSeconds),
  });
}
