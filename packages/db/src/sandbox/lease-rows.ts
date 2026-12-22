import { SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS } from "@opengeni/config";
import {
  OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD,
  SANDBOX_PROVIDER_INSTANCE_ID_FIELDS_BY_BACKEND,
  type SandboxBackend,
  type SandboxProviderContinuityRecovery,
  omitInlineWorkspaceArchiveWhenObjectRefPresent,
  parseWorkspaceArchiveDescriptor,
  parseWorkspaceArchiveObjectRef,
  workspaceArchivePayloadPresent,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { UUID_PATTERN } from "../column-values";
import { type Database, withWorkspaceRls } from "../database";
import type {
  LeaseRow,
  LeaseSnapshot,
  SandboxArchiveAvailability,
  SandboxArchiveRevision,
  SandboxDrainCaptureFailures,
  SandboxRecoveryState,
  SandboxRestoreStatus,
} from "./lease-types";

/** True when `/workspace` may hold writes that bypassed generation
 * admissions and no capture covers yet: a viewer or interaction attached since
 * the last capture taken with none attached (`untrackedWriterSince`), or a
 * viewer, or a holder that is neither a turn nor a viewer (an interaction
 * controller among them), attached now. Such a box is not proven clean by a
 * complete archive; the capture claim decides exactly. */
export function leaseMayHaveUntrackedWriters(
  lease: Pick<LeaseSnapshot, "refcount" | "turnHolders" | "viewerHolders"> &
    Partial<Pick<LeaseSnapshot, "untrackedWriterSince">>,
): boolean {
  return (
    (lease.untrackedWriterSince ?? null) !== null ||
    lease.viewerHolders > 0 ||
    lease.refcount > lease.turnHolders + lease.viewerHolders
  );
}

export function mapLeaseRow(row: LeaseRow): LeaseSnapshot {
  const workspaceGeneration = Number(row.workspace_generation);
  const archiveGeneration = row.archive_generation === null ? null : Number(row.archive_generation);
  const recovery = recoveryStateFromLeaseRow(row);
  return {
    unobservableCommandDrainIds: row.unobservable_command_drain_ids ?? null,
    id: row.id,
    sandboxGroupId: row.sandbox_group_id,
    liveness: row.liveness,
    refcount: Number(row.refcount),
    turnHolders: Number(row.turn_holders),
    viewerHolders: Number(row.viewer_holders),
    instanceId: row.instance_id,
    backend: row.backend,
    os: row.os,
    image: row.image ?? null,
    rigVersionId: row.rig_version_id ?? null,
    dataPlaneUrl: row.data_plane_url,
    terminalDataPlaneUrl: row.terminal_data_plane_url ?? null,
    controllerDataPlaneUrl: row.controller_data_plane_url ?? null,
    // Defensive coercion: integer returns a number, but coerce regardless so the
    // fence comparison stays exact even if the column type ever drifts to int8.
    leaseEpoch: Number(row.lease_epoch),
    workspaceGeneration,
    archiveGeneration,
    archiveComplete:
      recovery.archive.status === "available" &&
      archiveGeneration !== null &&
      archiveGeneration === workspaceGeneration,
    untrackedWriterSince:
      row.untracked_writer_since === null || row.untracked_writer_since === undefined
        ? null
        : row.untracked_writer_since instanceof Date
          ? row.untracked_writer_since
          : new Date(row.untracked_writer_since),
    computeHandingOffSince: row.compute_handing_off_since
      ? new Date(row.compute_handing_off_since)
      : null,
    archiveCapture:
      row.archive_capture_id === null ||
      row.archive_capture_operation_id === null ||
      row.archive_capture_provider_request_id === null ||
      row.archive_capture_attempt === null ||
      row.archive_capture_generation === null ||
      row.archive_capture_started_at === null ||
      row.archive_capture_deadline_at === null
        ? null
        : {
            id: row.archive_capture_id,
            operationId: row.archive_capture_operation_id,
            providerRequestId: row.archive_capture_provider_request_id,
            providerReplaySafe: row.archive_capture_provider_replay_safe,
            takeoverSafe: row.archive_capture_takeover_safe,
            attempt: Number(row.archive_capture_attempt),
            workspaceGeneration: Number(row.archive_capture_generation),
            startedAt:
              row.archive_capture_started_at instanceof Date
                ? row.archive_capture_started_at
                : new Date(row.archive_capture_started_at),
            deadlineAt:
              row.archive_capture_deadline_at instanceof Date
                ? row.archive_capture_deadline_at
                : new Date(row.archive_capture_deadline_at),
            publishedAt:
              row.archive_capture_published_at === null
                ? null
                : row.archive_capture_published_at instanceof Date
                  ? row.archive_capture_published_at
                  : new Date(row.archive_capture_published_at),
          },
    drainCaptureFailures: drainCaptureFailuresFromLeaseRow(row),
    reaperHold:
      row.reaper_hold_id === null ||
      row.reaper_hold_until === null ||
      row.reaper_hold_reason === null
        ? null
        : {
            id: row.reaper_hold_id,
            until:
              row.reaper_hold_until instanceof Date
                ? row.reaper_hold_until
                : new Date(row.reaper_hold_until),
            reason: row.reaper_hold_reason,
          },
    resumeBackendId: row.resume_backend_id,
    resumeState: row.resume_state,
    recovery,
    providerCreateAttempt: row.provider_create_attempt ?? null,
    providerCreatedAt:
      row.provider_created_at === null
        ? null
        : row.provider_created_at instanceof Date
          ? row.provider_created_at
          : new Date(row.provider_created_at),
    providerDeadlineAt:
      row.provider_deadline_at === null
        ? null
        : row.provider_deadline_at instanceof Date
          ? row.provider_deadline_at
          : new Date(row.provider_deadline_at),
    rotationRequestedAt:
      row.rotation_requested_at === null
        ? null
        : row.rotation_requested_at instanceof Date
          ? row.rotation_requested_at
          : new Date(row.rotation_requested_at),
    rotationReason: row.rotation_reason,
    groupEndRequestedAt:
      row.group_end_requested_at == null ? null : new Date(row.group_end_requested_at),
    currentCheckpointArtifactId: row.current_checkpoint_artifact_id,
    previousCheckpointArtifactId: row.previous_checkpoint_artifact_id,
    expiresAt: row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at),
  };
}

