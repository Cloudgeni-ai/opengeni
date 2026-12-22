// apps/worker/src/sandbox-resume.ts — the stateless per-turn resume-by-id path.
//
// This is the turn-side half of the P1.2 ownership inversion. There is NO class,
// NO timers, NO per-session owner, NO Map<id, owner> — every turn is a
// self-contained critical section run by ANY pool worker:
//
//   1. acquireLease (group-keyed) under the DB FOR UPDATE + cold->warming CAS —
//      the SOLE double-spawn guard (P1.1).
//   2. The cold->warming winner may create/restore. Every attached caller is
//      resume-only; a missing provider box retires the exact warm epoch and
//      re-enters admission instead of creating a rival.
//   3. (spawner) commitWarmingToWarm (the lease_epoch++ fence + folds the resume
//      envelope onto the lease). Optional desktop work is deliberately absent:
//      viewers and managed ComputerSession operations initialize it lazily.
//   4. the caller injects {client, session, sessionState} NON-OWNED into the run
//      (the SDK never reaps it — the keystone), runs, then in `finally` calls the
//      returned `release()` and drops the in-memory handle. NEVER provider-delete
//      — the box rides the provider idle-timeout; the reaper (P1.3) stop()s it at
//      refcount 0.
//
// Liveness between turns is the lease refcount; there is no keepalive loop.

export { safeSnapshotError } from "./sandbox-snapshot-diagnostics";
export {
  type SandboxProvisionFailureStage,
  SandboxProvisionStageError,
  sandboxProvisionFailureStage,
  SandboxWarmingTimeoutError,
  SandboxExecReadinessTimeoutError,
  SandboxSiblingWarmingTimeoutError,
  isReplaceableFreshSandboxReadinessTimeout,
  FRESH_SANDBOX_READINESS_REPLACEMENT_BASE_DELAY_MS,
  FRESH_SANDBOX_READINESS_REPLACEMENT_JITTER_MS,
  freshSandboxReadinessReplacementDelayMs,
  FRESH_SANDBOX_READINESS_REPLACEMENTS_PER_TURN_ATTEMPT,
  type FreshSandboxReadinessReplacementBudget,
  createFreshSandboxReadinessReplacementBudget,
  SandboxLeaseInstanceLostError,
  waitForSandboxExecReadiness,
  waitForWarmSnapshot,
} from "./sandbox-resume/readiness";
export * from "./sandbox-resume/resume";
export {
  type TurnSandboxLeaseHolderId,
  sandboxLeaseHolderIdForAttempt,
  isRetryableDegradedRestore,
  type SandboxResumeServices,
  type ResumeBoxIds,
  type ResumedTurnSandbox,
} from "./sandbox-resume/services";
export {
  type SandboxDeadlineRotationCheckpointResult,
  persistSandboxDeadlineRotationCheckpoint,
  type WarmWorkspaceSnapshotPromise,
  type WarmWorkspaceSnapshotOwner,
  maybePersistWarmWorkspaceSnapshot,
} from "./sandbox-resume/workspace-snapshot";
