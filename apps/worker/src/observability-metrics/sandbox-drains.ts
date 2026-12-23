import { SandboxBackend } from "@opengeni/contracts";
import type { IdleInteractionInspection } from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import { safeSandboxBackend } from "./values";

export function recordSandboxOrphansTerminated(observability: Observability, count: number): void {
  if (count <= 0) {
    return;
  }
  observability.incrementCounter({
    name: "opengeni_sandbox_orphans_terminated_total",
    help: "Total provider-side orphan sandboxes terminated by defensive sweeps.",
    amount: count,
  });
}

/** A provider orphan sweep that failed. `response_too_large` means the
 * provider's sandbox list passed the compute control answer bound, so orphans
 * are not being cleaned up until the list shrinks or is paged. The last
 * failure's time is also kept as a gauge, so an alert sees a failure however
 * the worker restarts around it. */
export function recordSandboxOrphanSweepFailure(
  observability: Observability,
  provider: "modal" | "compute",
  error: unknown,
  now: number = Date.now(),
): void {
  const kind =
    error && typeof error === "object" && "kind" in error
      ? (error as { kind: unknown }).kind
      : null;
  const labels = {
    provider,
    reason: kind === "response_too_large" ? "response_too_large" : "error",
  };
  observability.incrementCounter({
    name: "opengeni_sandbox_orphan_sweep_failures_total",
    help: "Failed provider-side orphan sandbox sweeps by provider and reason.",
    labels,
  });
  observability.setGauge({
    name: "opengeni_sandbox_orphan_sweep_last_failure_timestamp_seconds",
    help: "Unix timestamp of the latest failed provider-side orphan sandbox sweep, by provider and reason.",
    labels,
    value: now / 1_000,
  });
}

export function recordSandboxDeadlineRotationsRequested(
  observability: Observability,
  count: number,
): void {
  if (count <= 0) return;
  observability.incrementCounter({
    name: "opengeni_sandbox_deadline_rotations_requested_total",
    help: "Total finite-lifetime sandbox rotations requested before provider deadline.",
    amount: count,
  });
}

/** Fixed outcomes of legacy retained-command containment: per-candidate
 * enrollment inspection, then the enrolled drain's exact cold commit. */
export const SANDBOX_COMMAND_CONTAINMENT_OUTCOMES = [
  "idle_enrolled",
  "deadline_enrolled",
  "forced_deadline_enrolled",
  "quiescence_enrolled",
  "resumed_enrolled",
  "not_eligible",
  "inspection_failed",
  "contained",
  "provider_missing",
] as const;

export type SandboxCommandContainmentOutcome =
  (typeof SANDBOX_COMMAND_CONTAINMENT_OUTCOMES)[number];

/** Idle browser/desktop release inspections by fixed outcome: `checkpointing`
 * (idle browser saves prepared), `released` (holders released without a save). */
export function recordSandboxIdleInteractionRelease(
  observability: Observability,
  outcome: IdleInteractionInspection,
): void {
  observability.incrementCounter({
    name: "opengeni_sandbox_idle_interaction_release_total",
    help: "Idle browser and desktop release inspections on warm boxes, by fixed outcome.",
    labels: { outcome },
  });
}

export function recordSandboxCommandContainment(
  observability: Observability,
  outcome: SandboxCommandContainmentOutcome,
): void {
  observability.incrementCounter({
    name: "opengeni_sandbox_command_containment_total",
    help: "Legacy retained-command containment inspections and enrolled drain commits by fixed outcome.",
    labels: { outcome },
  });
}

/** Fixed reasons the reaper drains a warm box held only by viewers
 * (docs/run-lifecycle.md, "Boxes held only by viewers"). */
export const SANDBOX_VIEWER_ONLY_DRAIN_REASONS = [
  "viewer_idle",
  "viewer_workspace_limit",
  "viewer_organization_limit",
] as const;

export type SandboxViewerOnlyDrainReason = (typeof SANDBOX_VIEWER_ONLY_DRAIN_REASONS)[number];

