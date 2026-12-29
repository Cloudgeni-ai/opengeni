import { INTERACTION_DESTINATION_FAILURE_REASONS } from "@opengeni/contracts";
import type { Observability } from "./observability";
import { boundedMetricDuration, boundedMetricEnum, recordObserverFailure } from "./values";

const INTERACTION_RESOURCES = new Set(["browser", "computer"]);

const INTERACTION_OPERATIONS = new Set([
  "create",
  "end",
  "suspend",
  "resume",
  "publish",
  "observe",
  "act",
  "open_target",
  "select_target",
  "close_target",
  "attach",
  "auth_start",
  "auth_report",
  "auth_verify",
  "intervention_create",
  "intervention_resolve",
]);

const INTERACTION_OUTCOMES = new Set([
  "prepared",
  "dispatched",
  "completed",
  "failed",
  "denied",
  "outcome_unknown",
  "stale",
  "cancelled",
]);

/** Receipt error codes (InteractionError.code) plus HTTP-derived refusals. */
export const INTERACTION_OPERATION_REASONS = new Set([
  "none",
  "resource_not_found",
  "resource_unavailable",
  "controller_stale",
  "target_not_found",
  "target_stale",
  "observation_stale",
  "document_stale",
  "frame_stale",
  "locator_not_found",
  "locator_ambiguous",
  "locator_condition_unmet",
  "unsupported",
  "permission_denied",
  "machine_locked",
  "capacity_exhausted",
  "attempt_stale",
  "operation_conflict",
  "outcome_unknown",
  "invalid_action",
  "timeout",
  "tab_not_responding",
  "tab_crashed",
  "controller_lost",
  "driver_failed",
  // The website the browser was asked to load failed, not the browser.
  ...INTERACTION_DESTINATION_FAILURE_REASONS,
  "action_failed",
  "stale",
  "unauthenticated",
  "access_denied",
  "not_found",
  "conflict",
  "invalid_request",
  "rate_limited",
  "unavailable",
  "internal",
  "rejected",
  "control_unsupported",
  "control_os",
  "control_not_found",
  "control_consent_required",
  "control_timeout",
  "control_draining",
  "control_protocol",
  "control_stream",
  "control_agent_offline",
  "control_fenced",
  "control_payload_too_large",
  "control_unknown",
]);

const INTERACTION_MODES = new Set([
  "semantic",
  "coordinate",
  "keyboard",
  "clipboard",
  "permission",
  "lifecycle",
  "media",
  "auth",
  "human",
  "automated",
]);

const INTERACTION_AUTH_STATES = new Set([
  "discovering",
  "awaiting_choice",
  "awaiting_external_action",
  "working",
  "verified",
  "failed",
  "cancelled",
]);

const INTERACTION_INTERVENTION_KINDS = new Set([
  "manual_login",
  "mfa",
  "external_action",
  "confirmation",
  "other",
]);

const INTERACTION_INTERVENTION_OUTCOMES = new Set([
  "opened",
  "completed",
  "dismissed",
  "expired",
  "cancelled",
]);

/**
 * Operations refused because a machine is offline, by a fixed hashed group of
 * the machine. The failure alert leaves out the machine with the most, so one
 * laptop that was closed can't raise it, however often a script asks. A
 * failure whose machine is unknown, or is a cloud sandbox of ours, is "other"
 * and always counts.
 */
const INTERACTION_OFFLINE_METRIC = {
  name: "opengeni_interaction_offline_operations_total",
  help: "Browser and Computer operations refused because the machine was offline, by operation and by a fixed hashed group of the person's machine ('other' for a cloud sandbox or an unknown machine). Programs attaching to a live view are not counted.",
} as const;
const OFFLINE_REASON = "control_agent_offline";
const OTHER_MACHINE_GROUP = "other";
export const INTERACTION_MACHINE_GROUPS: readonly string[] = Array.from(
  { length: 16 },
  (_, index) => String(index).padStart(2, "0"),
);
const MACHINE_GROUP_LABELS = new Set([...INTERACTION_MACHINE_GROUPS, OTHER_MACHINE_GROUP]);

export function initializeInteractionOfflineMetrics(
  observability: Observability,
  operations: Iterable<{ resource: string; operation: string }>,
): void {
  try {
    for (const { resource, operation } of operations) {
      for (const machine_group of MACHINE_GROUP_LABELS) {
        observability.incrementCounter({
          ...INTERACTION_OFFLINE_METRIC,
          labels: { resource, operation, machine_group },
          amount: 0,
        });
      }
    }
  } catch {
    recordObserverFailure(observability, "interaction_operation");
  }
}

