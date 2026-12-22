import type {
  SandboxComputePolicy,
  SandboxCreateAdmission,
  SandboxFleetLimits,
  SandboxPlanLimits,
} from "@opengeni/config";
import type {
  ApiKey,
  NativeSnapshotDescriptor,
  SandboxProviderContinuityRecovery,
  TarWorkspaceArchiveDescriptor,
  WorkspaceArchiveDescriptor,
} from "@opengeni/contracts";
import type * as schema from "../schema";
import type { serviceAccountsForKeys } from "../organization-service-accounts";
import type { SandboxComputeStandingFallback } from "./compute-standing";

// ============================================================================
// Sandbox singleton lease — the SOLE enforcer of one-box-per-group (P1.1).
//
// Group-keyed (workspace_id, sandbox_group_id) from the start. The sole
// double-spawn guard is the UNIQUE (workspace_id, sandbox_group_id) index +
// plain SELECT … FOR UPDATE (block, NOT skip-locked) + the cold->warming CAS
// inside that row lock. lease_epoch is integer (returns a JS number) but every
// read is Number()-coerced defensively. Mirrors the atomic turn-admission
// withWorkspaceRls/withRlsContext -> scopedDb.transaction -> tx.execute(sql<T>``)
// pattern (the row type goes on the sql tag, not on .execute).
// ============================================================================

export type SandboxLeaseLiveness = "cold" | "warming" | "warm" | "draining";

export type LeaseHolderKind = "turn" | "viewer" | "direct" | "process" | "interaction";

export type SandboxProviderExistence =
  | "not_created"
  | "creating"
  | "exists"
  | "missing"
  | "unknown";

export type SandboxArchiveAvailability = "none" | "available" | "unverified" | "invalid";

export type SandboxRestoreStatus =
  | "not_required"
  | "pending"
  | "restoring"
  | "verifying"
  | "ready"
  | "degraded"
  | "unrecoverable";

export type SandboxWorkspaceReadiness =
  | "unknown"
  | "not_ready"
  | "ready"
  | "degraded"
  | "unrecoverable";

export type SandboxTarArchiveRevision = TarWorkspaceArchiveDescriptor;

export type SandboxNativeSnapshotRevision = NativeSnapshotDescriptor;

export type SandboxArchiveRevision = WorkspaceArchiveDescriptor;

export type SandboxRecoveryState = {
  provider: {
    status: SandboxProviderExistence;
    instanceId: string | null;
    observedAt: string | null;
    diagnostic?: string;
  };
  archive: {
    status: SandboxArchiveAvailability;
    current: SandboxArchiveRevision | null;
    previous: SandboxArchiveRevision | null;
  };
  restore: {
    status: SandboxRestoreStatus;
    rematerializationId: string | null;
    selectedRevision: string | null;
    startedAt: string | null;
    completedAt: string | null;
    failureCode?: string;
    retryable?: boolean;
  };
  workspace: {
    status: SandboxWorkspaceReadiness;
    verifiedRevision: string | null;
    verifiedAt: string | null;
  };
  /** Provider-specific proof that an elected recovery owner may replace only
   * the disposable execution wrapper while retaining the same workspace. */
  continuity?: SandboxProviderContinuityRecovery;
  /** A provider disappeared while a non-cancellable capture response could
   * still settle. The cold lease retains this exact source/lineage receipt so a
   * late verified archive can repair recovery without reopening the old box. */
  lateArchiveCapture?: {
    version: 1;
    captureId: string;
    providerRequestId: string;
    sourceLeaseId: string;
    sourceLeaseEpoch: number;
    sourceInstanceId: string;
    sourceWorkspaceGeneration: number;
    recordedAt: string;
  };
};

export type SandboxProviderCreateAttempt = {
  version: 1;
  operationId: string;
  leaseEpoch: number;
  providerBindingKey: string;
  rematerializationId: string | null;
  selectedRevision: string | null;
  imageId: string | null;
  imageRef: string | null;
  appId: string;
  providerName: string;
  requestSha256: string;
  startedAt: string;
  instanceId: string | null;
};

