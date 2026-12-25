import { type Observability, failureOrigin } from "@opengeni/observability";
import {
  MCP_LIFECYCLE_OUTCOMES,
  MCP_LIFECYCLE_POLICIES,
  MCP_SERVER_ORIGINS,
  MCP_TOOL_CALL_GROUP_RESULTS,
  MCP_TOOL_CHAT_GROUPS,
  MCP_TOOL_METRIC_EXTERNAL_LABEL,
  MCP_TOOL_SERVER_GROUPS,
} from "@opengeni/runtime";
import { UNPAID_SANDBOX_FLEET_CHECKS_METRIC, UNPAID_SANDBOX_FLEET_STATES } from "./sandbox-fleet";
import {
  TURN_OUTCOMES,
  TURN_RECOVERIES_METRIC,
  TURN_RECOVERY_CAUSES,
  type TurnOutcome,
  WORKER_DEATH_RECOVERY_OUTCOMES,
  WORKER_DEATH_TIMEOUT_TYPES,
  type WorkerDeathRecoveryOutcome,
} from "./turn-lifecycle";

export const MCP_LIFECYCLE_OPERATIONS_METRIC = {
  name: "opengeni_mcp_lifecycle_operations_total",
  help: "Total physical MCP lifecycle operations by bounded phase, policy, outcome, and server origin (platform or customer).",
} as const;

export const MCP_TOOL_CALLS_METRIC = {
  name: "opengeni_mcp_tool_calls_total",
  help: "Total physical MCP tool calls by bounded structural outcome, first-party tool (other tools are 'external') and server origin (platform or customer).",
} as const;

export const MCP_TOOL_CALL_GROUPS_METRIC = {
  name: "opengeni_mcp_tool_calls_by_group_total",
  help: "Physical tool calls to MCP servers Opengeni runs or brokers by what they say about the server (ok, server_fault, tool_error or auth_needed) and by a fixed hashed group of the server (Opengeni's own has its own group) and of the chat. Refused and cancelled calls, and errors about the request itself, are not counted.",
} as const;

export function initializeWorkerOutcomeMetrics(observability: Observability): void {
  // A little-used server's outage is a handful of calls, so every group must
  // exist before the first of them.
  for (const server_group of MCP_TOOL_SERVER_GROUPS) {
    for (const chat_group of MCP_TOOL_CHAT_GROUPS) {
      for (const result of MCP_TOOL_CALL_GROUP_RESULTS) {
        observability.incrementCounter({
          ...MCP_TOOL_CALL_GROUPS_METRIC,
          labels: { server_group, chat_group, result },
          amount: 0,
        });
      }
    }
  }
  // Every connect/close series alerts read exists from start, per origin, so
  // the first failure on a fresh worker is an increase, not a new series.
  for (const origin of MCP_SERVER_ORIGINS) {
    // The uncertain-call alerts fire on any increase, split by origin.
    observability.incrementCounter({
      ...MCP_TOOL_CALLS_METRIC,
      labels: { outcome: "outcome_uncertain", tool: MCP_TOOL_METRIC_EXTERNAL_LABEL, origin },
      amount: 0,
    });
    for (const policy of MCP_LIFECYCLE_POLICIES) {
      for (const outcome of MCP_LIFECYCLE_OUTCOMES) {
        observability.incrementCounter({
          ...MCP_LIFECYCLE_OPERATIONS_METRIC,
          labels: { phase: "connect", policy, outcome, origin },
          amount: 0,
        });
      }
      for (const outcome of ["completed", "failed"] as const) {
        observability.incrementCounter({
          ...MCP_LIFECYCLE_OPERATIONS_METRIC,
          labels: { phase: "close", policy, outcome, origin },
          amount: 0,
        });
      }
    }
  }
  for (const outcome of TURN_OUTCOMES) {
    observability.incrementCounter({
      name: "opengeni_turns_total",
      help: "Total agent turns by terminal outcome.",
      labels: { outcome, failure_origin: failureOrigin({ customerManaged: false, outcome }) },
      amount: 0,
    });
  }
  for (const cause of TURN_RECOVERY_CAUSES) {
    observability.incrementCounter({ ...TURN_RECOVERIES_METRIC, labels: { cause }, amount: 0 });
  }
  // Every unpaid fleet state exists from start, so an alert on its increase
  // fires on the first pass in that state.
  for (const state of UNPAID_SANDBOX_FLEET_STATES) {
    observability.incrementCounter({
      ...UNPAID_SANDBOX_FLEET_CHECKS_METRIC,
      labels: { state },
      amount: 0,
    });
  }
  observability.incrementCounter({
    name: "opengeni_turns_total",
    help: "Total agent turns by terminal outcome.",
    labels: { outcome: "failed", failure_origin: "customer_provider" },
    amount: 0,
  });
  observability.incrementCounter({
    name: "opengeni_turns_total",
    help: "Total agent turns by terminal outcome.",
    labels: { outcome: "failed", failure_origin: "customer_plan" },
    amount: 0,
  });
  observability.incrementCounter({
    name: "opengeni_turns_total",
    help: "Total agent turns by terminal outcome.",
    labels: { outcome: "failed", failure_origin: "customer_tool_server" },
    amount: 0,
  });
  for (const outcome of WORKER_DEATH_RECOVERY_OUTCOMES) {
    observability.incrementCounter({
      ...RETURNED_ATTEMPT_RECOVERIES_METRIC,
      labels: { outcome },
      amount: 0,
    });
    for (const timeoutType of WORKER_DEATH_TIMEOUT_TYPES) {
      observability.incrementCounter({
        name: "opengeni_turn_worker_death_recoveries_total",
        help: "Total durable same-turn worker-death recovery outcomes.",
        labels: { outcome, timeout_type: timeoutType },
        amount: 0,
      });
    }
  }
}