function drainCaptureFailuresFromLeaseRow(row: LeaseRow): SandboxDrainCaptureFailures {
  const count = Number(row.drain_capture_failures ?? 0);
  if (
    row.drain_capture_failure_epoch === null ||
    row.drain_capture_failure_epoch === undefined ||
    Number(row.drain_capture_failure_epoch) !== Number(row.lease_epoch) ||
    !Number.isSafeInteger(count) ||
    count <= 0
  ) {
    return { count: 0, firstFailedAt: null, lastFailedAt: null };
  }
  const date = (value: Date | string | null | undefined) =>
    value === null || value === undefined ? null : value instanceof Date ? value : new Date(value);
  return {
    count,
    firstFailedAt: date(row.drain_capture_first_failed_at),
    lastFailedAt: date(row.drain_capture_last_failed_at),
  };
}

export function hasResumableLeaseInstance(row: LeaseRow): boolean {
  const envelope =
    row.resume_state && typeof row.resume_state === "object" ? row.resume_state : undefined;
  const declared = envelope?.[OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD];
  // The lease column is authoritative. Merely finding an address is
  // insufficient: a stale envelope for a predecessor must never make the
  // current drain re-armable.
  const state =
    envelope?.sessionState && typeof envelope.sessionState === "object"
      ? (envelope.sessionState as Record<string, unknown>)
      : envelope;
  const providerState = state?.providerState;
  if (!providerState || typeof providerState !== "object" || Array.isArray(providerState)) {
    return typeof declared === "string" && declared.length > 0 && declared === row.instance_id;
  }
  const record = providerState as Record<string, unknown>;
  const fields = SANDBOX_PROVIDER_INSTANCE_ID_FIELDS_BY_BACKEND[row.backend as SandboxBackend];
  if (!fields) return false;
  const legacyIdentities = fields.flatMap((field) => {
    const value = record[field];
    return typeof value === "string" && value.length > 0 ? [value] : [];
  });
  if (typeof declared === "string" && declared.length > 0) {
    return (
      declared === row.instance_id &&
      legacyIdentities.every((identity) => identity === row.instance_id)
    );
  }
  return (
    legacyIdentities.length > 0 &&
    legacyIdentities.every((identity) => identity === row.instance_id)
  );
}

export function leaseBackendRequiresResumableInstance(row: LeaseRow): boolean {
  const fields = SANDBOX_PROVIDER_INSTANCE_ID_FIELDS_BY_BACKEND[row.backend as SandboxBackend];
  // Fail closed for an unknown/new provider until its exact address contract is
  // registered. `none` is intentionally the sole providerless backend today.
  return fields === undefined || fields.length > 0;
}

export function hasRearmableWorkspace(row: LeaseRow): boolean {
  // Pre-recovery envelopes retain their existing provider-identity checks.
  // Once readiness is recorded, an address alone cannot override that state:
  // a creator may have died after attribution but before workspace verification.
  if (row.resume_state?.opengeniRecovery === undefined) return true;
  const recovery = recoveryStateFromLeaseRow(row);
  return (
    recovery.provider.status === "exists" &&
    recovery.provider.instanceId === row.instance_id &&
    recovery.workspace.status === "ready" &&
    (recovery.restore.status === "not_required" || recovery.restore.status === "ready")
  );
}

export function archiveCaptureRemainingMs(
  row: Pick<LeaseRow, "archive_capture_remaining_ms">,
): number | null {
  if (row.archive_capture_remaining_ms === null || row.archive_capture_remaining_ms === undefined) {
    return null;
  }
  const remainingMs = Number(row.archive_capture_remaining_ms);
  return Number.isSafeInteger(remainingMs) &&
    remainingMs >= 0 &&
    remainingMs <= SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS
    ? remainingMs
    : null;
}

export function providerlessLeaseBackendPredicateSql() {
  const providerlessBackends = Object.entries(SANDBOX_PROVIDER_INSTANCE_ID_FIELDS_BY_BACKEND)
    .filter(([, fields]) => fields.length === 0)
    .map(([backend]) => backend);
  if (providerlessBackends.length === 0) return sql`false`;
  return sql`backend in (${sql.join(
    providerlessBackends.map((backend) => sql`${backend}`),
    sql`, `,
  )})`;
}