// The snake_case raw shape returned by the raw sql`` lease queries. lease_epoch
// comes back as a number for an integer column, but we type it number|string
// and Number()-coerce so the same code is correct regardless of column type.
// Typed with an index signature so it satisfies db.execute<TRow extends
// Record<string, unknown>>.
export type LeaseRow = {
  provider_create_attempt?: SandboxProviderCreateAttempt | null;
  unobservable_command_drain_ids?: string[] | null;
  id: string;
  account_id: string;
  workspace_id: string;
  sandbox_group_id: string;
  liveness: SandboxLeaseLiveness;
  refcount: number;
  turn_holders: number;
  viewer_holders: number;
  instance_id: string | null;
  backend: string;
  os: string;
  image: string | null;
  rig_version_id: string | null;
  data_plane_url: string | null;
  terminal_data_plane_url: string | null;
  controller_data_plane_url: string | null;
  lease_epoch: number | string;
  workspace_generation: number | string;
  archive_generation: number | string | null;
  archive_capture_id: string | null;
  archive_capture_operation_id: string | null;
  archive_capture_provider_request_id: string | null;
  archive_capture_provider_replay_safe: boolean;
  archive_capture_takeover_safe: boolean;
  archive_capture_attempt: number | string | null;
  archive_capture_generation: number | string | null;
  archive_capture_started_at: Date | string | null;
  archive_capture_deadline_at: Date | string | null;
  /** Transaction-local PostgreSQL-clock projection used only by bounded waiters. */
  archive_capture_remaining_ms?: number | string | null;
  archive_capture_published_at: Date | string | null;
  archive_capture_concurrent_capture_id?: string | null;
  archive_tar_reader_id?: string | null;
  untracked_writer_since?: Date | string | null;
  drain_capture_failures?: number | string | null;
  drain_capture_failure_epoch?: number | string | null;
  drain_capture_first_failed_at?: Date | string | null;
  drain_capture_last_failed_at?: Date | string | null;
  deadline_forced_admission_ids?: string[] | null;
  reaper_hold_id: string | null;
  reaper_hold_until: Date | string | null;
  reaper_hold_reason: string | null;
  resume_backend_id: string | null;
  resume_state: Record<string, unknown> | null;
  last_meter_at: Date | string | null;
  last_meter_tick: number;
  provider_created_at: Date | string | null;
  provider_deadline_at: Date | string | null;
  rotation_requested_at: Date | string | null;
  rotation_reason: "provider_deadline" | "operator" | "teardown_claim" | null;
  group_end_requested_at?: Date | string | null;
  compute_asleep_since?: Date | string | null;
  compute_handing_off_since?: Date | string | null;
  current_checkpoint_artifact_id: string | null;
  previous_checkpoint_artifact_id: string | null;
  shared_preparation_lease_epoch: number | string | null;
  shared_preparation_instance_id: string | null;
  shared_preparation_spec_hash: string | null;
  shared_preparation_status: "running" | "completed" | "failed" | null;
  shared_preparation_claim_id: string | null;
  shared_preparation_owner_attempt_id: string | null;
  shared_preparation_attempt: number | string | null;
  shared_preparation_revision: number | string;
  shared_preparation_started_at: Date | string | null;
  shared_preparation_deadline_at: Date | string | null;
  shared_preparation_settled_at: Date | string | null;
  expires_at: Date | string;
} & Record<string, unknown>;