/** One drained viewer-only box, by fixed reason. */
export function recordSandboxViewerOnlyDrain(
  observability: Observability,
  reason: SandboxViewerOnlyDrainReason,
): void {
  observability.incrementCounter({
    name: "opengeni_sandbox_viewer_only_drains_total",
    help: "Warm boxes held only by viewers that the reaper released and drained, by fixed reason.",
    labels: { reason },
  });
}

/** Fixed reasons the reaper drains a warm box no turn holds under the plan's
 * compute bounds (docs/deployment.md, "Free compute bounds"). */
export const SANDBOX_COMPUTE_BOUNDS_DRAIN_REASONS = [
  "compute_closed",
  "compute_daily_budget",
  "compute_card_required",
  "compute_idle",
  "compute_turnless",
] as const;

export type SandboxComputeBoundsDrainReason = (typeof SANDBOX_COMPUTE_BOUNDS_DRAIN_REASONS)[number];

/** One box drained (`drained`) or asked to stop its commands
 * (`stop_requested`) under the plan's compute bounds, by fixed reason. */
export function recordSandboxComputeBoundsDrain(
  observability: Observability,
  reason: SandboxComputeBoundsDrainReason,
  mode: "drained" | "stop_requested",
): void {
  observability.incrementCounter({
    name: "opengeni_sandbox_compute_bounds_drains_total",
    help: "Warm boxes no turn holds that the reaper drained or stopped under the plan's compute bounds, by fixed reason and mode.",
    labels: { reason, mode },
  });
}

export const EXPIRED_DRAINING_BACKENDS = [...SandboxBackend.options, "unknown"] as const;

/** One reaper check of a Modal create whose reply was lost: still unresolved,
 * recovered from an exact provider receipt, or settled once the provider's
 * maximum sandbox lifetime passed. */
export function recordModalProviderCreateRecovery(
  observability: Observability,
  outcome: "unresolved" | "recovered" | "settled_expired",
): void {
  bestEffortDrainMetric(() =>
    observability.incrementCounter({
      name: "opengeni_sandbox_modal_create_recovery_checks_total",
      help: "Reaper checks of Modal creates whose outcome is unknown, by outcome.",
      labels: { outcome },
    }),
  );
}

const EXPIRED_DRAINING_BACKEND_SET = new Set<string>(EXPIRED_DRAINING_BACKENDS);

export const EXPIRED_DRAINING_AGE_BUCKETS = ["lt_5m", "5m_1h", "1h_1d", "gte_1d"] as const;

export function recordExpiredDrainingSandboxLeaseGauges(
  observability: Observability,
  counts: Array<{ backend: string; ageBucket: string; count: number }>,
): void {
  const normalized = new Map<string, number>();
  for (const backend of EXPIRED_DRAINING_BACKENDS) {
    for (const ageBucket of EXPIRED_DRAINING_AGE_BUCKETS) {
      normalized.set(`${backend}:${ageBucket}`, 0);
    }
  }
  for (const count of counts) {
    const backend = EXPIRED_DRAINING_BACKEND_SET.has(count.backend) ? count.backend : "unknown";
    if (!EXPIRED_DRAINING_AGE_BUCKETS.includes(count.ageBucket as never)) continue;
    const key = `${backend}:${count.ageBucket}`;
    normalized.set(key, (normalized.get(key) ?? 0) + Math.max(0, count.count));
  }
  for (const [key, value] of normalized) {
    const [backend, ageBucket] = key.split(":") as [string, string];
    observability.setGauge({
      name: "opengeni_sandbox_leases_expired_draining",
      help: "Current expired draining sandbox leases by backend and fixed age bucket.",
      labels: { backend, age_bucket: ageBucket },
      value,
    });
  }
}

/** Consecutive settled drain snapshot failures one lease epoch has reached. */
export const SANDBOX_DRAIN_CAPTURE_CONSECUTIVE_FAILURE_BUCKETS = [1, 2, 3, 5, 8, 13, 21];

