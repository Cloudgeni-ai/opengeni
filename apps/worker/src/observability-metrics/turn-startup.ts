import type { FailureOrigin, Observability } from "@opengeni/observability";
import type { ModelPreparationMeasurement } from "@opengeni/runtime";
import { recordRepositorySkillDiscoveryFailure, recordRepositorySkillEntrySkipped } from "./skills";
import { completedOperationSpan } from "./values";

export type TurnStartupPhase =
  | "services_initialization"
  | "claim_catalog_read"
  | "claim_atomic"
  | "claim_transaction_admission"
  | "claim_savepoint_admission"
  | "claim_rls_setup"
  | "claim_scoped_callback"
  | "claim_continued_accounts"
  | "claim_update_authority"
  | "claim_session_read"
  | "claim_capability_settings"
  | "claim_provider_settings"
  | "learning_policy_freeze"
  | "attachment_authority_projection"
  | "claim_and_policy"
  | "turn_start_settlement"
  | "credential_selection"
  | "credential_identity_read"
  | "credential_entitlements"
  | "credential_entitlement_refresh"
  | "credential_health_recovery"
  | "credential_placement"
  | "credential_selection_receipt"
  | "runtime_preparation"
  | "session_mcp_settings"
  | "sandbox_establish"
  | "credential_resolution"
  | "credential_mint"
  | "credential_materialization"
  | "client_publication"
  | "client_readiness"
  | "credential_seed"
  | "credential_hooks"
  | "artifact_runtime"
  | "run_credential_binding"
  | "run_git_credential_mint"
  | "sandbox_provision_receipt"
  | "startup_phase_delivery"
  | "file_resolution"
  | "tool_context_preparation"
  | "tool_preparation"
  | "tool_server_construction"
  | "tool_required_connect"
  | "tool_optional_connect"
  | "tool_eager_tool_list"
  | "tool_list_join"
  | "tool_attempt_catalog_build"
  | "tool_attempt_catalog_persist"
  | "tool_workspace_gateway_catalog_build"
  | "post_tool_preparation"
  | "agent_construction"
  | "post_agent_preparation"
  | "file_materialization"
  | "history_preparation"
  | "history_system_update_load"
  | "history_current_attachment_resolution"
  | "history_durable_history_load"
  | "history_sandbox_envelope_load"
  | "history_canonical_projection"
  | "history_provider_projection"
  | "history_attachment_ref_projection"
  | "history_screenshot_materialization"
  | "history_model_attachment_projection"
  | "history_runtime_input_assembly"
  | "history_artifact_candidate_scan"
  | "history_generated_image_materialization"
  | "history_position_load"
  | "owned_sandbox_setup"
  | "earlier_attempt_usage_settlement"
  | "runtime_stream_initialization"
  | "model_request_preparation"
  | "model_sdk_serialization"
  | "model_prepare_sandbox_agent_preparation"
  | "model_prepare_sandbox_agent_manifest_inventory"
  | "model_prepare_sandbox_session_manifest_inventory"
  | "model_prepare_sandbox_manifest_apply"
  | "model_prepare_sandbox_entry_materialization"
  | "model_prepare_sandbox_running_check"
  | "model_prepare_sandbox_start"
  | "model_prepare_sandbox_client_create"
  | "model_prepare_sandbox_client_resume"
  | "model_prepare_sandbox_client_delete"
  | "model_prepare_sandbox_client_state_serialize"
  | "model_prepare_sandbox_client_reuse_check"
  | "model_prepare_sandbox_workspace_mutation_admission"
  | "model_prepare_sandbox_workspace_mutation_provider"
  | "model_prepare_sandbox_workspace_mutation_settlement"
  | "model_prepare_sandbox_first_routed_resolution_other"
  | "model_prepare_sandbox_first_routed_mutation_admission"
  | "model_prepare_sandbox_first_routed_provider_operation"
  | "model_prepare_sandbox_first_routed_mutation_settlement"
  | "model_prepare_sandbox_first_routed_other"
  | "model_prepare_sandbox_snapshot_wait"
  | "model_prepare_runner_before_first_sandbox_operation"
  | "model_prepare_sdk_after_first_sandbox_operation"
  | "model_prepare_runner_before_mcp_tools"
  | "model_prepare_mcp_tools_snapshot"
  | "model_prepare_mcp_tools_before_input_filter"
  | "model_prepare_mcp_tools_before_repository_skill_discovery"
  | "model_prepare_repository_skill_discovery"
  | "model_prepare_repository_skill_discovery_before_input_filter"
  | "model_prepare_input_filter_base"
  | "model_prepare_input_filter_genesis"
  | "model_prepare_input_filter_host"
  | "model_prepare_input_filter_tool_output"
  | "model_prepare_input_filter_modality"
  | "model_prepare_input_filter_context"
  | "model_prepare_responses_input_conversion"
  | "model_prepare_responses_request_build"
  | "model_credential_resolution"
  | "model_wire_normalization"
  | "model_request_audit"
  | "stream_bootstrap";

