import { SandboxBackend } from "@opengeni/contracts";
import type { Observability } from "./observability";

export const SANDBOX_OPERATION_BACKENDS = new Set<string>([
  ...SandboxBackend.options,
  "unprovisioned",
]);

const SANDBOX_OPERATION_NAMES = new Set([
  "desktopInput",
  "screenshot",
  "exec",
  "execCommand",
  "writeStdin",
  "cancelExecCommand",
  "readFile",
  "writeFile",
  "listDir",
  "pathExists",
  "viewImage",
  "materializeEntry",
  "editor.createFile",
  "editor.updateFile",
  "editor.deleteFile",
  "resolveExposedPort",
  "serializeSessionState",
]);

export type SandboxOperationMetricObservation = {
  backend: string;
  op: string;
  outcome: "ok" | "not_found" | "rejected" | "failed";
  durationMs: number;
  materializationFailureReason?: string;
};

export const MATERIALIZATION_FAILURE_REASONS = new Set([
  "path_not_visible",
  "command_failed",
  "command_pending",
  "invalid_response",
  "command_error",
]);

export const MATERIALIZATION_FAILURE_METRIC = {
  name: "opengeni_sandbox_materialization_verification_failures_total",
  help: "Sandbox destination visibility-check failures by bounded reason; exact command evidence is retained in the session failure event.",
} as const;

/**
 * Convert routed sandbox-provider observations into one bounded Prometheus
 * contract shared by API-direct and worker-turn execution. Provider/session
 * identifiers, commands, paths, and other request data can never become labels:
 * a future backend or operation is deliberately collapsed to `unknown` until
 * this allowlist is reviewed.
 *
 * The returned callback is fail-safe. Metrics must never change the provider
 * operation's result; a registration/exporter error is counted best-effort and
 * then swallowed at this telemetry boundary.
 */
export function sandboxOperationMetricObserver(
  observability: Observability,
): (observation: SandboxOperationMetricObservation) => void {
  return (observation) => {
    const backend = SANDBOX_OPERATION_BACKENDS.has(observation.backend)
      ? observation.backend
      : "unknown";
    const op = SANDBOX_OPERATION_NAMES.has(observation.op) ? observation.op : "unknown";
    try {
      observability.incrementCounter({
        name: "opengeni_sandbox_operations_total",
        help: "Physical routed sandbox provider operations by backend, operation, and outcome.",
        labels: { backend, op, outcome: observation.outcome },
      });
      observability.observeHistogram({
        name: "opengeni_sandbox_operation_duration_seconds",
        help: "Physical routed sandbox provider-operation duration in seconds.",
        labels: { backend, op },
        value: Math.max(0, observation.durationMs) / 1_000,
      });
      if (
        op === "materializeEntry" &&
        observation.outcome === "failed" &&
        observation.materializationFailureReason
      ) {
        const reason = MATERIALIZATION_FAILURE_REASONS.has(observation.materializationFailureReason)
          ? observation.materializationFailureReason
          : "unknown";
        observability.incrementCounter({
          ...MATERIALIZATION_FAILURE_METRIC,
          labels: { backend, reason },
        });
      }
    } catch {
      try {
        observability.incrementCounter({
          name: "opengeni_observability_observer_errors_total",
          help: "Observability observer failures isolated from product execution.",
          labels: { observer: "sandbox_operation" },
        });
      } catch {
        // The metrics registry itself is unhealthy. Product execution remains
        // authoritative and must not inherit an observability failure.
      }
    }
  };
}