export interface LeaseSnapshot {
  /** Consent is not archive completeness; begin/commit revalidate the receipt. */
  historicalRecoveryAuthorized?: boolean;
  /** Exact audited decision to continue a definitively lost workspace on a new
   * EMPTY box. The spawner hydrates nothing and commits in fresh mode. */
  freshWorkspaceRecoveryId?: string;
  /** Exact idle-only enrollment. Commands remain active until provider stop. */
  unobservableCommandDrainIds?: string[] | null;
  id: string;
  sandboxGroupId: string;
  liveness: SandboxLeaseLiveness;
  refcount: number;
  turnHolders: number;
  viewerHolders: number;
  instanceId: string | null;
  backend: string;
  os: string;
  // The container image the group box runs (Modal image ref / docker image). Null
  // for a legacy/cold row (image unknown). Shared state: all the box's sessions run
  // this image; a resume resolving a different image conflicts (B3).
  image: string | null;
  // The frozen rig version the group box was created under (M3). Like `image`,
  // shared state: a resume resolving a DIFFERENT rig_version_id conflicts (solo
  // rotates through durable capture, N-holders throw SandboxRigConflictError). Null = rig unknown
  // (legacy/cold row or a rig-less session), which never conflicts.
  rigVersionId: string | null;
  dataPlaneUrl: string | null;
  // The cached ttyd pty-ws tunnel URL (7681), separate from dataPlaneUrl (the
  // 6080 desktop tunnel). Null until mintTerminalStream resolves + records it.
  terminalDataPlaneUrl: string | null;
  /** Cached browserd controller tunnel (7682), fenced to this lease epoch and
   * provider instance. Null until the first controller provisioning/resolution. */
  controllerDataPlaneUrl: string | null;
  leaseEpoch: number;
  /** Monotonic filesystem mutation intent for the exact live workspace. */
  workspaceGeneration: number;
  /** Generation captured by the current verified archive, or null when no
   * generation-complete archive exists. */
  archiveGeneration: number | null;
  /** True only when the current verified archive represents the exact current
   * workspace generation. This is numeric/boolean truth, never archive content. */
  archiveComplete: boolean;
  /** Earliest attach of a viewer or interaction (writers that bypass
   * generation admissions) that no capture taken with none attached has
   * covered yet. Null when every such write is in the archive. */
  untrackedWriterSince: Date | null;
  /** Compute only: since when the current sandbox's host has said it is
   * handing it off, during which it may refuse wakes for a short while. Null
   * while it says nothing of the kind. */
  computeHandingOffSince?: Date | null;
  /** Consecutive settled drain snapshot failures of THIS lease epoch since
   * its last published save (zero after a new box or a save). Drives the
   * drain retry backoff and its alerts. */
  drainCaptureFailures?: SandboxDrainCaptureFailures;
  /** Exact provider capture currently holding the lease-local admission gate. */
  archiveCapture: {
    id: string;
    operationId: string;
    providerRequestId: string;
    providerReplaySafe: boolean;
    takeoverSafe: boolean;
    attempt: number;
    workspaceGeneration: number;
    startedAt: Date;
    deadlineAt: Date;
    /** Durable proof that this exact draining capture already published a
     * verified current-generation archive. Null while capture is outstanding. */
    publishedAt: Date | null;
  } | null;
  /** Bounded exact operator hold. Active holds stop reaper capture/teardown but
   * deliberately do not stop a user from re-arming a resumable drain. */
  reaperHold: {
    id: string;
    until: Date;
    reason: string;
  } | null;
  resumeBackendId: string | null;
  resumeState: Record<string, unknown> | null;
  /** Provider/archive/restore/workspace truth, deliberately separate from the
   * lease liveness and epoch fields above. Legacy envelopes project to
   * conservative unknown/unverified values. */
  recovery: SandboxRecoveryState;
  providerCreateAttempt?: SandboxProviderCreateAttempt | null;
  /** Conservative provider creation clock. Modal's hard timeout is measured
   * from this instant and cannot be extended by resume. */
  providerCreatedAt: Date | null;
  /** Durable deadline for replacing this physical provider instance. */
  providerDeadlineAt: Date | null;
  /** Once set, new holders and new filesystem mutations are fenced while the
   * current holders quiesce and the reaper creates a successor. */
  rotationRequestedAt: Date | null;
  rotationReason: "provider_deadline" | "operator" | "teardown_claim" | null;
  /** A chat or workspace deletion ended this compute lease's group: its
   * sandbox is deleted without a workspace capture. */
  groupEndRequestedAt: Date | null;
  currentCheckpointArtifactId: string | null;
  previousCheckpointArtifactId: string | null;
  expiresAt: Date;
}

