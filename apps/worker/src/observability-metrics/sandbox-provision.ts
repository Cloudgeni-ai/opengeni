import {
  sandboxLeaseTelemetryKey,
  turnExecutionTelemetryKey,
  type Observability,
} from "@opengeni/observability";
import { TURN_STARTUP_DURATION_BUCKETS } from "./turn-startup";

export type TurnSandboxEstablishPolicy = "eager" | "on-demand";

export type TurnSandboxEstablishReason =
  | "eligible"
  | "lazy_disabled"
  | "machine_primary"
  | "backend_none"
  | "initial_run_credentials"
  | "initial_run_credentials_deferred"
  | "generated_video_files"
  | "signed_file_resources";

export type SandboxLogicalProvisionCategory =
  | "create"
  | "resume"
  | "exec_readiness"
  | "sibling_warming"
  | "lease_superseded"
  | "drain_capture_wait"
  | "archive_recovery"
  | "provider_transport"
  | "configuration"
  | "card_required"
  | "unknown";

export type SandboxLogicalProvisionStage =
  | "create"
  | "resume"
  | "exec_readiness"
  | "sibling_warming"
  | "lease_admission"
  | "lifecycle_wait"
  | "archive_recovery"
  | "configuration"
  | "provider_transport"
  | "unknown";

export type SandboxLogicalProvisionOutcome = "completed" | "expected_transition" | "failed";

export type SandboxProvisionAttemptOutcome = "completed" | "retrying" | "failed";

/**
 * Explain why a turn did or did not keep provider sandbox work off the
 * pre-model critical path. The reason is a closed enum: never attach session,
 * sandbox, credential, or file identifiers here.
 */
export function recordTurnSandboxEstablishPolicy(
  observability: Observability,
  input: {
    policy: TurnSandboxEstablishPolicy;
    reason: TurnSandboxEstablishReason;
    backend: string;
  },
): void {
  observability.incrementCounter({
    name: "opengeni_turn_sandbox_establish_policy_total",
    help: "Turn sandbox establish policy decisions by bounded reason.",
    labels: {
      policy: input.policy,
      reason: input.reason,
      backend: input.backend,
    },
  });
}

/** Physical establish/resume attempts inside one logical provision. Safe
 * lifecycle retries are counted here, never as another user-visible failure. */
export function recordSandboxProvisionAttempt(
  observability: Observability,
  input: {
    backend: string;
    stage: SandboxLogicalProvisionStage;
    category: SandboxLogicalProvisionCategory;
    outcome: SandboxProvisionAttemptOutcome;
    durationSeconds: number;
  },
): void {
  const labels = {
    backend: input.backend,
    stage: input.stage,
    category: input.category,
    outcome: input.outcome,
  };
  try {
    observability.incrementCounter({
      name: "opengeni_sandbox_provision_attempts_total",
      help: "Internal physical attempts within logical sandbox provisions.",
      labels,
    });
    observability.observeHistogram({
      name: "opengeni_sandbox_provision_attempt_duration_seconds",
      help: "Internal sandbox provision attempt duration by bounded structural outcome.",
      buckets: TURN_STARTUP_DURATION_BUCKETS,
      labels,
      value: Math.max(0, input.durationSeconds),
    });
  } catch {
    try {
      observability.incrementCounter({
        name: "opengeni_observability_observer_errors_total",
        help: "Observability observer failures isolated from product execution.",
        labels: { observer: "sandbox_provision" },
      });
    } catch {
      // The registry itself is unhealthy; provisioning remains authoritative.
    }
  }
}