/** Capture waits remain separate from physical provider-call accounting. */
export function sandboxCaptureWaitMetricObserver(observability: Observability) {
  return (observation: {
    backend: string;
    op: string;
    outcome: "ok" | "failed";
    durationMs: number;
    captureWaitStage: "admission" | "provider";
  }): void => {
    const stage = observation.captureWaitStage;
    if (stage !== "admission" && stage !== "provider") return;
    if (!Number.isFinite(observation.durationMs) || observation.durationMs < 0) return;
    const backend = SANDBOX_OPERATION_BACKENDS.has(observation.backend)
      ? observation.backend
      : "unknown";
    const op = SANDBOX_OPERATION_NAMES.has(observation.op) ? observation.op : "unknown";
    const outcome = observation.outcome === "ok" ? "completed" : "failed";
    try {
      observability.observeHistogram({
        name: "opengeni_sandbox_capture_wait_duration_seconds",
        help: "Workspace capture gate wait duration across every routed operation, not only startup.",
        labels: { backend, op, stage, outcome },
        value: observation.durationMs / 1_000,
      });
      observability
        .startSpan(
          `sandbox.capture_wait.${stage}`,
          { backend, outcome },
          {
            startTimeMs: Date.now() - observation.durationMs,
          },
        )
        .end({ ...(outcome === "failed" ? { error: true } : {}) });
    } catch {
      // Diagnostics never alter capture admission or physical settlement.
    }
  };
}

/** Seconds buckets for Opengeni work around one tool call or agent step. */
export const AGENT_STEP_PHASE_BUCKETS = [
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
];

/** Metric phase name of each routed sandbox operation phase. The routing
 * session's tool-call timing uses the same names. */
export const SANDBOX_ROUTED_OPERATION_PHASES = {
  resolution: "route",
  snapshotWait: "snapshot_wait",
  mutationAdmission: "admission",
  providerOperation: "provider",
  mutationSettlement: "settlement",
} as const;

const ROUTED_OPERATION_PHASES: Readonly<Record<string, string>> = SANDBOX_ROUTED_OPERATION_PHASES;

/**
 * Every complete routed sandbox operation, split into its exclusive phases:
 * route resolution, snapshot waits, durable mutation admission, the provider
 * call and durable mutation settlement; `other` is the rest of the operation
 * (provider-call admission, mutation tracking, retries) and `total` its whole
 * wall time. `op` and `backend` use the closed sets of
 * `opengeni_sandbox_operation_duration_seconds` (the provider-only duration),
 * so the two join; anything else is `unknown`.
 */
export function sandboxRoutedOperationMetricObserver(
  observability: Pick<Observability, "observeHistogram">,
): (observation: {
  op: string;
  outcome: string;
  backend?: string;
  durationMs: number;
  phases: Partial<Record<string, { durationMs: number }>>;
}) => void {
  return (observation) => {
    if (!Number.isFinite(observation.durationMs) || observation.durationMs < 0) return;
    const op = SANDBOX_OPERATION_NAMES.has(observation.op) ? observation.op : "unknown";
    const backend =
      observation.backend !== undefined && SANDBOX_OPERATION_BACKENDS.has(observation.backend)
        ? observation.backend
        : "unknown";
    const outcome = observation.outcome === "completed" ? "completed" : "failed";
    const observe = (phase: string, ms: number) =>
      observability.observeHistogram({
        name: "opengeni_sandbox_routed_operation_phase_seconds",
        help: "Seconds of one routed sandbox operation by backend, operation, outcome and exclusive phase (route, snapshot_wait, admission, provider, settlement, other), and in total.",
        buckets: AGENT_STEP_PHASE_BUCKETS,
        labels: { backend, op, outcome, phase },
        value: Math.max(0, ms) / 1_000,
      });
    try {
      let named = 0;
      for (const [phase, observed] of Object.entries(observation.phases)) {
        const name = ROUTED_OPERATION_PHASES[phase];
        if (!name || !observed || !Number.isFinite(observed.durationMs)) continue;
        named += Math.max(0, observed.durationMs);
        observe(name, observed.durationMs);
      }
      observe("other", observation.durationMs - named);
      observe("total", observation.durationMs);
    } catch {
      // Diagnostics never alter routing or physical settlement.
    }
  };
}