export interface LiveModalSandboxLeaseAttribution {
  leaseId: string;
  workspaceId: string;
  sandboxGroupId: string;
  instanceId: string | null;
  liveness: SandboxLeaseLiveness;
}

/**
 * The named, explicit opt-out from the organization plan limits. Only a test
 * fixture that exercises lease mechanics without plan bounds may use it;
 * every product caller passes the deployment's compute policy
 * (sandboxComputePolicy(settings)).
 */
export type SandboxPlanLimitsOptOut = "unbounded_test_fixture";

/**
 * acquireLease input. `computePolicy` is required and complete, so no caller
 * can start or keep a box outside the plan, standing and fleet bounds by
 * omission.
 */
export type AcquireLeaseInput = Omit<
  AcquireLeaseAdmissionInput,
  "sandboxPlanLimits" | "subscriptionPlansEnabled" | "sandboxFleetLimits"
> & {
  /** The deployment's compute policy for this request
   * (sandboxComputePolicy(settings)), or the named test-fixture opt-out. */
  computePolicy: SandboxComputePolicy | SandboxPlanLimitsOptOut;
};

export interface AcquireLeaseAdmissionInput {
  accountId: string;
  workspaceId: string;
  // The group's identity (sessions.sandbox_group_id; == session id for a
  // singleton group). The lease is per-group, not per-session.
  sandboxGroupId: string;
  kind: LeaseHolderKind;
  // Globally unique durable turn-attempt id (turn) | viewer connection id
  // (viewer). A workflow-local activity id is not a valid turn holder id.
  holderId: string;
  subjectId?: string | null; // the attributing session within the group
  /** Viewer holders only (0281): the authenticated viewer subject recorded on
   *  the holder row - identity only, never a secret value. */
  viewerSubjectId?: string;
  /** Viewer holders only (0281): the session authority epoch observed at
   *  attach, mirrored into the scoped stream token's claims. */
  viewerAuthorityEpoch?: number;
  backend: string; // sessions.sandbox_backend
  /** Explicit compute policy at this admission boundary. Omission is legacy
   * usage-only; only a priced credits backend needs prepaid admission. */
  warmBilling?: { mode: "usage_only" | "shadow" | "credits"; rateMicrosPerSecond: number };
  os?: string; // default 'linux'
  // The container image this run resolves (Modal image ref / docker image). Stamped on
  // the cold-create + folded onto a warming/CAS; a warm/draining/warming box already
  // running a DIFFERENT image is a shared-state conflict (B3): a SOLO holder requests
  // durable capture-and-drain rotation, N-holders throw SandboxImageConflictError. Omitted
  // (null/undefined) -> image is not enforced (legacy/cold rows, selfhosted).
  image?: string | null;
  /** Deployment/workspace pins select only a cold-create image. Reuse preserves
   * the existing warming/warm/draining group's image under the lease row lock.
   * Omission retains required image matching for explicit image changes (B3).
   * Capture, rotation, epoch and rig-version fences remain independent. */
  imagePolicy?: "require_match" | "new_creates_only";
  /** Direct control of an already-owned interaction instance. Admit only that
   * live provider, retaining its image across deployment changes. Never spawn
   * or rotate a replacement for this request. Capture/rotation fences still apply. */
  retainedInstanceId?: string;
  // The frozen rig version this run rides (M3). Stamped on the cold-create + CAS
  // and conflicted exactly like `image`: a live multi-holder box under a DIFFERENT
  // rig version throws SandboxRigConflictError; a solo holder requests durable
  // capture-and-drain rotation. Omitted (null/undefined) -> rig is not enforced (rig-less
  // sessions never stamp or conflict; legacy/cold rows read null = compatible).
  rigVersionId?: string | null;
  leaseTtlMs: number; // refresh window for expires_at (turn-heartbeat cadence)
  // Expiry stamped only while a cold->warming spawner is allowed to create the
  // provider box before any instance_id exists. Warm/draining/attached refreshes
  // must continue using leaseTtlMs.
  warmingLeaseTtlMs?: number;
  // Optional epoch fence for a re-establishing turn holder: when set, the
  // turn-arrival increment is gated on lease_epoch == expectedEpoch (split-brain).
  expectedEpoch?: number;
  /** Bounded wait for an exact provider-native capture claim to settle. The
   * transaction is released between retries; every retry re-reads the lease.
   * The same wait also covers a requested provider rotation. The legacy field
   * name is retained at the API boundary so rolling workers remain compatible. */
  captureWaitMs?: number;
  /** Optional owner cancellation for the transition wait. No holder exists
   * while a capture/rotation fence is observed, so cancellation is leak-free. */
  waitSignal?: AbortSignal;
  /** Viewer holders only: the most boxes this workspace may keep warm with a
   * viewer and no turn holder. A new viewer that would start, re-arm or adopt
   * one more such box is refused with SandboxViewerBoxLimitError; joining a box
   * another viewer or a turn already holds is always admitted. Omitted or 0 =
   * no limit. */
  viewerOnlyBoxLimit?: number;
  /** Organization-wide limits by plan tier (resolveSandboxPlanTier). Viewer
   * holders are refused beyond the tier's viewer-only limits with
   * SandboxViewerBoxLimitError; electing a new box beyond its running-box
   * limit is refused (non-turn holders) or capacity-blocked (turns). Omitted
   * only for the explicit test-fixture opt-out (AcquireLeaseInput). */
  sandboxPlanLimits?: SandboxPlanLimits;
  /** Whether this deployment has subscription plans
   * (settings.subscriptionPlansEnabled). Without them a plan-less
   * organization (`none`) is not unpaid: none of the unpaid-only bounds or
   * fleet limits apply to it (sandboxPlanTierUnpaid). */
  subscriptionPlansEnabled: boolean;
  /** Fleet-wide bounds on unpaid compute (OPENGENI_SANDBOX_FLEET_LIMITS_JSON),
   * applied with sandboxPlanLimits to a new box of an unpaid organization:
   * the young-organization running limit, the unpaid running cap and box-time
   * budget, and fleet pressure. */
  sandboxFleetLimits: SandboxFleetLimits;
  /** The person on whose behalf the box is held (`user:<id>`): the viewer,
   * the terminal or browser user, or the human who started the turn. With
   * sandboxPlanLimits, their other organizations count toward the per-person
   * bounds and a restricted one restricts this organization too
   * (resolveSandboxComputeStanding). Defaults to viewerSubjectId. */
  actingSubjectId?: string | null;
  /** Called when a standing read failed and admission fell back (fails
   * open); callers record it. Without it the fallback is logged. */
  onComputeStandingFallback?: SandboxComputeStandingFallback | undefined;
  /** Viewer holders only: for this long after the reaper released a box's
   * viewers for the viewer idle window, refuse (`viewer_idle`) an attach to
   * it unless the attach reports interaction after that release or a turn
   * used the session since. After it, any attach is admitted, so an older
   * client or another person can warm the box again. The person-facing attach
   * route sets it to the idle window when the idle drain is on; 0 or omitted
   * never refuses. */
  viewerIdleReattachRefusalMs?: number;
  /** Viewer holders only: how long ago the attaching page last saw real user
   * interaction, when the client reports it (see
   * normalizeViewerInteractionAgeMs). Recorded on the holder. */
  viewerInteractionAgeMs?: number | null;
  /** A session that asked for the large compute size, where it is offered
   * (largeSandboxAdmission). A new compute box is admitted large only while
   * the organization runs fewer large boxes than `maxPerOrganization`,
   * counted under the organization lock; otherwise, or when the count cannot
   * be read, it is admitted at the standard size. Never refuses. */
  sandboxSize?: { size: "large"; maxPerOrganization: number };
  /** Where the large compute size is offered: how many standard boxes a
   * large box counts as in the organization's running-box limit
   * (SandboxComputePolicy.largeBoxFactor). Omitted, only a waking box's own
   * recorded factor weighs, and the organization's other boxes count one each. */
  sandboxLargeBoxFactor?: number;
}

