import type { Observability } from "@opengeni/observability";

const RETAINED_PROCESS_OWNER_STATES = [
  // Session-owned background commands (migration 0637). Running is live
  // session work after its launch turn ended; stopping already has a stop
  // request, so it still counts as terminal-owner backlog.
  "background_running",
  "background_stopping",
  "direct",
  "queued",
  "running",
  "requires_action",
  "recovering",
  "waiting_capacity",
  "completed",
  "failed",
  "cancelled",
  "superseded",
  "withdrawn_for_edit",
  "missing",
  "unknown",
] as const;

const RETAINED_PROCESS_OWNER_STATE_SET = new Set<string>(RETAINED_PROCESS_OWNER_STATES);

export function recordRetainedProcessInventoryGauges(
  observability: Observability,
  counts: Array<{
    ownerState: string;
    activeCount: number;
    terminalOwnerCount: number;
  }>,
): void {
  const normalized = new Map<string, { active: number; terminal: number }>();
  for (const ownerState of RETAINED_PROCESS_OWNER_STATES) {
    normalized.set(ownerState, { active: 0, terminal: 0 });
  }
  for (const count of counts) {
    const ownerState = RETAINED_PROCESS_OWNER_STATE_SET.has(count.ownerState)
      ? count.ownerState
      : "unknown";
    const current = normalized.get(ownerState)!;
    current.active += Math.max(0, count.activeCount);
    current.terminal += Math.max(0, count.terminalOwnerCount);
  }

  for (const [ownerState, count] of normalized) {
    observability.setGauge({
      name: "opengeni_retained_processes_active",
      help: "Current active retained provider processes by durable owner state.",
      labels: { owner_state: ownerState },
      value: count.active,
    });
    observability.setGauge({
      name: "opengeni_retained_processes_terminal_owner_backlog",
      help: "Current active retained processes whose owner is gone: a closed launch attempt or released direct request, or a background command already asked to stop. A running session background command is never counted.",
      labels: { owner_state: ownerState },
      value: count.terminal,
    });
  }
}

export const RETAINED_PROCESS_RECONCILIATION_OUTCOMES = [
  "claim_failed",
  "background_recovered",
  "proof_exited",
  "proof_lost",
  "proof_checkpoint_failed",
  "settled_exited",
  "settled_lost",
  "provider_lost_whole_box",
  "settlement_failed",
  "identity_mismatch",
  "resume_state_missing",
  "backend_unsupported",
  "provider_running",
  "provider_unknown",
  "provider_timeout",
  "provider_error",
  "provider_binding_missing",
  "provider_binding_mismatch",
  "provider_binding_adopted",
  "process_observation_unavailable",
  "quarantined_process_observation_unavailable",
  "quarantined_binding_missing",
  "quarantined_binding_mismatch",
  "defer_failed",
  "workspace_transfer_completed",
  "workspace_transfer_mismatch",
  "workspace_transfer_not_a_dispatched_save",
] as const;

export type RetainedProcessReconciliationOutcome =
  (typeof RETAINED_PROCESS_RECONCILIATION_OUTCOMES)[number];

export function recordRetainedProcessReconciliation(
  observability: Observability,
  outcome: RetainedProcessReconciliationOutcome,
): void {
  observability.incrementCounter({
    name: "opengeni_retained_process_reconciliation_total",
    help: "Bounded retained-process reconciliation observations by fixed app outcome.",
    labels: { outcome },
  });
}