export type TurnStartupOutcome = "completed" | "failed";

export type TurnStartupMilestone = "queue" | "provider_dispatch" | "first_byte";

export type TurnStartupCache = "hit" | "miss" | "disabled" | "none";

export type TurnStartupCountBucket = "0" | "1" | "2-5" | "6-20" | "21+" | "unknown";

export const TURN_STARTUP_DURATION_BUCKETS = [
  0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120,
];

/** The phase metric has far more label sets than the other startup metrics, and
 * every bound is one more series for each. Six keep a slow phase apart from a
 * normal one, up to the 60 seconds of the critical startup alert. */
const TURN_STARTUP_PHASE_BUCKETS = [0.025, 0.1, 0.5, 2, 10, 60];

const TURN_STARTUP_MILESTONE_BUCKETS = [
  ...TURN_STARTUP_DURATION_BUCKETS,
  300,
  600,
  1_800,
  3_600,
  7_200,
];

export function turnStartupCountBucket(count: number | null): TurnStartupCountBucket {
  if (count === null || !Number.isFinite(count) || count < 0) return "unknown";
  if (count === 0) return "0";
  if (count === 1) return "1";
  if (count <= 5) return "2-5";
  if (count <= 20) return "6-20";
  return "21+";
}

/**
 * Measure startup operations, including nested and parallel work. These are
 * not additive critical-path intervals; use milestones for elapsed latency.
 * Every label is a closed or configuration-derived enum; high-cardinality turn,
 * session, credential, connection, file, and model identifiers are forbidden.
 */
export function recordTurnStartupPhase(
  observability: Observability,
  input: {
    phase: TurnStartupPhase;
    provider: string;
    backend: string;
    outcome: TurnStartupOutcome;
    durationSeconds: number;
    count?: number | null;
    cache?: TurnStartupCache;
    /** Trace-only lookup for the completed claim while its execution root is still open. */
    executionCorrelationId?: string;
  },
): void {
  completedOperationSpan(observability, `worker.prepare.${input.phase}`, input.durationSeconds, {
    provider: input.provider,
    backend: input.backend,
    outcome: input.outcome,
    ...(input.phase === "claim_and_policy" &&
    /^turn_[0-9a-f]{32}$/.test(input.executionCorrelationId ?? "")
      ? { correlationId: input.executionCorrelationId }
      : {}),
  });
  observability.observeHistogram({
    name: "opengeni_turn_startup_phase_duration_seconds",
    help: "Turn startup phase duration before the model response stream begins.",
    buckets: TURN_STARTUP_PHASE_BUCKETS,
    labels: {
      phase: input.phase,
      provider: input.provider,
      backend: input.backend,
      outcome: input.outcome,
      count_bucket: turnStartupCountBucket(input.count ?? null),
      cache: input.cache ?? "none",
    },
    value: Math.max(0, input.durationSeconds),
  });
}

/** One model-preparation phase measurement from the runtime: its startup
 * phase timing, plus the bounded discovery-failure counter when it failed. */