export type AcquireLeaseResult =
  // Caller WON the cold->warming CAS: it is the spawner (any pool worker). Must
  // resume-by-id from resume_state, expose the stream port, then call
  // commitWarmingToWarm. No owner process is started.
  //
  // `sandboxPlanTier` is the organization's plan tier when the admission
  // resolved it (sandboxPlanLimits given): the spawner creates the box with
  // that tier's resource ceilings (settingsForSandboxPlanTier).
  //
  // `createAdmission` is the only permission to create its provider box
  // (establishSandboxSessionFromEnvelope requires it for a create).
  | {
      role: "spawner";
      lease: LeaseSnapshot;
      createAdmission: SandboxCreateAdmission;
      sandboxPlanTier?: string;
      sandboxPaidHistory?: true;
      /** Set when the new box was admitted at the large size. */
      sandboxSize?: "large";
    }
  // Box live or being built by someone else: attach (and, for warming, wait).
  | { role: "attached"; lease: LeaseSnapshot; sandboxPlanTier?: string; sandboxPaidHistory?: true }
  // Re-armed a draining lease back to warm (box never torn down).
  | { role: "rearmed"; lease: LeaseSnapshot }
  // Durable recovery truth says this cold group cannot safely materialize. No
  // holder is registered and no provider create is licensed.
  | {
      role: "blocked";
      code: "restore_degraded" | "restore_unrecoverable";
      lease: LeaseSnapshot;
    }
  // A true epoch supersession is distinct from an in-progress lifecycle
  // transition. Capture/rotation fences are transient and callers wait/retry;
  // only `superseded` means this exact epoch can never be acquired.
  | {
      role: "fenced";
      reason:
        | "superseded"
        | "capture_in_progress"
        | "rotation_in_progress"
        | "provider_recovery_in_progress"
        // A turn electing a new box while its organization already runs the
        // most boxes its plan allows. No holder is registered and no provider
        // create is licensed; the turn parks and retries later.
        | "organization_sandbox_capacity";
      lease: LeaseSnapshot;
      /** organization_sandbox_capacity only: the plan's running-box limit. */
      organizationBoxLimit?: number;
      /** Remaining durable capture budget from PostgreSQL's clock. Present only
       * for an exact active capture; callers cap it at the lifecycle ceiling. */
      captureRemainingMs?: number;
    };

