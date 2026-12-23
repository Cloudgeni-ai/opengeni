import { SandboxBackend } from "@opengeni/contracts";
import type { Observability } from "@opengeni/observability";

export type SandboxLeaseLiveness = "cold" | "warming" | "warm" | "draining";

export const UNPAID_SANDBOX_FLEET_STATES: readonly UnpaidSandboxFleetState[] = [
  "normal",
  "pressure",
  "daily_budget_exhausted",
];

export const UNPAID_SANDBOX_FLEET_CHECKS_METRIC = {
  name: "opengeni_sandbox_unpaid_fleet_checks_total",
  help: "Sandbox reaper passes by the unpaid fleet's state (normal, fleet pressure engaged, or today's unpaid box time exhausted).",
} as const;

export function recordSandboxLeaseGauges(
  observability: Observability,
  counts: Partial<Record<SandboxLeaseLiveness, number>>,
): void {
  for (const liveness of ["cold", "warming", "warm", "draining"] as const) {
    observability.setGauge({
      name: "opengeni_sandbox_leases",
      help: "Current sandbox leases by liveness state.",
      labels: { liveness },
      value: counts[liveness] ?? 0,
    });
  }
}

export const SANDBOX_INVENTORY_PROJECTION_DOMAINS = [
  "leases",
  "checkpoint_artifacts",
  "recovery_observations",
  "rotation_backlog",
  "retained_processes",
  "expired_drains",
  "modal_provider",
  "interaction_idle",
  "checkpoint_staleness",
] as const;

export type SandboxInventoryProjectionDomain =
  (typeof SANDBOX_INVENTORY_PROJECTION_DOMAINS)[number];

export function recordSandboxInventoryProjectionSuccess(
  observability: Observability,
  domain: SandboxInventoryProjectionDomain,
  timestampSeconds = Date.now() / 1_000,
): void {
  observability.setGauge({
    name: "opengeni_sandbox_inventory_refresh_timestamp_seconds",
    help: "Unix timestamp of the last complete successful sandbox inventory projection by domain.",
    labels: { domain },
    value: timestampSeconds,
  });
}

export function recordSandboxInventoryProjectionFailure(
  observability: Observability,
  domain: SandboxInventoryProjectionDomain,
): void {
  observability.incrementCounter({
    name: "opengeni_sandbox_inventory_refresh_failures_total",
    help: "Failed sandbox inventory projection refreshes by domain.",
    labels: { domain },
  });
}

/**
 * Provider-side Modal inventory reconciled against live leases by the orphan
 * sweep: `running` = every running box in the app, `unleased` = running boxes
 * no live lease protects (orphans, counted before termination), and
 * `lease_missing_instance` = warm leases whose exact provider instance is no
 * longer running (zombies).
 */
export function recordModalSandboxInventoryGauges(
  observability: Observability,
  inventory: { running: number; unleased: number; liveLeaseInstancesMissing: number },
): void {
  const states = {
    running: inventory.running,
    unleased: inventory.unleased,
    lease_missing_instance: inventory.liveLeaseInstancesMissing,
  };
  for (const [state, value] of Object.entries(states)) {
    observability.setGauge({
      name: "opengeni_modal_sandbox_inventory",
      help: "Running Modal sandboxes reconciled against live sandbox leases by the orphan sweep.",
      labels: { state },
      value: Math.max(0, value),
    });
  }
}

/** Warm leases held only by Browser/Computer interaction holders, by time since
 * the newest interaction activity. Such boxes never drain on their own until the
 * interaction session ends or the provider deadline. */
export function recordInteractionOnlyLeaseGauges(
  observability: Observability,
  counts: Record<string, number>,
): void {
  for (const [idleBucket, value] of Object.entries(counts)) {
    observability.setGauge({
      name: "opengeni_sandbox_leases_interaction_only",
      help: "Warm sandbox leases held only by Browser/Computer sessions, by time since last interaction activity.",
      labels: { idle_bucket: idleBucket },
      value: Math.max(0, value),
    });
  }
}

/** The unpaid sandbox fleet as one reaper pass saw it (docs/deployment.md,
 * "Unpaid fleet limits"). `state` counts passes, so an alert on its increase
 * stops on its own when the reaper moves to another replica. */
export type UnpaidSandboxFleetState = "normal" | "pressure" | "daily_budget_exhausted";