const RETURNED_ATTEMPT_RECOVERIES_METRIC = {
  name: "opengeni_turn_returned_attempt_recoveries_total",
  help: "Turn attempts whose activity returned without settling the turn, by what happened to the turn: recovering (tried again after a pause) or exhausted (too many in a row; the turn failed). The worker logs each one's exit reason.",
};

/**
 * An attempt returned without settling its turn, and the fenced recovery closed
 * it. Its own worker already counted the attempt as cancelled in
 * `opengeni_turns_total`, so only a turn that failed here is counted there.
 */
export function recordReturnedAttemptMetrics(
  observability: Observability,
  outcome: WorkerDeathRecoveryOutcome,
): void {
  observability.incrementCounter({ ...RETURNED_ATTEMPT_RECOVERIES_METRIC, labels: { outcome } });
  if (outcome !== "exhausted") return;
  observability.incrementCounter({
    name: "opengeni_turns_total",
    help: "Total agent turns by terminal outcome.",
    labels: {
      outcome: "failed",
      failure_origin: failureOrigin({ customerManaged: false, outcome: "failed" }),
    },
  });
}

export function recordWorkerDeathRecoveryMetrics(
  observability: Observability,
  input: {
    outcome: WorkerDeathRecoveryOutcome;
    timeoutType: "HEARTBEAT" | "SCHEDULE_TO_START";
  },
): void {
  const turnOutcome: TurnOutcome = input.outcome === "exhausted" ? "failed" : "recovering";
  observability.incrementCounter({
    name: "opengeni_turn_worker_death_recoveries_total",
    help: "Total durable same-turn worker-death recovery outcomes.",
    labels: {
      outcome: input.outcome,
      timeout_type: input.timeoutType.toLowerCase(),
    },
  });
  // The turn process that owned this attempt is gone, so its process-local
  // lifecycle tracker cannot publish the outcome. Record it from the fenced
  // control activity only after the durable recovery transaction wins.
  observability.incrementCounter({
    name: "opengeni_turns_total",
    help: "Total agent turns by terminal outcome.",
    labels: {
      outcome: turnOutcome,
      failure_origin: failureOrigin({ customerManaged: false, outcome: turnOutcome }),
    },
  });
  if (turnOutcome === "recovering") {
    observability.incrementCounter({ ...TURN_RECOVERIES_METRIC, labels: { cause: "worker" } });
  }
}
