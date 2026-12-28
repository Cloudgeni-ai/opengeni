import type { ScheduledTaskRun } from "@opengeni/contracts";
import type { ScheduledTaskAdmissionRefusalReason } from "@opengeni/db";
import type { DispatchScheduledTaskRunResult } from "../types";

export class ScheduledRunTerminalAuthorityError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ScheduledRunTerminalAuthorityError";
  }
}

/** The blocked result of a diagnostic (refused) run receipt, fresh or replayed. */
export function scheduledAdmissionRefusalResult(
  run: Pick<ScheduledTaskRun, "id" | "admissionDiagnostic" | "admissionRefusal">,
): Extract<DispatchScheduledTaskRunResult, { action: "blocked" }> {
  if (run.admissionRefusal) {
    return {
      action: "blocked",
      reason: run.admissionRefusal.reason as ScheduledTaskAdmissionRefusalReason,
      runId: run.id,
      refusal: run.admissionRefusal,
    };
  }
  return {
    action: "blocked",
    reason: "connection_account_unavailable",
    runId: run.id,
    ...(run.admissionDiagnostic ? { diagnostic: run.admissionDiagnostic } : {}),
  };
}

export function scheduledRunTerminalResult(
  error: string | null,
): Extract<DispatchScheduledTaskRunResult, { action: "blocked" }> {
  if (error === "scheduled_authority_exhausted") {
    return { action: "blocked", reason: "scheduled_authority_exhausted" };
  }
  if (error === "scheduled_incident_incident_preflight_metadata_missing") {
    return { action: "blocked", reason: "incident_preflight_metadata_missing" };
  }
  if (error === "scheduled_incident_incident_responder_under_capable") {
    return { action: "blocked", reason: "incident_responder_under_capable" };
  }
  if (error === "scheduled_incident_incident_data_source_unsuitable") {
    return { action: "blocked", reason: "incident_data_source_unsuitable" };
  }
  return { action: "blocked", reason: "scheduled_run_terminal" };
}

/** The recorded skip of a `skip` occurrence whose previous run's chat still holds it. */
export function scheduledOverlapSkipError(
  overlap: "busy" | "paused",
): "scheduled_session_not_idle" | "scheduled_previous_run_paused" {
  return overlap === "paused" ? "scheduled_previous_run_paused" : "scheduled_session_not_idle";
}

export function scheduledSessionRejectionError(
  rejectionReason:
    | "session_cancelled"
    | "session_not_idle"
    | "session_waiting_capacity"
    | "session_paused"
    | "workspace_paused"
    | null,
):
  | "session_cancelled"
  | "scheduled_session_not_idle"
  | "scheduled_session_waiting_capacity"
  | "scheduled_session_paused"
  | "scheduled_workspace_paused" {
  if (rejectionReason === "session_paused") return "scheduled_session_paused";
  if (rejectionReason === "workspace_paused") return "scheduled_workspace_paused";
  if (rejectionReason === "session_waiting_capacity") return "scheduled_session_waiting_capacity";
  return rejectionReason === "session_not_idle"
    ? "scheduled_session_not_idle"
    : "session_cancelled";
}