function legacyLeaseProviderIdentityPredicateSql(predicate: "matches" | "conflicts") {
  const providerState = sql`case
    when pg_catalog.jsonb_typeof(coalesce(
      resume_state #> '{sessionState,providerState}',
      resume_state #> '{providerState}'
    )) = 'object'
    then coalesce(
      resume_state #> '{sessionState,providerState}',
      resume_state #> '{providerState}'
    )
    else '{}'::jsonb
  end`;
  const comparison = predicate === "matches" ? sql`=` : sql`<>`;
  const branches = Object.entries(SANDBOX_PROVIDER_INSTANCE_ID_FIELDS_BY_BACKEND).flatMap(
    ([backend, fields]) =>
      fields.length === 0
        ? []
        : [
            sql`when backend = ${backend} then exists (
        select 1
        from pg_catalog.jsonb_each_text(${providerState}) as provider_identity(key, value)
        where provider_identity.key in (${sql.join(
          fields.map((field) => sql`${field}`),
          sql`, `,
        )})
          and provider_identity.value ${comparison} instance_id
      )`,
          ],
  );
  return sql`case ${sql.join(branches, sql` `)} else false end`;
}

export function legacyLeaseProviderIdentityMatchesSql() {
  return legacyLeaseProviderIdentityPredicateSql("matches");
}

export function legacyLeaseProviderIdentityConflictsSql() {
  return legacyLeaseProviderIdentityPredicateSql("conflicts");
}

export function hasCompleteWorkspaceArchive(row: LeaseRow): boolean {
  const workspaceGeneration = Number(row.workspace_generation);
  const archiveGeneration = row.archive_generation === null ? null : Number(row.archive_generation);
  return (
    recoveryStateFromLeaseRow(row).archive.status === "available" &&
    !currentWorkspaceArchiveWasAbandoned(row) &&
    Number.isSafeInteger(workspaceGeneration) &&
    workspaceGeneration >= 0 &&
    archiveGeneration !== null &&
    Number.isSafeInteger(archiveGeneration) &&
    archiveGeneration === workspaceGeneration
  );
}

/** No filesystem discontinuity: an earlier failed restore can be tried again
 * against the same current archive. Explicit public recovery retains its own
 * immutable selection and consent lifecycle. */
export function canRevalidateCurrentWorkspaceArchive(row: LeaseRow): boolean {
  return row.public_recovery === null && hasCompleteWorkspaceArchive(row);
}

export function parseArchiveRevision(value: unknown): SandboxArchiveRevision | null {
  return parseWorkspaceArchiveDescriptor(value);
}

