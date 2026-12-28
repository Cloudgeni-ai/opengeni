import { SandboxBackend } from "@opengeni/contracts";
import type { Observability } from "@opengeni/observability";
import { bestEffortDrainMetric } from "./sandbox-drains";
import { nonnegativeFinite, safeSandboxBackend } from "./values";

export type SandboxCheckpointArtifactMetricState =
  | "candidate"
  | "current"
  | "previous"
  | "delete_pending"
  | "deleting"
  | "delete_failed"
  | "delete_fenced"
  | "delete_reserved"
  | "deleted";

export function recordSandboxCheckpointArtifactGauges(
  observability: Observability,
  counts: Record<SandboxCheckpointArtifactMetricState, number>,
): void {
  for (const state of [
    "candidate",
    "current",
    "previous",
    "delete_pending",
    "deleting",
    "delete_failed",
    "delete_fenced",
    "delete_reserved",
    "deleted",
  ] as const) {
    observability.setGauge({
      name: "opengeni_sandbox_checkpoint_artifacts",
      help: "Current durable provider checkpoint artifacts by lifecycle state.",
      labels: { state },
      value: counts[state],
    });
  }
}

export type SandboxCheckpointArtifactOutcome =
  | "legacy_adopted"
  | "claimed"
  | "deleted"
  | "delete_failed"
  | "delete_refused"
  | "tombstone_pruned";

export function recordSandboxCheckpointArtifactOutcome(
  observability: Observability,
  outcome: SandboxCheckpointArtifactOutcome,
  count = 1,
): void {
  if (count <= 0) return;
  observability.incrementCounter({
    name: "opengeni_sandbox_checkpoint_artifact_operations_total",
    help: "Durable provider checkpoint artifact operations by fixed outcome.",
    labels: { outcome },
    amount: count,
  });
}

export type SandboxArchiveRetirementOutcome =
  | "quarantined"
  | "deleted"
  | "delete_failed"
  | "released_referenced"
  | "referenced_while_deleting"
  | "unsupported"
  | "unavailable";

/**
 * Workspace archive retirement by fixed outcome. `released_referenced` and
 * `referenced_while_deleting` count quarantined keys that became referenced
 * again; they are expected to stay at zero.
 */
export function recordSandboxArchiveRetirementOutcome(
  observability: Observability,
  outcome: SandboxArchiveRetirementOutcome,
  count = 1,
): void {
  if (count <= 0) return;
  observability.incrementCounter({
    name: "opengeni_sandbox_archive_retirement_operations_total",
    help: "Workspace archive retirement operations by fixed outcome; released_referenced and referenced_while_deleting are safety signals expected to stay at zero.",
    labels: { outcome },
    amount: count,
  });
}

/** The retirement ledger's totals by state, and what enforce would delete now. */
export function recordSandboxArchiveRetirementGauges(
  observability: Observability,
  summary: {
    states: Partial<Record<string, { objects: number; bytes: number }>>;
    deletableNow: { objects: number; bytes: number };
  },
): void {
  for (const state of ["quarantined", "deleting", "deleted", "delete_failed"] as const) {
    const totals = summary.states[state];
    observability.setGauge({
      name: "opengeni_sandbox_archive_retirement_objects",
      help: "Workspace archive objects in the retirement ledger by state.",
      labels: { state },
      value: nonnegativeFinite(totals?.objects ?? 0),
    });
    observability.setGauge({
      name: "opengeni_sandbox_archive_retirement_bytes",
      help: "Bytes of workspace archive objects in the retirement ledger by state.",
      labels: { state },
      value: nonnegativeFinite(totals?.bytes ?? 0),
    });
  }
  observability.setGauge({
    name: "opengeni_sandbox_archive_retirement_deletable_objects",
    help: "Quarantined workspace archive objects whose quarantine has ended: what enforce mode would delete now.",
    value: nonnegativeFinite(summary.deletableNow.objects),
  });
  observability.setGauge({
    name: "opengeni_sandbox_archive_retirement_deletable_bytes",
    help: "Bytes of quarantined workspace archive objects whose quarantine has ended.",
    value: nonnegativeFinite(summary.deletableNow.bytes),
  });
}

/**
 * What the last complete listing of `sandbox-archives/v1/` found, by state
 * (the states add up to every listed object) and, for unreferenced objects,
 * by why nothing names their sandbox group. Published once per completed
 * listing cycle while retirement is in preview or enforce; the timestamp says
 * when, so an alert can tell stale values from a quiet prefix.
 */