export type SandboxSharedPreparationSnapshot = {
  status: "running" | "completed" | "failed";
  leaseEpoch: number;
  instanceId: string;
  specHash: string;
  claimId: string;
  ownerAttemptId: string;
  attempt: number;
  revision: number;
  startedAt: Date;
  deadlineAt: Date;
  settledAt: Date | null;
};

export type SandboxDrainCaptureFailures = {
  count: number;
  firstFailedAt: Date | null;
  lastFailedAt: Date | null;
};

// §4.6 — the reaper. DB-SIDE ONLY (no provider call — the provider stop() is
// P1.3's runtime concern). Three actions in one pass: TTL-reap stale viewer
// holders, recompute refcounts + warm->draining, reset warming-death to cold;
// returns the drainable (workspaceId, sandboxGroupId) rows the caller terminates.
//
// This is the PER-WORKSPACE entry point (RLS-scoped). The cross-workspace global
// sweep is the SECURITY-DEFINER opengeni_private.reap_sandbox_leases() fn —
// reapStaleLeaseHoldersGlobal below.
export interface ReapDrainable {
  workspaceId: string;
  sandboxGroupId: string;
  instanceId: string | null;
  leaseEpoch: number;
}

export function withHolder(
  key: ApiKey,
  row: typeof schema.apiKeys.$inferSelect,
  holders: Awaited<ReturnType<typeof serviceAccountsForKeys>>,
): ApiKey {
  if (row.credentialKind !== "organization") return key;
  const holder = row.serviceAccountId ? holders.get(row.serviceAccountId) : undefined;
  return { ...key, serviceAccount: holder ? { ...holder } : null };
}