/** Closed reasons a drain pass left its box running. A drain is retried every
 * reaper period, so a box that keeps skipping must say why on each pass
 * instead of looking idle until its provider deadline. */
export const SANDBOX_DRAIN_SKIP_REASONS = [
  // The lease is gone, warm again, held again or on a newer epoch.
  "lease_gone",
  "lease_changed",
  // The capture claim's own refusals (claimWorkspaceArchiveCapture).
  "lease_fenced",
  "attempt_fenced",
  "reaper_held",
  "holder_in_progress",
  "throttled",
  "clean",
  // An open request or supervised command still owns writes on a live box.
  "mutation_in_progress",
  // The capture preflight, termination or cold commit was fenced.
  "capture_preflight_fenced",
  "not_terminated",
  "cold_commit_fenced",
] as const;

export type SandboxDrainSkipReason = (typeof SANDBOX_DRAIN_SKIP_REASONS)[number];

/** One drain pass that left its box running, by fixed reason. */
export function recordSandboxDrainSkipped(
  observability: Observability,
  input: { backend: string; reason: SandboxDrainSkipReason },
): void {
  const reason = (SANDBOX_DRAIN_SKIP_REASONS as readonly string[]).includes(input.reason)
    ? input.reason
    : "unknown";
  bestEffortDrainMetric(() =>
    observability.incrementCounter({
      name: "opengeni_sandbox_drain_skipped_total",
      help: "Drain passes that left an idle sandbox running, by backend and fixed reason. A box whose drain keeps skipping for the same reason is waiting on that blocker.",
      labels: { backend: safeSandboxBackend(input.backend), reason },
    }),
  );
}

/** Drain metrics are diagnostics: a sink that lacks a method or throws must
 * never change a drain's outcome. */
export function bestEffortDrainMetric(record: () => void): void {
  try {
    record();
  } catch {
    // Ignored: the drain's own result never depends on a metric.
  }
}

/** One settled drain snapshot failure, observed with the lease epoch's new
 * consecutive failure count so alerts can tell one flaky attempt from a box
 * that keeps failing without a per-lease label. */
export function recordSandboxDrainCaptureFailure(
  observability: Observability,
  input: { backend: string; consecutiveFailures: number },
): void {
  const backend = safeSandboxBackend(input.backend);
  bestEffortDrainMetric(() =>
    observability.incrementCounter({
      name: "opengeni_sandbox_drain_capture_failures_total",
      help: "Settled workspace snapshot failures while draining an idle sandbox.",
      labels: { backend },
    }),
  );
  bestEffortDrainMetric(() =>
    observability.observeHistogram({
      name: "opengeni_sandbox_drain_capture_consecutive_failures",
      help: "Consecutive settled drain snapshot failures of one sandbox lease epoch, observed at each failure.",
      buckets: SANDBOX_DRAIN_CAPTURE_CONSECUTIVE_FAILURE_BUCKETS,
      labels: { backend },
      value: Math.max(1, Math.floor(input.consecutiveFailures)),
    }),
  );
}

/** What a drain did once full snapshots of a lease epoch kept failing:
 * `reduced_saved` published a save without rebuildable folders,
 * `reduced_failed` tried one and it failed, `reduced_unavailable` could not
 * try one (nothing to leave out, or what remains is too large), and
 * `abandoned` stopped the box without a new save. */
export function recordSandboxDrainCaptureFallback(
  observability: Observability,
  input: {
    backend: string;
    outcome: "reduced_saved" | "reduced_failed" | "reduced_unavailable" | "abandoned";
  },
): void {
  bestEffortDrainMetric(() =>
    observability.incrementCounter({
      name: "opengeni_sandbox_drain_capture_fallback_total",
      help: "Drain snapshot fallbacks after repeated failures: reduced saves and boxes stopped without a new save.",
      labels: { backend: safeSandboxBackend(input.backend), outcome: input.outcome },
    }),
  );
}