export function recordSandboxArchiveStorageGauges(
  observability: Observability,
  storage: {
    states: Record<string, { objects: number; bytes: number }>;
    unreferencedByCause: Record<string, { objects: number; bytes: number }>;
  },
  listedAtMs: number,
): void {
  for (const [state, totals] of Object.entries(storage.states)) {
    observability.setGauge({
      name: "opengeni_sandbox_archive_storage_objects",
      help: "Workspace archive objects under sandbox-archives/v1/ at the last complete listing, by state (referenced, busy, too_young, unreferenced, ignored).",
      labels: { state },
      value: nonnegativeFinite(totals.objects),
    });
    observability.setGauge({
      name: "opengeni_sandbox_archive_storage_bytes",
      help: "Bytes of workspace archive objects under sandbox-archives/v1/ at the last complete listing, by state.",
      labels: { state },
      value: nonnegativeFinite(totals.bytes),
    });
  }
  for (const [cause, totals] of Object.entries(storage.unreferencedByCause)) {
    observability.setGauge({
      name: "opengeni_sandbox_archive_storage_unreferenced_objects",
      help: "Unreferenced workspace archive objects at the last complete listing, by why nothing names their sandbox group (superseded, deleted_chat, archived_chat, live_chat, no_chat).",
      labels: { cause },
      value: nonnegativeFinite(totals.objects),
    });
    observability.setGauge({
      name: "opengeni_sandbox_archive_storage_unreferenced_bytes",
      help: "Bytes of unreferenced workspace archive objects at the last complete listing, by cause.",
      labels: { cause },
      value: nonnegativeFinite(totals.bytes),
    });
  }
  observability.setGauge({
    name: "opengeni_sandbox_archive_storage_listed_timestamp_seconds",
    help: "When the last complete listing of sandbox-archives/v1/ finished, in Unix seconds.",
    value: nonnegativeFinite(Math.floor(listedAtMs / 1000)),
  });
}

/** Only call after the exact draining->cold commit reports wentCold. The
 * backend is validated against the closed contract so provider IDs and other
 * per-sandbox values can never become metric labels. */
export function recordSandboxProviderMissingBeforeCapture(
  observability: Observability,
  backend: string,
): void {
  const safeBackend = SandboxBackend.safeParse(backend).success ? backend : "unknown";
  observability.incrementCounter({
    name: "opengeni_sandbox_provider_missing_before_capture_total",
    help: "Exact sandbox cold commits after definitive provider disappearance before workspace capture.",
    labels: { backend: safeBackend },
  });
}

/** Only call after the exact draining->cold commit reports wentCold: the box
 * was already gone when a drain resumed its saved (or discarded) teardown. */
export function recordSandboxProviderGoneAfterSave(
  observability: Observability,
  backend: string,
): void {
  const safeBackend = SandboxBackend.safeParse(backend).success ? backend : "unknown";
  observability.incrementCounter({
    name: "opengeni_sandbox_provider_gone_after_save_total",
    help: "Exact sandbox cold commits whose provider box was already gone after its workspace save, before the drain stopped it.",
    labels: { backend: safeBackend },
  });
}

/** How long live boxes have held changes no checkpoint covers yet. */
export function recordSandboxCheckpointStalenessGauges(
  observability: Observability,
  staleness: { dirty: number; stale4h: number; stale12h: number; maxAgeSeconds: number },
): void {
  const values = {
    dirty: staleness.dirty,
    stale_4h: staleness.stale4h,
    stale_12h: staleness.stale12h,
  } as const;
  for (const [kind, value] of Object.entries(values)) {
    observability.setGauge({
      name: "opengeni_sandbox_checkpoint_staleness",
      help: "Live Modal sandboxes holding a write their last checkpoint did not capture, by age of the first such write.",
      labels: { kind },
      value,
    });
  }
  observability.setGauge({
    name: "opengeni_sandbox_checkpoint_age_max_seconds",
    help: "Age in seconds of the oldest write a live Modal sandbox's last checkpoint did not capture.",
    value: Number.isFinite(staleness.maxAgeSeconds) ? Math.max(0, staleness.maxAgeSeconds) : 0,
  });
}

const SANDBOX_WORKSPACE_SNAPSHOT_BYTE_BUCKETS = [
  1e6, 1e7, 1e8, 5e8, 1e9, 2e9, 5e9, 1e10, 2e10, 5e10,
];

const SANDBOX_WORKSPACE_SNAPSHOT_FILE_BUCKETS = [1e3, 1e4, 5e4, 1e5, 2.5e5, 5e5, 1e6, 2.5e6, 5e6];

/** Size of /workspace when a drain snapshot settled: from the archive itself
 * when it carries a tree fingerprint, otherwise from a bounded probe taken
 * only after a failed snapshot. */
export function recordSandboxWorkspaceSnapshotSize(
  observability: Observability,
  input: {
    backend: string;
    outcome: "captured" | "failed";
    fileCount: number;
    totalFileBytes: number;
  },
): void {
  if (!Number.isFinite(input.fileCount) || !Number.isFinite(input.totalFileBytes)) return;
  const labels = { backend: safeSandboxBackend(input.backend), outcome: input.outcome };
  bestEffortDrainMetric(() =>
    observability.observeHistogram({
      name: "opengeni_sandbox_workspace_snapshot_bytes",
      help: "Total regular-file bytes under /workspace when a drain snapshot settled.",
      buckets: SANDBOX_WORKSPACE_SNAPSHOT_BYTE_BUCKETS,
      labels,
      value: Math.max(0, input.totalFileBytes),
    }),
  );
  bestEffortDrainMetric(() =>
    observability.observeHistogram({
      name: "opengeni_sandbox_workspace_snapshot_files",
      help: "Regular files under /workspace when a drain snapshot settled.",
      buckets: SANDBOX_WORKSPACE_SNAPSHOT_FILE_BUCKETS,
      labels,
      value: Math.max(0, input.fileCount),
    }),
  );
}