/** One terminal observation for one correlation-qualified logical provision. */
export function recordSandboxLogicalProvision(
  observability: Observability,
  input: {
    backend: string;
    stage: SandboxLogicalProvisionStage;
    category: SandboxLogicalProvisionCategory | "none";
    outcome: SandboxLogicalProvisionOutcome;
    expected: boolean;
    internalAttempts: number;
    durationSeconds: number;
  },
): void {
  const labels = {
    backend: input.backend,
    stage: input.stage,
    category: input.category,
    outcome: input.outcome,
    expected: input.expected ? "true" : "false",
  };
  try {
    observability.incrementCounter({
      name: "opengeni_sandbox_provisions_total",
      help: "Logical sandbox provisions by terminal outcome and bounded failure taxonomy.",
      labels,
    });
    observability.observeHistogram({
      name: "opengeni_sandbox_provision_duration_seconds",
      help: "Logical sandbox provision duration including internal safe retries.",
      buckets: TURN_STARTUP_DURATION_BUCKETS,
      labels,
      value: Math.max(0, input.durationSeconds),
    });
    observability.observeHistogram({
      name: "opengeni_sandbox_provision_internal_attempts",
      help: "Internal physical attempts per terminal logical sandbox provision.",
      buckets: [1, 2, 3, 4, 5, 8],
      labels,
      value: Math.max(1, input.internalAttempts),
    });
  } catch {
    try {
      observability.incrementCounter({
        name: "opengeni_observability_observer_errors_total",
        help: "Observability observer failures isolated from product execution.",
        labels: { observer: "sandbox_provision" },
      });
    } catch {
      // The registry itself is unhealthy; provisioning remains authoritative.
    }
  }
}

/** Why a turn's background sandbox start gave it no box. The code is always one
 * of the taxonomy's closed codes, never provider text. */
export type SandboxEarlyStartMiss =
  | { reason: "cancelled" }
  | {
      reason: SandboxLogicalProvisionCategory;
      stage: SandboxLogicalProvisionStage;
      code: string;
      expected: boolean;
    };

/**
 * A turn starts its box in the background and goes on without waiting, so a
 * failed start is otherwise silent: the turn can finish without needing the
 * box. Count every miss once. A failure also warns; an expected lifecycle
 * transition (a parked turn repeats it every minute) logs the same line as
 * info, and a start the turn itself cancelled is only counted.
 */
export function recordSandboxEarlyStartMiss(
  observability: Observability,
  start: {
    backend: string;
    workspaceId: string;
    sessionId: string;
    attemptId: string;
    sandboxGroupId: string;
    durationMs: number;
  },
  miss: SandboxEarlyStartMiss,
): void {
  try {
    observability.incrementCounter({
      name: "opengeni_sandbox_early_start_misses_total",
      help: "Background sandbox starts that gave their turn no box, by bounded reason.",
      labels: {
        backend: start.backend,
        stage: miss.reason === "cancelled" ? "unknown" : miss.stage,
        reason: miss.reason,
      },
    });
    if (miss.reason === "cancelled") return;
    observability[miss.expected ? "info" : "warn"]("early sandbox start did not complete", {
      backend: start.backend,
      reason: miss.reason,
      sandboxStartStage: miss.stage,
      failureCode: miss.code,
      durationMs: Math.max(0, Math.round(start.durationMs)),
      sandboxLeaseKey: sandboxLeaseTelemetryKey(start.workspaceId, start.sandboxGroupId),
      correlationId: turnExecutionTelemetryKey(start.workspaceId, start.sessionId, start.attemptId),
    });
  } catch {
    try {
      observability.incrementCounter({
        name: "opengeni_observability_observer_errors_total",
        help: "Observability observer failures isolated from product execution.",
        labels: { observer: "sandbox_provision" },
      });
    } catch {
      // The registry itself is unhealthy; provisioning remains authoritative.
    }
  }
}

export function recordSandboxSharedPreparation(
  observability: Observability,
  measurement: {
    path: "owner" | "joined" | "reused";
    outcome: "completed" | "failed";
    durationSeconds: number;
  },
): void {
  observability.observeHistogram({
    name: "opengeni_sandbox_shared_preparation_duration_seconds",
    help: "Duration of exact-lease immutable sandbox preparation by durable coordination path and outcome.",
    labels: { path: measurement.path, outcome: measurement.outcome },
    value: Math.max(0, measurement.durationSeconds),
  });
}
