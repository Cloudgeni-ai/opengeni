import { describe, expect, test } from "bun:test";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import {
  recordSandboxCheckpointArtifactGauges,
  recordSandboxCheckpointArtifactOutcome,
  recordSandboxProviderMissingBeforeCapture,
  recordSandboxCheckpointStalenessGauges,
} from "../src/observability-metrics/sandbox-checkpoints";
import {
  recordSandboxDeadlineRotationsRequested,
  recordSandboxOrphanSweepFailure,
} from "../src/observability-metrics/sandbox-drains";
import {
  recordSandboxInventoryProjectionFailure,
  recordSandboxInventoryProjectionSuccess,
  recordSandboxAutomaticRecoverySelected,
  recordSandboxRecoveryObservationGauges,
  sandboxAutomaticRecoveryOutcome,
  recordSandboxRotationBacklogGauges,
} from "../src/observability-metrics/sandbox-fleet";
import { runtimeMetricsHooksForObservability } from "../src/observability-metrics/runtime-hooks";
import { recordWorkspaceCaptureCompleted } from "../src/activities/workspace-capture";
import { checkpointDeleteFailureOutcome } from "../src/activities/sandbox-lease/checkpoint-gc";
import { ModalCheckpointBindingFencedError } from "@opengeni/runtime/sandbox";

function workerObservability() {
  return createObservability(testSettings(), { component: "worker" });
}