export function recoveryStateFromLeaseRow(row: LeaseRow): SandboxRecoveryState {
  const resume =
    row.resume_state && typeof row.resume_state === "object" ? row.resume_state : undefined;
  const sessionState =
    resume?.sessionState && typeof resume.sessionState === "object"
      ? (resume.sessionState as Record<string, unknown>)
      : undefined;
  const currentArchivePresent = workspaceArchivePayloadPresent(sessionState);
  const previousArchivePresent =
    (typeof sessionState?.workspaceArchivePrev === "string" &&
      sessionState.workspaceArchivePrev.length > 0) ||
    parseWorkspaceArchiveObjectRef(sessionState?.workspaceArchivePrevRef) !== null;
  const current = parseArchiveRevision(sessionState?.workspaceArchiveMeta);
  const previous = parseArchiveRevision(sessionState?.workspaceArchivePrevMeta);
  const archiveStatus: SandboxArchiveAvailability = currentArchivePresent
    ? current
      ? "available"
      : "unverified"
    : previousArchivePresent
      ? "unverified"
      : "none";

  const explicit =
    resume?.opengeniRecovery && typeof resume.opengeniRecovery === "object"
      ? (resume.opengeniRecovery as Partial<SandboxRecoveryState>)
      : undefined;
  const providerInput = explicit?.provider;
  const restoreInput = explicit?.restore;
  const workspaceInput = explicit?.workspace;
  const lateCaptureInput = explicit?.lateArchiveCapture;
  const continuityInput = explicit?.continuity;
  const providerStatus = providerInput?.status;
  const provider: SandboxRecoveryState["provider"] = {
    status:
      providerStatus === "not_created" ||
      providerStatus === "creating" ||
      providerStatus === "exists" ||
      providerStatus === "missing" ||
      providerStatus === "unknown"
        ? providerStatus
        : row.liveness === "warming"
          ? "creating"
          : row.instance_id
            ? "unknown"
            : "not_created",
    instanceId:
      typeof providerInput?.instanceId === "string" || providerInput?.instanceId === null
        ? providerInput.instanceId
        : row.instance_id,
    observedAt:
      typeof providerInput?.observedAt === "string" || providerInput?.observedAt === null
        ? providerInput.observedAt
        : null,
    ...(typeof providerInput?.diagnostic === "string"
      ? { diagnostic: providerInput.diagnostic }
      : {}),
  };
  const restoreStatus = restoreInput?.status;
  const restore: SandboxRecoveryState["restore"] = {
    status:
      restoreStatus === "not_required" ||
      restoreStatus === "pending" ||
      restoreStatus === "restoring" ||
      restoreStatus === "verifying" ||
      restoreStatus === "ready" ||
      restoreStatus === "degraded" ||
      restoreStatus === "unrecoverable"
        ? restoreStatus
        : row.liveness === "cold" && archiveStatus === "available"
          ? "pending"
          : row.liveness === "cold" && archiveStatus === "unverified"
            ? "degraded"
            : "not_required",
    rematerializationId:
      typeof restoreInput?.rematerializationId === "string"
        ? restoreInput.rematerializationId
        : null,
    selectedRevision:
      typeof restoreInput?.selectedRevision === "string" ? restoreInput.selectedRevision : null,
    startedAt: typeof restoreInput?.startedAt === "string" ? restoreInput.startedAt : null,
    completedAt: typeof restoreInput?.completedAt === "string" ? restoreInput.completedAt : null,
    ...(typeof restoreInput?.failureCode === "string"
      ? { failureCode: restoreInput.failureCode }
      : {}),
    ...(typeof restoreInput?.retryable === "boolean" ? { retryable: restoreInput.retryable } : {}),
  };
  const workspaceStatus = workspaceInput?.status;
  const workspace: SandboxRecoveryState["workspace"] = {
    status:
      workspaceStatus === "unknown" ||
      workspaceStatus === "not_ready" ||
      workspaceStatus === "ready" ||
      workspaceStatus === "degraded" ||
      workspaceStatus === "unrecoverable"
        ? workspaceStatus
        : row.liveness === "cold" && archiveStatus === "available"
          ? "not_ready"
          : row.liveness === "cold" && archiveStatus === "unverified"
            ? "degraded"
            : "unknown",
    verifiedRevision:
      typeof workspaceInput?.verifiedRevision === "string" ? workspaceInput.verifiedRevision : null,
    verifiedAt: typeof workspaceInput?.verifiedAt === "string" ? workspaceInput.verifiedAt : null,
  };
  const lateArchiveCapture =
    lateCaptureInput?.version === 1 &&
    typeof lateCaptureInput.captureId === "string" &&
    typeof lateCaptureInput.providerRequestId === "string" &&
    typeof lateCaptureInput.sourceLeaseId === "string" &&
    Number.isSafeInteger(lateCaptureInput.sourceLeaseEpoch) &&
    lateCaptureInput.sourceLeaseEpoch >= 0 &&
    typeof lateCaptureInput.sourceInstanceId === "string" &&
    lateCaptureInput.sourceInstanceId.length > 0 &&
    Number.isSafeInteger(lateCaptureInput.sourceWorkspaceGeneration) &&
    lateCaptureInput.sourceWorkspaceGeneration >= 0 &&
    typeof lateCaptureInput.recordedAt === "string"
      ? {
          version: 1 as const,
          captureId: lateCaptureInput.captureId,
          providerRequestId: lateCaptureInput.providerRequestId,
          sourceLeaseId: lateCaptureInput.sourceLeaseId,
          sourceLeaseEpoch: lateCaptureInput.sourceLeaseEpoch,
          sourceInstanceId: lateCaptureInput.sourceInstanceId,
          sourceWorkspaceGeneration: lateCaptureInput.sourceWorkspaceGeneration,
          recordedAt: lateCaptureInput.recordedAt,
        }
      : null;
  const continuity =
    continuityInput?.version === 1 &&
    continuityInput.backend === "docker" &&
    continuityInput.kind === "docker_workspace" &&
    typeof continuityInput.sourceInstanceId === "string" &&
    continuityInput.sourceInstanceId.length > 0 &&
    typeof continuityInput.continuityKey === "string" &&
    continuityInput.continuityKey.startsWith("/") &&
    continuityInput.continuityKey.length <= 4096
      ? {
          version: 1 as const,
          backend: "docker" as const,
          kind: "docker_workspace" as const,
          sourceInstanceId: continuityInput.sourceInstanceId,
          continuityKey: continuityInput.continuityKey,
        }
      : null;
  return {
    provider,
    archive: { status: archiveStatus, current, previous },
    restore,
    workspace,
    ...(continuity ? { continuity } : {}),
    ...(lateArchiveCapture ? { lateArchiveCapture } : {}),
  };
}

export function resumeStateWithRecovery(
  resumeState: Record<string, unknown> | null,
  recovery: SandboxRecoveryState,
): Record<string, unknown> {
  return { ...(resumeState ?? {}), opengeniRecovery: recovery };
}

const WORKSPACE_ARCHIVE_SESSION_KEYS = [
  "workspaceArchive",
  "workspaceArchiveMeta",
  "workspaceArchiveRef",
  "workspaceArchivePrev",
  "workspaceArchivePrevMeta",
  "workspaceArchivePrevRef",
  "workspaceArchiveAt",
] as const;

/** A pending system decision to continue a definitively lost managed sandbox on
 * a new EMPTY workspace. It lives on the lease so every cold/warming rebuild of
 * resume_state carries it until the exact empty publication verifies it. */
export const FRESH_WORKSPACE_RECOVERY_KEY = "opengeniFreshWorkspaceRecovery";

export type FreshWorkspaceRecoveryMarker = {
  version: 1;
  operationId: string;
  sessionId: string;
  status: "accepted" | "verified";
  authorizedAt: string;
  verifiedAt?: string;
  source?: "explicit";
  /** Retained for forensics, never an implicit recovery source after reset. */
  abandonedRevision?: string;
};

