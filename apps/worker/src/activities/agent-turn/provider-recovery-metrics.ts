import type { Observability } from "@opengeni/observability";
import type { TurnRecoveryCause } from "../../observability-metrics/turn-lifecycle";
import {
  FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE,
  MCP_SERVICE_UNAVAILABLE_RECOVERY_CODE,
} from "./provider-recovery-policy";

export type ProviderRecoveryObservation = {
  startedAt: number;
  cause: "rate_limited" | "unavailable" | "connectivity";
};

export function providerRecoveryCause(code: unknown): ProviderRecoveryObservation["cause"] | null {
  if (code === "provider_rate_limited") return "rate_limited";
  if (code === "provider_unavailable" || code === "provider_overloaded") return "unavailable";
  if (code === "upstream_connectivity_unavailable" || code === "provider_unreachable") {
    return "connectivity";
  }
  return null;
}

const TOOL_RECOVERY_CODES: ReadonlySet<string> = new Set([
  FIRST_PARTY_MCP_SETUP_UNAVAILABLE_CODE,
  MCP_SERVICE_UNAVAILABLE_RECOVERY_CODE,
  "mcp_transport_unavailable",
  "mcp_transport_timeout",
]);

/** Bounded cause of a retryable run-failure recovery, from its recovery code. */
export function turnRecoveryCauseForCode(code: unknown): TurnRecoveryCause {
  if (providerRecoveryCause(code)) return "provider";
  if (typeof code === "string" && TOOL_RECOVERY_CODES.has(code)) return "tool";
  return "other";
}

export function readProviderRecoveryObservation(
  metadata: Record<string, unknown>,
): ProviderRecoveryObservation | undefined {
  const cause = providerRecoveryCause(metadata.providerRecoveryReason);
  const startedAt =
    typeof metadata.providerRecoveryStartedAt === "string"
      ? Date.parse(metadata.providerRecoveryStartedAt)
      : Number.NaN;
  return cause && Number.isFinite(startedAt) ? { cause, startedAt } : undefined;
}

/** Operational observations only; never retry authority, billing or diagnostics. */
export function recordProviderRecoveryOutcome(
  observability: Observability,
  input: {
    route?: { provider: string; model: string } | undefined;
    cause: ProviderRecoveryObservation["cause"];
    outcome: "scheduled" | "recovered" | "exhausted";
    delayMs?: number;
    elapsedMs?: number;
  },
): void {
  if (!input.route) return;
  const labels = { ...input.route, cause: input.cause, outcome: input.outcome };
  try {
    observability.incrementCounter({
      name: "opengeni_model_recovery_total",
      help: "Observed model recovery decisions and successful resumptions.",
      labels,
    });
    if (input.delayMs !== undefined) {
      observability.observeHistogram({
        name: "opengeni_model_recovery_delay_seconds",
        help: "Scheduled model recovery delay, including provider hints and jitter.",
        labels: { ...input.route, cause: input.cause },
        value: Math.max(0, input.delayMs) / 1_000,
      });
    }
    if (input.elapsedMs !== undefined) {
      observability.observeHistogram({
        name: "opengeni_model_recovery_duration_seconds",
        help: "Elapsed recovery episode including backoff, preparation and model requests.",
        labels,
        value: Math.max(0, input.elapsedMs) / 1_000,
      });
    }
  } catch {
    // Metrics cannot interrupt settlement or model progress.
  }
}