export function recordUnpaidSandboxFleet(
  observability: Observability,
  input: {
    state: UnpaidSandboxFleetState;
    warmBoxes: number | null;
    unpaidRunningBoxes: number | null;
    unpaidBoxSecondsToday: number | null;
  },
): void {
  observability.incrementCounter({
    ...UNPAID_SANDBOX_FLEET_CHECKS_METRIC,
    labels: { state: input.state },
  });
  const gauges: Array<[string, string, number | null]> = [
    [
      "opengeni_sandbox_fleet_warm_boxes",
      "Boxes of every plan on a managed provider (not self-hosted) starting or warm, as fleet pressure reads them.",
      input.warmBoxes,
    ],
    [
      "opengeni_sandbox_unpaid_fleet_running_boxes",
      "Boxes of unpaid organizations starting or warm.",
      input.unpaidRunningBoxes,
    ],
    [
      "opengeni_sandbox_unpaid_fleet_box_seconds_today",
      "Metered box seconds of unpaid organizations since 00:00 UTC.",
      input.unpaidBoxSecondsToday,
    ],
  ];
  for (const [name, help, value] of gauges) {
    if (value !== null) observability.setGauge({ name, help, value });
  }
}

/** Host workspace directory outcome after a Docker drain's exact-container
 * teardown (`retained` means the directory stays on disk). */
export function recordSandboxDockerWorkspaceRelease(
  observability: Observability,
  status: "released" | "already_released" | "retained",
): void {
  observability.incrementCounter({
    name: "opengeni_sandbox_docker_workspace_release_total",
    help: "Docker drain host workspace directories released or retained after exact-container teardown.",
    labels: { status },
  });
}

export function recordSandboxRecoveryObservationGauges(
  observability: Observability,
  observations: {
    providerLosses: number;
    fallbackSelections: number;
    freshWorkspaceSelections?: number;
  },
): void {
  for (const [kind, value] of [
    ["provider_missing_before_capture", observations.providerLosses],
    ["checkpoint_fallback_selected", observations.fallbackSelections],
    ["fresh_workspace_selected", observations.freshWorkspaceSelections ?? 0],
  ] as const) {
    observability.setGauge({
      name: "opengeni_sandbox_recovery_observations_recent",
      help: "Committed sandbox recovery observations in the last 30 minutes by fixed kind.",
      labels: { kind },
      value,
    });
  }
}

/** Fixed outcomes for a committed automatic continuity decision after
 * definitive managed-provider loss: a singleton checkpoint (`selected`), a
 * shared-group checkpoint (`selected_shared`), or a new empty workspace
 * (`fresh_workspace`). Call only after the durable authorization committed. */
export const SANDBOX_AUTOMATIC_RECOVERY_OUTCOMES = [
  "selected",
  "selected_shared",
  "fresh_workspace",
] as const;

export type SandboxAutomaticRecoveryOutcome = (typeof SANDBOX_AUTOMATIC_RECOVERY_OUTCOMES)[number];

export function sandboxAutomaticRecoveryOutcome(input: {
  lane: "checkpoint" | "fresh_workspace";
  groupSessionCount: number;
}): SandboxAutomaticRecoveryOutcome {
  if (input.lane === "fresh_workspace") return "fresh_workspace";
  return input.groupSessionCount > 1 ? "selected_shared" : "selected";
}

export function recordSandboxAutomaticRecoverySelected(
  observability: Observability,
  backend: string,
  outcome: SandboxAutomaticRecoveryOutcome,
): void {
  const safeBackend = SandboxBackend.safeParse(backend).success ? backend : "unknown";
  observability.incrementCounter({
    name: "opengeni_sandbox_checkpoint_fallback_total",
    help: "System-selected continuity after managed provider loss: verified checkpoint or empty workspace.",
    labels: { backend: safeBackend, outcome },
  });
}

export function recordSandboxRotationBacklogGauges(
  observability: Observability,
  backlog: {
    requested: number;
    overdue: number;
    turnBlocked: number;
    directBlocked: number;
    processBlocked: number;
    interactionBlocked: number;
  },
): void {
  const values = {
    requested: backlog.requested,
    overdue: backlog.overdue,
    turn_blocked: backlog.turnBlocked,
    direct_blocked: backlog.directBlocked,
    process_blocked: backlog.processBlocked,
    interaction_blocked: backlog.interactionBlocked,
  } as const;
  for (const [kind, value] of Object.entries(values)) {
    observability.setGauge({
      name: "opengeni_sandbox_rotation_backlog",
      help: "Current finite-lifetime sandbox rotation backlog by fixed condition.",
      labels: { kind },
      value,
    });
  }
}