export function freshWorkspaceRecoveryMarker(
  resumeState: Record<string, unknown> | null | undefined,
): FreshWorkspaceRecoveryMarker | null {
  const value = resumeState?.[FRESH_WORKSPACE_RECOVERY_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const marker = value as Record<string, unknown>;
  return marker.version === 1 &&
    typeof marker.operationId === "string" &&
    UUID_PATTERN.test(marker.operationId) &&
    typeof marker.sessionId === "string" &&
    (marker.status === "accepted" || marker.status === "verified") &&
    typeof marker.authorizedAt === "string"
    ? (marker as FreshWorkspaceRecoveryMarker)
    : null;
}

export function pendingFreshWorkspaceRecovery(
  resumeState: Record<string, unknown> | null | undefined,
): FreshWorkspaceRecoveryMarker | null {
  const marker = freshWorkspaceRecoveryMarker(resumeState);
  return marker?.status === "accepted" ? marker : null;
}

function retainedFreshWorkspaceRecovery(
  resumeState: Record<string, unknown> | null | undefined,
): FreshWorkspaceRecoveryMarker | null {
  const marker = freshWorkspaceRecoveryMarker(resumeState);
  return marker?.status === "accepted" || marker?.abandonedRevision ? marker : null;
}

export function currentWorkspaceArchiveWasAbandoned(row: LeaseRow): boolean {
  const revision = freshWorkspaceRecoveryMarker(row.resume_state)?.abandonedRevision;
  return (
    typeof revision === "string" &&
    revision === recoveryStateFromLeaseRow(row).archive.current?.revision
  );
}

/** Durable evidence that the exact provider object of this lease lineage was
 * definitively lost. Only the two loss transitions write it (the reaper's
 * missing-before-capture cold commit and an exact warm-instance NOT_FOUND);
 * replacement failures carry it forward but never create it, and a verified
 * warm publication ends the lineage. */
export const PROVIDER_LOSS_KEY = "opengeniProviderLoss";

export const PROVIDER_NOT_FOUND_BEFORE_CAPTURE = "provider_not_found_before_workspace_capture";

/** A failed or reset replacement box: not evidence about the lost workspace. */
export const REPLACEMENT_FAILED_DIAGNOSTIC = "replacement_failed";

export type ProviderLossRecord = {
  version: 1;
  source: "drain_probe" | "warm_resume" | "continuity_restore";
  leaseId: string;
  lostEpoch: number;
  instanceId: string | null;
  workspaceGeneration: number;
  observedAt: string;
  /** The lost object's recorded hard provider deadline, when known. */
  providerDeadlineAt: string | null;
  /** Backend-specific proof that the lost object, and with it every copy of
   * the workspace that only it held, no longer exists anywhere. A NotFound on
   * its own is an observation, not proof: without this (or Modal's hard
   * lifetime, or the compute control plane's own answer) the loss may at most
   * restore a checkpoint, never continue on an empty workspace. */
  deathProof?: ProviderDeathProof;
  /** The drain stopped the box itself after its saves kept failing (it did
   * not vanish). The people in the chat were told when it stopped, so the
   * later restore of the save made at `unsavedSince` does not announce the
   * loss a second time. */
  captureAbandoned?: true;
  /** With `captureAbandoned`: the time of the last good save the stop notice
   * named, or null when there was none. Absent on records that predate it. */
  unsavedSince?: string | null;
};

type ProviderDeathProof = {
  /** `workspace_absent`: the same Docker daemon reports the exact container
   * gone and its owned host workspace directory no longer exists.
   * `provider_lifetime`: the provider ends every box within a known bound,
   * so none can still be running after `provenAt`. */
  kind: "workspace_absent" | "provider_lifetime";
  provenAt: string;
};

function parsedProviderDeathProof(value: unknown): ProviderDeathProof | null | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const proof = value as Record<string, unknown>;
  return (proof.kind === "workspace_absent" || proof.kind === "provider_lifetime") &&
    typeof proof.provenAt === "string" &&
    Number.isFinite(Date.parse(proof.provenAt))
    ? { kind: proof.kind, provenAt: proof.provenAt }
    : null;
}