export type InteractionOperationMetricObservation = {
  resource: string;
  operation: string;
  outcome: string;
  mode: string;
  /** Bounded failure reason; `none` for successful or non-failed outcomes. */
  reason?: string | undefined;
  /** Group of the person's machine that was offline (INTERACTION_MACHINE_GROUPS). */
  machineGroup?: string | undefined;
  durationMs: number;
  replayed?: boolean | undefined;
};

/** Safe low-cardinality telemetry for Browser/Computer control operations.
 * Resource ids, URLs, locators, page/app text, and input values are excluded by
 * construction. Unknown future enum values collapse until explicitly reviewed. */
export function interactionOperationMetricObserver(
  observability: Observability | null | undefined,
): (observation: InteractionOperationMetricObservation) => void {
  if (!observability) return () => undefined;
  return (observation) => {
    if (observation.replayed) return;
    const resource = boundedMetricEnum(INTERACTION_RESOURCES, observation.resource);
    const operation = boundedMetricEnum(INTERACTION_OPERATIONS, observation.operation);
    const outcome = boundedMetricEnum(INTERACTION_OUTCOMES, observation.outcome);
    const mode = boundedMetricEnum(INTERACTION_MODES, observation.mode);
    const reason = boundedMetricEnum(INTERACTION_OPERATION_REASONS, observation.reason ?? "none");
    try {
      observability.incrementCounter({
        name: "opengeni_interaction_operations_total",
        help: "Browser and Computer operations by bounded resource, operation, mode, outcome, and failure reason.",
        labels: { resource, operation, mode, outcome, reason },
      });
      if (reason === OFFLINE_REASON && mode !== "automated") {
        const group = observation.machineGroup ?? OTHER_MACHINE_GROUP;
        observability.incrementCounter({
          ...INTERACTION_OFFLINE_METRIC,
          labels: {
            resource,
            operation,
            machine_group: MACHINE_GROUP_LABELS.has(group) ? group : OTHER_MACHINE_GROUP,
          },
        });
      }
      observability.observeHistogram({
        name: "opengeni_interaction_operation_duration_seconds",
        help: "Browser and Computer operation duration in seconds.",
        labels: { resource, operation, mode },
        value: boundedMetricDuration(observation.durationMs),
      });
    } catch {
      recordObserverFailure(observability, "interaction_operation");
    }
  };
}

export type InteractionAuthMetricObservation = {
  state: string;
  durationMs: number;
  replayed?: boolean | undefined;
};

export function interactionAuthMetricObserver(
  observability: Observability | null | undefined,
): (observation: InteractionAuthMetricObservation) => void {
  if (!observability) return () => undefined;
  return (observation) => {
    if (observation.replayed) return;
    const state = boundedMetricEnum(INTERACTION_AUTH_STATES, observation.state);
    try {
      observability.incrementCounter({
        name: "opengeni_interaction_auth_transitions_total",
        help: "Browser authentication transitions by bounded resulting state.",
        labels: { state },
      });
      observability.observeHistogram({
        name: "opengeni_interaction_auth_transition_duration_seconds",
        help: "Browser authentication transition request duration in seconds.",
        labels: { state },
        value: boundedMetricDuration(observation.durationMs),
      });
    } catch {
      recordObserverFailure(observability, "interaction_auth");
    }
  };
}

export type InteractionInterventionMetricObservation = {
  kind: string;
  outcome: string;
  waitMs?: number | undefined;
  replayed?: boolean | undefined;
};

export function interactionInterventionMetricObserver(
  observability: Observability | null | undefined,
): (observation: InteractionInterventionMetricObservation) => void {
  if (!observability) return () => undefined;
  return (observation) => {
    if (observation.replayed) return;
    const kind = boundedMetricEnum(INTERACTION_INTERVENTION_KINDS, observation.kind);
    const outcome = boundedMetricEnum(INTERACTION_INTERVENTION_OUTCOMES, observation.outcome);
    try {
      observability.incrementCounter({
        name: "opengeni_interaction_interventions_total",
        help: "Human browser/computer interventions by bounded kind and outcome.",
        labels: { kind, outcome },
      });
      if (observation.waitMs !== undefined) {
        observability.observeHistogram({
          name: "opengeni_interaction_intervention_wait_seconds",
          help: "Time an interaction intervention remained open before settlement.",
          labels: { kind, outcome },
          value: boundedMetricDuration(observation.waitMs),
        });
      }
    } catch {
      recordObserverFailure(observability, "interaction_intervention");
    }
  };
}