export function recordModelPreparationPhase(
  observability: Observability,
  input: {
    provider: string;
    backend: string;
    measurement: ModelPreparationMeasurement;
  },
): void {
  const { measurement } = input;
  recordTurnStartupPhase(observability, {
    phase: `model_prepare_${measurement.phase}`,
    provider: input.provider,
    backend: input.backend,
    outcome: measurement.outcome,
    durationSeconds: measurement.durationSeconds,
    ...(measurement.count === undefined ? {} : { count: measurement.count }),
  });
  if (measurement.failure)
    recordRepositorySkillDiscoveryFailure(observability, {
      backend: input.backend,
      errorClass: measurement.failure.errorClass,
      handling: measurement.failure.handling,
    });
  for (const errorClass of measurement.skipped ?? [])
    recordRepositorySkillEntrySkipped(observability, { backend: input.backend, errorClass });
}

/** Observe an existing dependency only. Child intervals can overlap and are
 * not additive; observer failure must never change authority or error identity. */
export async function measureTurnStartupPhase<T>(
  observability: Observability,
  input: Omit<Parameters<typeof recordTurnStartupPhase>[1], "durationSeconds" | "outcome">,
  work: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  let outcome: TurnStartupOutcome = "failed";
  try {
    const result = await work();
    outcome = "completed";
    return result;
  } finally {
    try {
      recordTurnStartupPhase(observability, {
        ...input,
        outcome,
        durationSeconds: (performance.now() - started) / 1_000,
      });
    } catch {
      // Telemetry is not an execution gate.
    }
  }
}

export function recordTurnWorkerPreparationTotal(
  observability: Observability,
  input: {
    provider: string;
    backend: string;
    outcome: TurnStartupOutcome;
    durationSeconds: number;
  },
): void {
  observability.observeHistogram({
    name: "opengeni_turn_worker_preparation_duration_seconds",
    help: "Worker preparation from the durable turn-start boundary until entering the runtime; lazy SDK request preparation and model-request audit are separate phases.",
    buckets: TURN_STARTUP_DURATION_BUCKETS,
    labels: {
      provider: input.provider,
      backend: input.backend,
      outcome: input.outcome,
    },
    value: Math.max(0, input.durationSeconds),
  });
}

/**
 * Measure cumulative user-visible startup latency from the durable turn queue
 * timestamp to a bounded milestone. Unlike the per-phase histogram above,
 * these samples are end-to-end and can therefore back real queue/dispatch/TTFB
 * SLOs without adding turn or session identifiers to Prometheus.
 */
export function recordTurnStartupMilestone(
  observability: Observability,
  input: {
    milestone: TurnStartupMilestone;
    provider: string;
    backend: string;
    outcome: TurnStartupOutcome;
    failureOrigin?: FailureOrigin;
    durationSeconds: number;
    /**
     * Seconds from the start of the turn attempt that reached the milestone.
     * Ignored for the queue milestone.
     */
    sinceAttemptStartSeconds?: number | null;
  },
): void {
  const labels = {
    milestone: input.milestone,
    provider: input.provider,
    backend: input.backend,
    outcome: input.outcome,
  };
  observability.observeHistogram({
    name: "opengeni_turn_startup_milestone_duration_seconds",
    help: "Cumulative seconds from durable turn queueing to a bounded startup milestone.",
    buckets: TURN_STARTUP_MILESTONE_BUCKETS,
    labels: {
      ...labels,
      failure_origin: input.outcome === "failed" ? (input.failureOrigin ?? "platform") : "none",
    },
    value: Math.max(0, input.durationSeconds),
  });
  if (
    input.milestone === "queue" ||
    input.sinceAttemptStartSeconds === null ||
    input.sinceAttemptStartSeconds === undefined ||
    !Number.isFinite(input.sinceAttemptStartSeconds)
  ) {
    return;
  }
  // Same milestone measured from the start of the attempt that reached it
  // rather than from acceptance. It excludes time a prompt spent queued behind
  // an earlier turn in its session, a subscription capacity wait or a gap
  // before a recovery attempt, so it reflects only this attempt's claim,
  // preparation and provider latency.
  observability.observeHistogram({
    name: "opengeni_turn_startup_since_attempt_start_seconds",
    help: "Seconds from the start of the turn attempt that reached a startup milestone; excludes time queued behind an earlier turn, capacity waits and recovery gaps.",
    buckets: TURN_STARTUP_MILESTONE_BUCKETS,
    labels,
    value: Math.max(0, input.sinceAttemptStartSeconds),
  });
}