describe("sandbox checkpoint and deadline metrics", () => {
  test("orphan sweep failures name an oversized provider list apart from other errors", async () => {
    const observability = workerObservability();
    recordSandboxOrphanSweepFailure(
      observability,
      "compute",
      {
        kind: "response_too_large",
        message: "compute control service GET /v1/sandboxes answered more than 67108864 bytes",
      },
      1_797_235_200_000,
    );
    recordSandboxOrphanSweepFailure(observability, "modal", new Error("boom"));
    recordSandboxOrphanSweepFailure(observability, "compute", null);
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_sandbox_orphan_sweep_failures_total\{[^}]*provider="compute"[^}]*reason="response_too_large"[^}]*\} 1/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_orphan_sweep_failures_total\{[^}]*provider="modal"[^}]*reason="error"[^}]*\} 1/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_orphan_sweep_failures_total\{[^}]*provider="compute"[^}]*reason="error"[^}]*\} 1/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_orphan_sweep_last_failure_timestamp_seconds\{[^}]*provider="compute"[^}]*reason="response_too_large"[^}]*\} 1797235200\b/,
    );
    expect(metrics).not.toContain("67108864");
  });

  test("physical capture timing uses bounded backend and outcome labels", async () => {
    const observability = workerObservability();
    const hooks = runtimeMetricsHooksForObservability(observability);
    hooks.onWorkspaceCapture?.({ backend: "modal", outcome: "completed", durationSeconds: 60 });
    hooks.onWorkspaceCapture?.({
      backend: "private-provider",
      outcome: "failed",
      durationSeconds: 2,
    });
    hooks.onWorkspaceCapture?.({ backend: "modal", outcome: "completed", durationSeconds: NaN });
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toContain("opengeni_workspace_capture_duration_seconds");
    expect(metrics).toContain('backend="unknown"');
    expect(metrics).toContain('outcome="failed"');
    expect(metrics).not.toContain("private-provider");
    expect(metrics).not.toContain("NaN");
    await observability.flush();
  });
  test("skipped warm checkpoints use bounded backend and reason labels", async () => {
    const observability = workerObservability();
    const hooks = runtimeMetricsHooksForObservability(observability);
    hooks.onWorkspaceCaptureSkipped?.({ backend: "modal", reason: "holder_in_progress" });
    hooks.onWorkspaceCaptureSkipped?.({ backend: "modal", reason: "holder_in_progress" });
    hooks.onWorkspaceCaptureSkipped?.({
      backend: "private-provider",
      reason: "secret-reason" as never,
    });
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_workspace_capture_skipped_total\{[^}]*backend="modal"[^}]*reason="holder_in_progress"[^}]*\} 2/,
    );
    expect(metrics).toMatch(
      /opengeni_workspace_capture_skipped_total\{[^}]*backend="unknown"[^}]*reason="unknown"[^}]*\} 1/,
    );
    expect(metrics).not.toContain("private-provider");
    expect(metrics).not.toContain("secret-reason");
    await observability.flush();
  });
  test("workspace archive bytes are counted by storage backend and fixed purpose", async () => {
    const observability = workerObservability();
    const hooks = runtimeMetricsHooksForObservability(observability);
    hooks.onWorkspaceArchiveTransfer?.({ backend: "azure-blob", purpose: "upload", bytes: 6e9 });
    hooks.onWorkspaceArchiveTransfer?.({ backend: "azure-blob", purpose: "upload", bytes: 1e9 });
    hooks.onWorkspaceArchiveTransfer?.({
      backend: "private-store",
      purpose: "secret" as never,
      bytes: 5,
    });
    hooks.onWorkspaceArchiveTransfer?.({ backend: "gcs", purpose: "restore", bytes: NaN });
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_workspace_archive_object_bytes_total\{[^}]*backend="azure-blob"[^}]*purpose="upload"[^}]*\} 7000000000/,
    );
    expect(metrics).toMatch(
      /opengeni_workspace_archive_object_bytes_total\{[^}]*backend="unknown"[^}]*purpose="unknown"[^}]*\} 5/,
    );
    expect(metrics).not.toContain("private-store");
    expect(metrics).not.toContain('backend="gcs"');
    await observability.flush();
  });
  test("each capture's bytes are one observation per direction", async () => {
    const observability = workerObservability();
    const hooks = runtimeMetricsHooksForObservability(observability);
    hooks.onWorkspaceCaptureTransfer?.({
      backend: "modal",
      operation: "drain",
      sourceReadBytes: 0,
      storageWriteBytes: 0,
      storageReadBytes: 0,
    });
    hooks.onWorkspaceCaptureTransfer?.({
      backend: "private-provider",
      operation: "checkpoint",
      sourceReadBytes: 6e9,
      storageWriteBytes: 6e9,
      storageReadBytes: 6e9,
    });
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_workspace_capture_transfer_bytes_count\{[^}]*backend="modal"[^}]*direction="storage_read"[^}]*operation="drain"[^}]*\} 1/,
    );
    expect(metrics).toMatch(
      /opengeni_workspace_capture_transfer_bytes_sum\{[^}]*backend="unknown"[^}]*direction="source_read"[^}]*operation="checkpoint"[^}]*\} 6000000000/,
    );
    expect(metrics).not.toContain("private-provider");
    await observability.flush();
  });
  test("checkpoint staleness publishes fixed buckets and a bounded max age", async () => {
    const observability = workerObservability();
    recordSandboxCheckpointStalenessGauges(observability, {
      dirty: 3,
      stale4h: 2,
      stale12h: 1,
      maxAgeSeconds: 47_000,
    });
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_sandbox_checkpoint_staleness\{[^}]*kind="dirty"[^}]*\} 3/);
    expect(metrics).toMatch(
      /opengeni_sandbox_checkpoint_staleness\{[^}]*kind="stale_12h"[^}]*\} 1/,
    );
    expect(metrics).toMatch(/opengeni_sandbox_checkpoint_age_max_seconds(\{[^}]*\})? 47000/);
    recordSandboxCheckpointStalenessGauges(observability, {
      dirty: 0,
      stale4h: 0,
      stale12h: 0,
      maxAgeSeconds: Number.NaN,
    });
    expect(await observability.prometheusMetrics()).toMatch(
      /opengeni_sandbox_checkpoint_age_max_seconds(\{[^}]*\})? 0/,
    );
    await observability.flush();
  });
  test("physical and logical capture timings coexist in one worker registry", async () => {
    // The runtime hook (physical warm capture) and the turn-end logical capture
    // share the worker's Observability. Each histogram keeps its own label set,
    // so recording both in either order must not fail the registry.
    for (const physicalFirst of [true, false]) {
      const observability = workerObservability();
      const hooks = runtimeMetricsHooksForObservability(observability);
      const physical = () =>
        hooks.onWorkspaceCapture?.({ backend: "modal", outcome: "completed", durationSeconds: 3 });
      const logical = () => recordWorkspaceCaptureCompleted(observability, 1_500);
      if (physicalFirst) {
        physical();
        logical();
      } else {
        logical();
        physical();
      }
      const metrics = await observability.prometheusMetrics();
      expect(metrics).toMatch(
        /opengeni_workspace_capture_duration_seconds_count\{[^}]*backend="modal"[^}]*\} 1/,
      );
      expect(metrics).toMatch(
        /opengeni_workspace_capture_revision_duration_seconds_count\{[^}]*\} 1/,
      );
      expect(metrics).toContain("opengeni_workspace_capture_total{");
      await observability.flush();
    }
  });
  test("publishes every bounded lifecycle/backlog series, including zeroes", async () => {
    const observability = workerObservability();
    recordSandboxCheckpointArtifactGauges(observability, {
      candidate: 1,
      current: 2,
      previous: 3,
      delete_pending: 4,
      deleting: 5,
      delete_failed: 6,
      delete_fenced: 13,
      delete_reserved: 14,
      deleted: 7,
    });
    recordSandboxRotationBacklogGauges(observability, {
      requested: 8,
      overdue: 0,
      turnBlocked: 9,
      directBlocked: 10,
      processBlocked: 11,
      interactionBlocked: 12,
    });

    const metrics = await observability.prometheusMetrics();
    for (const [state, value] of Object.entries({
      candidate: 1,
      current: 2,
      previous: 3,
      delete_pending: 4,
      deleting: 5,
      delete_failed: 6,
      delete_fenced: 13,
      delete_reserved: 14,
      deleted: 7,
    })) {
      expect(metrics).toMatch(
        new RegExp(
          `opengeni_sandbox_checkpoint_artifacts\\{[^}]*state="${state}"[^}]*\\} ${value}\\b`,
        ),
      );
    }
    for (const [kind, value] of Object.entries({
      requested: 8,
      overdue: 0,
      turn_blocked: 9,
      direct_blocked: 10,
      process_blocked: 11,
      interaction_blocked: 12,
    })) {
      expect(metrics).toMatch(
        new RegExp(`opengeni_sandbox_rotation_backlog\\{[^}]*kind="${kind}"[^}]*\\} ${value}\\b`),
      );
    }
  });

  test("counts only positive, fixed-cardinality operation outcomes", async () => {
    const observability = workerObservability();
    recordSandboxCheckpointArtifactOutcome(observability, "claimed", 3);
    recordSandboxCheckpointArtifactOutcome(observability, "deleted", 0);
    recordSandboxDeadlineRotationsRequested(observability, 2);
    recordSandboxDeadlineRotationsRequested(observability, 0);

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_sandbox_checkpoint_artifact_operations_total\{[^}]*outcome="claimed"[^}]*\} 3\b/,
    );
    expect(metrics).not.toMatch(
      /opengeni_sandbox_checkpoint_artifact_operations_total\{outcome="deleted"/,
    );
    expect(metrics).toMatch(/opengeni_sandbox_deadline_rotations_requested_total\{[^}]*\} 2\b/);
  });

  test("a credential fence refusal counts apart from other deletion failures", async () => {
    expect(checkpointDeleteFailureOutcome(new ModalCheckpointBindingFencedError())).toBe(
      "delete_refused",
    );
    // Only the class counts; the same text from elsewhere is an ordinary failure.
    expect(
      checkpointDeleteFailureOutcome(new Error(new ModalCheckpointBindingFencedError().message)),
    ).toBe("delete_failed");
    expect(checkpointDeleteFailureOutcome(new Error("Modal API unavailable"))).toBe(
      "delete_failed",
    );
    const observability = workerObservability();
    recordSandboxCheckpointArtifactOutcome(observability, "delete_refused");
    expect(await observability.prometheusMetrics()).toMatch(
      /opengeni_sandbox_checkpoint_artifact_operations_total\{[^}]*outcome="delete_refused"[^}]*\} 1\b/,
    );
  });

  test("provider-before-capture loss has only a bounded backend label", async () => {
    const observability = workerObservability();
    recordSandboxProviderMissingBeforeCapture(observability, "modal");
    recordSandboxProviderMissingBeforeCapture(observability, "opaque-instance-id");

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_sandbox_provider_missing_before_capture_total\{[^}]*backend="modal"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_provider_missing_before_capture_total\{[^}]*backend="unknown"[^}]*\} 1\b/,
    );
    expect(metrics).not.toContain("opaque-instance-id");
  });

  test("publishes bounded per-domain projection freshness and failures", async () => {
    const observability = workerObservability();
    recordSandboxInventoryProjectionSuccess(observability, "leases", 1_700_000_000);
    recordSandboxInventoryProjectionSuccess(observability, "checkpoint_artifacts", 1_700_000_001);
    recordSandboxInventoryProjectionFailure(observability, "leases");

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_sandbox_inventory_refresh_timestamp_seconds\{[^}]*domain="leases"[^}]*\} 1700000000\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_inventory_refresh_timestamp_seconds\{[^}]*domain="checkpoint_artifacts"[^}]*\} 1700000001\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_inventory_refresh_failures_total\{[^}]*domain="leases"[^}]*\} 1\b/,
    );
  });

  test("projects committed recovery observations as bounded fixed-kind gauges", async () => {
    const observability = workerObservability();
    recordSandboxRecoveryObservationGauges(observability, {
      providerLosses: 2,
      fallbackSelections: 1,
    });
    recordSandboxInventoryProjectionSuccess(observability, "recovery_observations", 1_700_000_002);
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_sandbox_recovery_observations_recent\{[^}]*kind="provider_missing_before_capture"[^}]*\} 2\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_recovery_observations_recent\{[^}]*kind="checkpoint_fallback_selected"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_recovery_observations_recent\{[^}]*kind="fresh_workspace_selected"[^}]*\} 0\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_inventory_refresh_timestamp_seconds\{[^}]*domain="recovery_observations"[^}]*\} 1700000002\b/,
    );
  });

  test("automatic continuity outcomes stay a closed low-cardinality set", async () => {
    const observability = workerObservability();
    expect(sandboxAutomaticRecoveryOutcome({ lane: "checkpoint", groupSessionCount: 1 })).toBe(
      "selected",
    );
    expect(sandboxAutomaticRecoveryOutcome({ lane: "checkpoint", groupSessionCount: 3 })).toBe(
      "selected_shared",
    );
    expect(sandboxAutomaticRecoveryOutcome({ lane: "fresh_workspace", groupSessionCount: 3 })).toBe(
      "fresh_workspace",
    );
    recordSandboxAutomaticRecoverySelected(observability, "modal", "selected_shared");
    recordSandboxAutomaticRecoverySelected(observability, "modal", "fresh_workspace");
    recordSandboxAutomaticRecoverySelected(observability, "sb-provider-id", "fresh_workspace");
    recordSandboxRecoveryObservationGauges(observability, {
      providerLosses: 1,
      fallbackSelections: 0,
      freshWorkspaceSelections: 2,
    });
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_sandbox_checkpoint_fallback_total\{[^}]*backend="modal"[^}]*outcome="selected_shared"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_checkpoint_fallback_total\{[^}]*backend="modal"[^}]*outcome="fresh_workspace"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_checkpoint_fallback_total\{[^}]*backend="unknown"[^}]*outcome="fresh_workspace"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_recovery_observations_recent\{[^}]*kind="fresh_workspace_selected"[^}]*\} 2\b/,
    );
    expect(metrics).not.toContain("sb-provider-id");
  });
});