export function providerLossRecord(
  resumeState: Record<string, unknown> | null | undefined,
): ProviderLossRecord | null {
  const value = resumeState?.[PROVIDER_LOSS_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return record.version === 1 &&
    (record.source === "drain_probe" ||
      record.source === "warm_resume" ||
      record.source === "continuity_restore") &&
    typeof record.leaseId === "string" &&
    typeof record.lostEpoch === "number" &&
    Number.isSafeInteger(record.lostEpoch) &&
    (typeof record.instanceId === "string" || record.instanceId === null) &&
    typeof record.workspaceGeneration === "number" &&
    Number.isSafeInteger(record.workspaceGeneration) &&
    typeof record.observedAt === "string" &&
    Number.isFinite(Date.parse(record.observedAt)) &&
    (record.providerDeadlineAt === null ||
      (typeof record.providerDeadlineAt === "string" &&
        Number.isFinite(Date.parse(record.providerDeadlineAt)))) &&
    parsedProviderDeathProof(record.deathProof) !== null
    ? (record as ProviderLossRecord)
    : null;
}

export function timestampIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/** The loss record a definitive loss transition commits for `row`. */
export function providerLossRecordForLostRow(
  row: LeaseRow,
  source: ProviderLossRecord["source"],
  observedAt: string,
  /** The provider's bound on how long any box can still run after this
   * observation (its hard lifetime, or the renewable TTL nobody renews any
   * more), when it has one. */
  providerMaxRemainingLifetimeMs?: number | null,
): ProviderLossRecord {
  const lifetimeEndsAt =
    typeof providerMaxRemainingLifetimeMs === "number" &&
    Number.isSafeInteger(providerMaxRemainingLifetimeMs) &&
    providerMaxRemainingLifetimeMs >= 0
      ? Date.parse(observedAt) + providerMaxRemainingLifetimeMs + PROVIDER_CREATE_DEADLINE_GRACE_MS
      : null;
  return {
    version: 1,
    source,
    leaseId: row.id,
    lostEpoch: Number(row.lease_epoch),
    instanceId: row.instance_id,
    workspaceGeneration: Number(row.workspace_generation),
    observedAt,
    providerDeadlineAt: timestampIso(row.provider_deadline_at),
    ...(lifetimeEndsAt !== null && Number.isFinite(lifetimeEndsAt)
      ? {
          deathProof: {
            kind: "provider_lifetime" as const,
            provenAt: new Date(lifetimeEndsAt).toISOString(),
          },
        }
      : {}),
  };
}

/** The carried loss record with `workspace_absent` proof added, minting the
 * record when an older loss transition never wrote one. Never moves a record
 * to another lease or workspace generation. */
export function providerLossRecordWithWorkspaceAbsent(
  row: LeaseRow,
  provenAt: string,
): ProviderLossRecord {
  const carried = providerLossRecord(row.resume_state);
  const base =
    carried &&
    carried.leaseId === row.id &&
    carried.workspaceGeneration === Number(row.workspace_generation)
      ? carried
      : providerLossRecordForLostRow(row, "continuity_restore", provenAt);
  return { ...base, deathProof: { kind: "workspace_absent", provenAt } };
}

export function resumeStateWithPreservedArchives(
  resumeState: Record<string, unknown> | null,
  archiveSource: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const preserved = resumeStateWithPreservedArchiveFields(resumeState, archiveSource);
  // A pending empty-workspace decision and the loss evidence behind it are not
  // archive truth, so they survive even when the lost lease had no archive.
  const fresh = retainedFreshWorkspaceRecovery(archiveSource);
  const loss = providerLossRecord(archiveSource);
  const retry = archiveSource?.opengeniWorkspaceRecoveryRequest;
  if (!fresh && !loss && !retry) return preserved;
  return {
    ...(preserved ?? {}),
    ...(fresh ? { [FRESH_WORKSPACE_RECOVERY_KEY]: fresh } : {}),
    ...(loss ? { [PROVIDER_LOSS_KEY]: loss } : {}),
    // Preserve the accepted operation across provider envelopes so a client
    // whose POST response was lost can reconcile the verified result by ID.
    ...(retry ? { opengeniWorkspaceRecoveryRequest: retry } : {}),
  };
}

function resumeStateWithPreservedArchiveFields(
  resumeState: Record<string, unknown> | null,
  archiveSource: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const sourceSession =
    archiveSource?.sessionState && typeof archiveSource.sessionState === "object"
      ? (archiveSource.sessionState as Record<string, unknown>)
      : undefined;
  if (!sourceSession) return resumeState;
  const archiveFields: Record<string, unknown> = {};
  for (const key of WORKSPACE_ARCHIVE_SESSION_KEYS) {
    if (sourceSession[key] !== undefined && sourceSession[key] !== null) {
      archiveFields[key] = sourceSession[key];
    }
  }
  if (Object.keys(archiveFields).length === 0) return resumeState;
  const targetSession =
    resumeState?.sessionState && typeof resumeState.sessionState === "object"
      ? (resumeState.sessionState as Record<string, unknown>)
      : {};
  return {
    ...(resumeState ?? {}),
    ...(typeof archiveSource?.opengeniHistoricalArchiveRecoveryId === "string"
      ? {
          opengeniHistoricalArchiveRecoveryId: archiveSource.opengeniHistoricalArchiveRecoveryId,
        }
      : {}),
    ...(archiveSource?.opengeniAutomaticCheckpointRecovery &&
    typeof archiveSource.opengeniAutomaticCheckpointRecovery === "object"
      ? {
          opengeniAutomaticCheckpointRecovery: archiveSource.opengeniAutomaticCheckpointRecovery,
        }
      : {}),
    ...(resumeState?.backendId === undefined && archiveSource?.backendId !== undefined
      ? { backendId: archiveSource.backendId }
      : {}),
    sessionState: omitInlineWorkspaceArchiveWhenObjectRefPresent({
      ...targetSession,
      ...archiveFields,
    }),
  };
}

export function archiveOnlyResumeState(
  row: LeaseRow,
  recovery: SandboxRecoveryState,
  providerLoss?: ProviderLossRecord,
): Record<string, unknown> {
  const carriedLoss = providerLoss ?? providerLossRecord(row.resume_state);
  const current =
    row.resume_state && typeof row.resume_state === "object" ? row.resume_state : undefined;
  const currentSession =
    current?.sessionState && typeof current.sessionState === "object"
      ? (current.sessionState as Record<string, unknown>)
      : undefined;
  const sessionState: Record<string, unknown> = {};
  for (const key of WORKSPACE_ARCHIVE_SESSION_KEYS) {
    if (currentSession?.[key] !== undefined && currentSession[key] !== null) {
      sessionState[key] = currentSession[key];
    }
  }
  const durableSession =
    Object.keys(sessionState).length > 0
      ? omitInlineWorkspaceArchiveWhenObjectRefPresent(sessionState)
      : sessionState;
  return {
    backendId:
      typeof current?.backendId === "string"
        ? current.backendId
        : (row.resume_backend_id ?? row.backend),
    ...(Object.keys(durableSession).length > 0 ? { sessionState: durableSession } : {}),
    ...(typeof current?.opengeniHistoricalArchiveRecoveryId === "string"
      ? {
          opengeniHistoricalArchiveRecoveryId: current.opengeniHistoricalArchiveRecoveryId,
        }
      : {}),
    ...(current?.opengeniAutomaticCheckpointRecovery &&
    typeof current.opengeniAutomaticCheckpointRecovery === "object"
      ? {
          opengeniAutomaticCheckpointRecovery: current.opengeniAutomaticCheckpointRecovery,
        }
      : {}),
    ...(retainedFreshWorkspaceRecovery(current)
      ? { [FRESH_WORKSPACE_RECOVERY_KEY]: retainedFreshWorkspaceRecovery(current) }
      : {}),
    ...(current?.opengeniWorkspaceRecoveryRequest
      ? { opengeniWorkspaceRecoveryRequest: current.opengeniWorkspaceRecoveryRequest }
      : {}),
    ...(carriedLoss ? { [PROVIDER_LOSS_KEY]: carriedLoss } : {}),
    opengeniRecovery: recovery,
  };
}

/** The cold envelope of a WARMING lease whose creator died before any provider
 * instance was recorded. The global reaper's SQL routine
 * opengeni_private.warming_reset_resume_state_v2 implements the same rules;
 * keep the two identical. The selected archive (inline or object reference)
 * and every recovery marker survive. A lease that recorded a published archive
 * generation but lost its archive pointer fails closed as unrecoverable, so the
 * next turn is blocked visibly instead of starting on an empty workspace. Only
 * a lease that never had an archive or recovery state resets to null. */
export function warmingResetResumeState(
  row: LeaseRow,
  resetAt: string,
): Record<string, unknown> | null {
  const current = recoveryStateFromLeaseRow(row);
  const hasArchive = current.archive.status !== "none";
  if (
    !hasArchive &&
    // An authorized empty-workspace continuation keeps its decision (and its
    // blocked lost-workspace truth) when no archive exists.
    pendingFreshWorkspaceRecovery(row.resume_state) === null &&
    providerLossRecord(row.resume_state) === null &&
    row.archive_generation === null
  ) {
    return null;
  }
  const restoreStatus: SandboxRestoreStatus = hasCompleteWorkspaceArchive(row)
    ? "pending"
    : hasArchive
      ? "degraded"
      : "unrecoverable";
  return archiveOnlyResumeState(row, {
    provider: { status: "not_created", instanceId: null, observedAt: resetAt },
    archive: current.archive,
    restore: {
      status: restoreStatus,
      rematerializationId: null,
      selectedRevision: current.archive.current?.revision ?? null,
      startedAt: null,
      completedAt: resetAt,
      ...(restoreStatus === "degraded"
        ? {
            failureCode:
              current.archive.status === "available"
                ? "archive_generation_mismatch"
                : "archive_unverified",
            retryable: false,
          }
        : restoreStatus === "unrecoverable"
          ? { failureCode: "archive_unavailable", retryable: false }
          : {}),
    },
    workspace: {
      status:
        restoreStatus === "pending"
          ? "not_ready"
          : restoreStatus === "degraded"
            ? "degraded"
            : "unrecoverable",
      verifiedRevision: null,
      verifiedAt: null,
    },
  });
}

function providerStateFromLeaseResumeState(row: LeaseRow): Record<string, unknown> | null {
  const resume = row.resume_state;
  if (!resume || typeof resume !== "object") return null;
  const sessionState =
    resume.sessionState && typeof resume.sessionState === "object"
      ? (resume.sessionState as Record<string, unknown>)
      : resume;
  const providerState = sessionState.providerState;
  return providerState && typeof providerState === "object" && !Array.isArray(providerState)
    ? (providerState as Record<string, unknown>)
    : null;
}

/** Docker's container is disposable; its owned host workspace is the durable
 * provider resource. The SDK is configured without local snapshots, so an
 * elected owner can restart a missing container on this exact path without
 * restoring older bytes over it. Every predicate is intentionally explicit. */
export function dockerContinuityRecoveryFromLeaseRow(
  row: LeaseRow,
  sourceInstanceId: string | null,
): SandboxProviderContinuityRecovery | null {
  if (
    (row.resume_backend_id ?? row.backend) !== "docker" ||
    !sourceInstanceId ||
    !row.resume_state
  ) {
    return null;
  }
  const providerState = providerStateFromLeaseResumeState(row);
  const declared = row.resume_state[OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD];
  const containerId = providerState?.containerId;
  const workspaceRootPath = providerState?.workspaceRootPath;
  if (
    (declared !== undefined && declared !== sourceInstanceId) ||
    containerId !== sourceInstanceId ||
    typeof workspaceRootPath !== "string" ||
    !workspaceRootPath.startsWith("/") ||
    workspaceRootPath.length > 4096 ||
    workspaceRootPath.includes("\0") ||
    providerState?.workspaceRootOwned !== true ||
    (providerState.snapshot !== null && providerState.snapshot !== undefined)
  ) {
    return null;
  }
  return {
    version: 1,
    backend: "docker",
    kind: "docker_workspace",
    sourceInstanceId,
    continuityKey: workspaceRootPath,
  };
}

export function continuityRecoveryFromLeaseRow(
  row: LeaseRow,
): SandboxProviderContinuityRecovery | null {
  const current = recoveryStateFromLeaseRow(row).continuity;
  const derived = dockerContinuityRecoveryFromLeaseRow(
    row,
    row.instance_id ?? current?.sourceInstanceId ?? null,
  );
  return derived && (!current || continuityRecoveryEquals(current, derived, false))
    ? derived
    : null;
}

export function continuityRecoveryEquals(
  left: SandboxProviderContinuityRecovery | null | undefined,
  right: SandboxProviderContinuityRecovery | null | undefined,
  compareSourceInstance = true,
): boolean {
  return Boolean(
    left &&
    right &&
    left.version === right.version &&
    left.backend === right.backend &&
    left.kind === right.kind &&
    (!compareSourceInstance || left.sourceInstanceId === right.sourceInstanceId) &&
    left.continuityKey === right.continuityKey,
  );
}

export function recoveryResumeState(
  row: LeaseRow,
  recovery: SandboxRecoveryState,
  providerLoss?: ProviderLossRecord,
): Record<string, unknown> {
  return recovery.continuity
    ? {
        ...resumeStateWithRecovery(row.resume_state, recovery),
        ...(providerLoss ? { [PROVIDER_LOSS_KEY]: providerLoss } : {}),
      }
    : archiveOnlyResumeState(row, recovery, providerLoss);
}

export function archiveProjectionFromResumeState(
  resumeState: Record<string, unknown> | null,
): SandboxRecoveryState["archive"] {
  const sessionState =
    resumeState?.sessionState && typeof resumeState.sessionState === "object"
      ? (resumeState.sessionState as Record<string, unknown>)
      : undefined;
  const currentPresent = workspaceArchivePayloadPresent(sessionState);
  const previousPresent =
    (typeof sessionState?.workspaceArchivePrev === "string" &&
      sessionState.workspaceArchivePrev.length > 0) ||
    parseWorkspaceArchiveObjectRef(sessionState?.workspaceArchivePrevRef) !== null;
  const current = parseArchiveRevision(sessionState?.workspaceArchiveMeta);
  const previous = parseArchiveRevision(sessionState?.workspaceArchivePrevMeta);
  return {
    status: currentPresent
      ? current
        ? "available"
        : "unverified"
      : previousPresent
        ? "unverified"
        : "none",
    current,
    previous,
  };
}

/**
 * Fence first lease materialization against control-plane mutations that must
 * prove the sandbox group has no holders. The lease-row lock remains the
 * canonical holder lock once the row exists; this advisory lock covers only
 * the otherwise-unlockable absent-row window.
 */
export async function lockSandboxLeaseAdmission(
  tx: Database,
  workspaceId: string,
  sandboxGroupId: string,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(
      ${`sandbox-lease-admission:${workspaceId}:${sandboxGroupId}`}, 0
    ))`,
  );
}

/** A recorded deadline is stamped from the create call's start; the provider
 * object may come up to the warming budget later. */
export const PROVIDER_CREATE_DEADLINE_GRACE_MS = 60 * 60_000;

// Canonical production turn holders carry the exact UUID attempt identity.
// Their in-memory timer is never authority by itself: the attempt and turn must
// still form the current active-writer chain. The non-UUID branch exists only
// for old synthetic fixtures/legacy diagnostic rows; runtime construction uses
// `turn-attempt:<uuid>` exclusively, and migration 0138 removes canonical
// orphan rows during the maintenance cutover.
export const LIVE_CANONICAL_TURN_HOLDER_PREDICATE = sql`
  (
    holder.kind <> 'turn'
    or holder.holder_id !~* '^turn-attempt:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    or exists (
      select 1
      from session_turn_attempts attempt
      join session_turns turn
        on turn.account_id = attempt.account_id
       and turn.workspace_id = attempt.workspace_id
       and turn.session_id = attempt.session_id
       and turn.id = attempt.turn_id
       and turn.execution_generation = attempt.execution_generation
       and turn.active_attempt_id = attempt.id
      where holder.holder_id = ('turn-attempt:' || attempt.id::text)
        and attempt.account_id = holder.account_id
        and attempt.workspace_id = holder.workspace_id
        and attempt.session_id = holder.subject_id
        and attempt.state in ('claimed', 'running')
    )
  )
`;

/** A viewer's reported interaction age, made safe for SQL: a finite,
 * non-negative whole number of milliseconds, at most 30 days. Anything else
 * (an older client, a malformed value) records nothing, so the reaper falls
 * back to the attach time and session activity. */
export function normalizeViewerInteractionAgeMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.min(Math.floor(value), 30 * 24 * 60 * 60 * 1000);
}

// §4.9 — non-locking snapshot for the API handshake & health.
export async function readLease(
  db: Database,
  workspaceId: string,
  sandboxGroupId: string,
): Promise<LeaseSnapshot | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb.execute<LeaseRow>(sql`
      select * from sandbox_leases
      where workspace_id = ${workspaceId} and sandbox_group_id = ${sandboxGroupId}
      limit 1
    `);
    return rows[0] ? mapLeaseRow(rows[0]) : null;
  });
}
