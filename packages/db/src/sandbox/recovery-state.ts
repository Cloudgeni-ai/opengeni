import { SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS } from "@opengeni/config";
import {
  SandboxCheckpointSelection,
  type SandboxFreshWorkspaceReason,
  type SandboxRecoveryProjection,
  SandboxRecoverySelection,
  decodeNativeSnapshotRef,
} from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../schema";
import { decodeCanonicalBase64 } from "../column-values";
import { type Database, rawRows, setSubjectRlsContext } from "../database";
import { transactionNow } from "../transaction-clock";
import { namedSubjectHasLiveWorkspaceAuthority } from "../workspaces/authority";
import {
  PROVIDER_CREATE_DEADLINE_GRACE_MS,
  type ProviderLossRecord,
  canRevalidateCurrentWorkspaceArchive,
  currentWorkspaceArchiveWasAbandoned,
  freshWorkspaceRecoveryMarker,
  hasCompleteWorkspaceArchive,
  parseArchiveRevision,
  pendingFreshWorkspaceRecovery,
  recoveryStateFromLeaseRow,
} from "./lease-rows";
import type {
  LeaseRow,
  LeaseSnapshot,
  SandboxNativeSnapshotRevision,
  SandboxRecoveryState,
} from "./lease-types";
import {
  type PortableHydration,
  portableSelection,
  portableSelectionId,
} from "./portable-selection";
import {
  automaticCheckpointMarker,
  freshWorkspaceAuthorizationTx,
  providerLossEvidenceTx,
  recoveryTargetForSession,
  sandboxGroupMembersTx,
  withCompleteSandboxGroupScope,
} from "./recovery-evidence";
import { hasPendingSessionAttemptQuiescenceTx } from "./workspace-mutation-authority";

export type SandboxCheckpointRestoreArtifact = {
  id: string;
  providerBackend: string;
  providerBindingKey: string;
  providerBinding: Record<string, unknown>;
  objectKind: "modal_filesystem_snapshot" | "modal_directory_snapshot";
  objectId: string;
  descriptorRevision: string;
};

export type BeginSandboxRematerializationResult =
  | {
      status: "started";
      lease: LeaseSnapshot;
      /** Hydration input only. Never serialize this as the lease's managed archive. */
      portableCopy?: PortableHydration;
      /** Null is the explicit compatibility path for a verified legacy archive
       * that predates the checkpoint ledger. Newly published native snapshots
       * always carry this exact provider-ownership receipt. */
      checkpointArtifact: SandboxCheckpointRestoreArtifact | null;
    }
  | {
      status: "blocked";
      code:
        | "archive_unavailable"
        | "archive_unverified"
        | "archive_generation_mismatch"
        | "checkpoint_artifact_invalid"
        | "fresh_workspace_pending"
        | "attempt_conflict"
        | "stale_epoch";
      lease: LeaseSnapshot | null;
    };

export function validatedLegacyNativeSnapshotAdoption(
  value:
    | {
        archiveBase64: string;
        descriptor: SandboxNativeSnapshotRevision;
      }
    | null
    | undefined,
): { archiveBase64: string; descriptor: SandboxNativeSnapshotRevision } | null {
  if (!value) return null;
  const bytes = decodeCanonicalBase64(value.archiveBase64);
  if (!bytes) return null;
  const descriptor = parseArchiveRevision(value.descriptor);
  const native = decodeNativeSnapshotRef(bytes);
  if (
    descriptor?.version !== 2 ||
    !native ||
    descriptor.archiveBytes !== bytes.length ||
    descriptor.archiveSha256 !== createHash("sha256").update(bytes).digest("hex") ||
    descriptor.provider !== native.provider ||
    descriptor.snapshotId !== native.snapshotId ||
    descriptor.workspacePersistence !== native.workspacePersistence
  ) {
    return null;
  }
  return { archiveBase64: value.archiveBase64, descriptor };
}

/** Reuse the session control quiescence receipt instead of treating every
 * historical closed attempt without a receipt as an active writer. Caller
 * holds the workspace inference fence, which also serializes new claims. */
export async function hasSandboxGroupAttemptActivityTx(
  tx: Database,
  input: {
    workspaceId: string;
    sandboxGroupId: string;
    idleGraceMs: number;
    writerMode?: "physical" | "containment";
  },
): Promise<boolean> {
  const sessions = await tx.execute<{ id: string; active: boolean }>(sql`
    select session.id, exists(select 1 from session_turn_attempts attempt
      where attempt.workspace_id = session.workspace_id and attempt.session_id = session.id
        and (attempt.state in ('claimed','running') or
          coalesce(attempt.quiesced_at, attempt.closed_at, attempt.updated_at) > now() -
            (${input.idleGraceMs}::bigint * interval '1 millisecond'))) as active
    from sessions session where session.workspace_id = ${input.workspaceId}
      and session.sandbox_group_id = ${input.sandboxGroupId}
  `);
  for (const session of sessions) {
    if (
      session.active ||
      (await hasPendingSessionAttemptQuiescenceTx(tx, {
        workspaceId: input.workspaceId,
        sessionId: session.id,
        writerMode: input.writerMode ?? "physical",
      }))
    )
      return true;
  }
  return false;
}

/** Retry already owns workspace/session/turn locks. Fence the EFFECTIVE route,
 * not a degraded managed home behind an explicitly selected Connected Machine. */
export async function sessionEffectiveSandboxRecoveryBlocked(
  tx: Database,
  session: typeof schema.sessions.$inferSelect,
): Promise<boolean> {
  if (session.activeSandboxId !== null) {
    const [target] = await tx
      .select({ kind: schema.sandboxes.kind })
      .from(schema.sandboxes)
      .where(
        and(
          eq(schema.sandboxes.workspaceId, session.workspaceId),
          eq(schema.sandboxes.id, session.activeSandboxId),
        ),
      )
      .for("share");
    if (target?.kind === "selfhosted") return false;
  }
  const groupId = session.activeSandboxId ?? session.sandboxGroupId;
  const [row] =
    await tx.execute<LeaseRow>(sql`select * from sandbox_leases where workspace_id = ${session.workspaceId}
    and sandbox_group_id = ${groupId} for update`);
  if (!row) return false;
  if ((row.public_recovery as Record<string, unknown> | null)?.status === "accepted") return true;
  if (row.liveness !== "cold") return false;
  if (portableSelectionId(row) !== null)
    return (await portableSelection(tx, row))?.sessionId !== session.id;
  // A failed turn may be explicitly retried into a system recovery lane: the
  // latest verified checkpoint, or a new empty workspace when none survived a
  // definitive loss. Retry itself restores and replays nothing; the next
  // claimed attempt rechecks the lane and group-wide quiescence first.
  const lane = await automaticRecoveryLaneTx(tx, row, session);
  if (lane.kind !== "unavailable") {
    if (lane.state === "authorized") return false;
    const blockers = await sandboxGroupRecoveryBlockersTx(tx, {
      row,
      sessionId: session.id,
      attemptId: null,
    });
    if (!blockers.lease && !blockers.current && !blockers.others) return false;
  }
  const recovery = recoveryStateFromLeaseRow(row);
  // Retrying a current archive is non-destructive revalidation, not consent to
  // lose newer files. An old loader/configuration failure must not strand the
  // conversation before the next cold election can run today's verifier.
  if (canRevalidateCurrentWorkspaceArchive(row)) return false;
  return (
    recovery.restore.status === "unrecoverable" ||
    (recovery.restore.status === "degraded" && recovery.restore.retryable !== true) ||
    (recovery.archive.status === "available" && !hasCompleteWorkspaceArchive(row))
  );
}

export type PublicRecoveryScope = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  subjectId: string;
  /** Core reauthorizes every member under the held tenancy/control fence.
   * Absent callback never grants group-wide data-loss consent. */
  canControlMember?: (tx: Database, sessionId: string) => Promise<boolean>;
};

export async function currentWorkspaceRecoveryProjection(
  tx: Database,
  input: PublicRecoveryScope,
  row: LeaseRow,
  session: typeof schema.sessions.$inferSelect,
  operator = false,
): Promise<SandboxRecoveryProjection | null> {
  const recovery = recoveryStateFromLeaseRow(row);
  const failed =
    recovery.restore.status === "unrecoverable" || recovery.restore.status === "degraded";
  const fresh = freshWorkspaceRecoveryMarker(row.resume_state);
  const retryMarker = row.resume_state?.opengeniWorkspaceRecoveryRequest as
    | { operationId?: string }
    | undefined;
  if (!failed && fresh?.source !== "explicit" && !retryMarker?.operationId) return null;
  if (fresh?.source === "explicit" && (fresh.status === "accepted" || !failed)) {
    return {
      version: 1,
      status:
        fresh.status === "verified" && recovery.workspace.status === "ready"
          ? "restored"
          : row.liveness === "warming"
            ? "restoring"
            : "consent_accepted",
      reason: "fresh_workspace_selected",
      checkpoint: null,
      operationId: fresh.operationId,
    };
  }
  if (!failed && retryMarker?.operationId)
    return {
      version: 1,
      status:
        recovery.workspace.status === "ready"
          ? "restored"
          : row.liveness === "warming"
            ? "restoring"
            : "consent_accepted",
      reason: "archive_retry_selected",
      checkpoint: null,
      operationId: retryMarker.operationId,
    };
  const target = recoveryTargetForSession(row, session);
  const blocked = (reason: string): SandboxRecoveryProjection => ({
    version: 1,
    status: "blocked",
    reason,
    checkpoint: null,
    operationId: retryMarker?.operationId ?? null,
    target,
    retryAvailable: false,
    freshWorkspaceAvailable: false,
  });
  if (row.liveness !== "cold" || row.instance_id !== null || Number(row.refcount) !== 0)
    return blocked("lease_not_quiescent");
  if (portableSelectionId(row) !== null) return blocked("automatic_recovery_pending");
  if (row.archive_capture_id !== null || row.provider_create_attempt?.instanceId === null)
    return blocked("execution_unresolved");
  if (
    (row.public_recovery as Record<string, unknown> | null)?.status === "accepted" ||
    automaticCheckpointMarker(row.resume_state)?.status === "accepted"
  )
    return blocked("automatic_recovery_pending");
  const members = await sandboxGroupMembersTx(tx, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sandboxGroupId: row.sandbox_group_id,
  });
  if (!(await recoveryGroupIdle(tx, row, session.id))) return blocked("execution_unresolved");
  let controlsGroup = operator;
  if (!controlsGroup && input.canControlMember && members.length > 0) {
    controlsGroup = true;
    for (const member of members) {
      if (!(await input.canControlMember(tx, member.id))) {
        controlsGroup = false;
        break;
      }
    }
  }
  return {
    version: 1,
    status: "eligible",
    reason: controlsGroup ? null : "group_control_required",
    checkpoint: null,
    operationId: retryMarker?.operationId ?? null,
    target,
    retryAvailable: canRevalidateCurrentWorkspaceArchive(row),
    freshWorkspaceAvailable: controlsGroup,
    ...(controlsGroup ? { groupSessionCount: members.length } : {}),
  };
}

/** Count the complete tenant group, not the actor-visible subset. The caller
 * has already authorized the selected session; this returns no member data. */
export async function completeRecoveryGroupCount(
  tx: Database,
  input: PublicRecoveryScope,
  groupId: string,
): Promise<number> {
  await tx.execute(sql`select set_config('opengeni.subject_id', '', true)`);
  try {
    const [row] = await rawRows<{ count: number }>(
      tx,
      sql`select count(*)::int as count from (select id from sessions
      where account_id = ${input.accountId} and workspace_id = ${input.workspaceId} and sandbox_group_id = ${groupId} limit 2) members`,
    );
    return Number(row?.count ?? 0);
  } finally {
    if (input.subjectId.trim()) await setSubjectRlsContext(tx, input.subjectId);
    else await tx.execute(sql`select set_config('opengeni.subject_id', '', true)`);
  }
}

/** Automatic restores of one checkpoint before an operator must decide. Only
 * a definitive integrity failure of that exact checkpoint abandons it. */
const MAX_AUTOMATIC_CHECKPOINT_ATTEMPTS = 6;

/** Wait after the k-th failed automatic restore before the next decision. */
const AUTOMATIC_CHECKPOINT_RETRY_BACKOFF_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  4 * 60 * 60_000,
] as const;

/** Failure codes that prove the exact selected checkpoint's own content can
 * never be restored (its bytes, descriptor or registered artifact are wrong),
 * and only when the failure was recorded as not retryable. Provider, binding,
 * capacity, commit, worker, storage-configuration (`archive_storage_unavailable`)
 * and missing-object (`archive_object_missing`) failures are deliberately
 * absent: a bad deploy or storage outage must never abandon a checkpoint. */
const DEFINITIVE_CHECKPOINT_FAILURES: ReadonlySet<string> = new Set([
  "archive_metadata_missing",
  "archive_metadata_invalid",
  "archive_base64_invalid",
  "archive_hash_mismatch",
  "checkpoint_artifact_invalid",
]);

/** Opengeni validates OPENGENI_MODAL_TIMEOUT_SECONDS to at most 24h, Modal's
 * own hard cap, and Modal lifetimes are never renewed. */
const MODAL_SANDBOX_MAX_LIFETIME_MS = 24 * 60 * 60_000;

/** persistDrainSnapshot refuses a cold late publication after this window. */
export const LATE_CAPTURE_PUBLICATION_WINDOW_MS = SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS;

/** Decisions wait slightly longer than publication so host clock skew can
 * never let a late archive land after a decision. */
export const LATE_CAPTURE_DECISION_DELAY_MS = LATE_CAPTURE_PUBLICATION_WINDOW_MS + 5 * 60_000;

export async function recoveryGroupIdle(tx: Database, row: LeaseRow, sessionId: string) {
  const blockers = await sandboxGroupRecoveryBlockersTx(tx, { row, sessionId, attemptId: null });
  const [queued] = await withCompleteSandboxGroupScope(tx, () =>
    rawRows<{ present: boolean }>(
      tx,
      sql`select exists(select 1 from session_turns turn join sessions member on member.id = turn.session_id
      where member.workspace_id = ${row.workspace_id} and member.sandbox_group_id = ${row.sandbox_group_id}
        and turn.status in ('queued','running','recovering','requires_action','waiting_capacity')) as present`,
    ),
  );
  return !blockers.lease && !blockers.current && !blockers.others && queued?.present === false;
}

/** Group-wide quiescence for an automatic system recovery decision. Every
 * member of the sandbox group counts, including private and finished children:
 * no lease holder, open workspace admission, active retained process, live
 * pending tool call, or unclosed/unquiesced attempt may exist anywhere in the
 * group. A pending call is live while its owning attempt is open or awaits
 * quiescence, or while its turn can still resume it. A row left behind by a
 * terminal turn whose attempt settled cannot run again and is not a writer.
 * `attemptId` is the exact deciding attempt, which is itself still running. */
export async function sandboxGroupRecoveryBlockersTx(
  tx: Database,
  input: { row: LeaseRow; sessionId: string; attemptId: string | null },
): Promise<{ lease: boolean; current: boolean; others: boolean }> {
  const workspaceId = input.row.workspace_id;
  return await withCompleteSandboxGroupScope(tx, async () => {
    const [blockers] = await rawRows<{ lease: boolean; current: boolean; others: boolean }>(
      tx,
      sql`with members as (
          select id from sessions
          where workspace_id = ${workspaceId} and sandbox_group_id = ${input.row.sandbox_group_id}
        ), unsettled as (
          select attempt.session_id from session_turn_attempts attempt
          join members on members.id = attempt.session_id
          where attempt.workspace_id = ${workspaceId}
            and attempt.id is distinct from ${input.attemptId}::uuid
            and (attempt.state <> 'closed' or (attempt.quiesced_at is null and exists(
              select 1 from session_attempt_interruptions interruption
              where interruption.attempt_id = attempt.id)))
          union all
          select pending.session_id from session_pending_tool_calls pending
          join members on members.id = pending.session_id
          where pending.workspace_id = ${workspaceId}
            and (exists(select 1 from session_turn_attempts owner
                where owner.workspace_id = pending.workspace_id and owner.id = pending.attempt_id
                  and (owner.state <> 'closed' or (owner.quiesced_at is null and exists(
                    select 1 from session_attempt_interruptions interruption
                    where interruption.attempt_id = owner.id))))
              or exists(select 1 from session_turns turn
                where turn.workspace_id = pending.workspace_id and turn.id = pending.turn_id
                  and turn.status not in
                    ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit')))
        )
        select
          exists(select 1 from sandbox_lease_holders where lease_id = ${input.row.id})
            or exists(select 1 from sandbox_workspace_mutation_admissions
              where lease_id = ${input.row.id} and settled_at is null)
            or exists(select 1 from sandbox_retained_processes
              where lease_id = ${input.row.id} and state = 'active') as lease,
          exists(select 1 from unsettled where session_id = ${input.sessionId})
            or (${input.attemptId}::uuid is not null and exists(
              select 1 from session_attempt_interruptions
              where workspace_id = ${workspaceId} and attempt_id = ${input.attemptId}::uuid)) as current,
          exists(select 1 from unsettled where session_id <> ${input.sessionId}) as others`,
    );
    return {
      lease: Boolean(blockers?.lease),
      current: Boolean(blockers?.current),
      others: Boolean(blockers?.others),
    };
  });
}

/** The CURRENT checkpoint older than the lost workspace: on Modal a registered
 * native checkpoint, elsewhere the lease's own verified portable archive (which
 * has no native artifact). The restore path independently verifies the bytes
 * against the descriptor, and a native checkpoint's provider binding. */
async function verifiedAutomaticCheckpointSelectionTx(
  tx: Database,
  row: LeaseRow,
  session: typeof schema.sessions.$inferSelect,
  recovery: SandboxRecoveryState,
): Promise<SandboxCheckpointSelection | null> {
  const descriptor = recovery.archive.current;
  if (
    recovery.archive.status !== "available" ||
    currentWorkspaceArchiveWasAbandoned(row) ||
    !descriptor ||
    row.archive_generation === null ||
    Number(row.archive_generation) >= Number(row.workspace_generation)
  )
    return null;
  if ((row.resume_backend_id ?? row.backend) !== "modal") {
    return descriptor.version === 1 && row.current_checkpoint_artifact_id === null
      ? checkpointSelectionForSession(row, session, descriptor)
      : null;
  }
  if (descriptor.version !== 2 || row.current_checkpoint_artifact_id === null) return null;
  const [artifact] = await rawRows<{ valid: boolean }>(
    tx,
    sql`select exists(select 1 from sandbox_checkpoint_artifacts
      where id = ${row.current_checkpoint_artifact_id}
        and account_id = ${session.accountId} and workspace_id = ${session.workspaceId}
        and sandbox_group_id = ${row.sandbox_group_id} and source_lease_id = ${row.id}
        and state = 'current' and provider_backend = 'modal'
        and provenance = 'native_capture'
        and source_workspace_generation = ${Number(row.archive_generation)}
        and descriptor_revision = ${descriptor.revision}
        and (descriptor->>'capturedAt') = ${descriptor.capturedAt}) as valid`,
  );
  if (!artifact?.valid) return null;
  return checkpointSelectionForSession(row, session, descriptor);
}

export function checkpointSelectionForSession(
  row: LeaseRow,
  session: Pick<typeof schema.sessions.$inferSelect, "id" | "activeEpoch" | "authorityEpoch">,
  descriptor: { revision: string; capturedAt: string },
): SandboxCheckpointSelection | null {
  const parsed = SandboxCheckpointSelection.safeParse({
    version: 1,
    sessionId: session.id,
    sandboxGroupId: row.sandbox_group_id,
    leaseId: row.id,
    routeEpoch: session.activeEpoch,
    authorityEpoch: session.authorityEpoch,
    leaseEpoch: Number(row.lease_epoch),
    workspaceGeneration: Number(row.workspace_generation),
    archiveGeneration: row.archive_generation === null ? null : Number(row.archive_generation),
    artifactId: row.current_checkpoint_artifact_id,
    revision: descriptor.revision,
    capturedAt: descriptor.capturedAt,
  });
  return parsed.success ? parsed.data : null;
}

/** The exact pending empty-workspace authorization, for the cold->warming
 * election. Never inferred from archive absence; always an audited decision. */
export async function authorizedFreshWorkspaceRecoveryId(
  tx: Database,
  row: LeaseRow,
): Promise<string | null> {
  return (await freshWorkspaceAuthorizationTx(tx, row))?.operationId ?? null;
}

export type AutomaticRecoveryLane =
  | {
      kind: "checkpoint";
      state: "available" | "authorized";
      selection: SandboxCheckpointSelection;
      operationId: string | null;
      initiatingSessionId: string | null;
      attempt: number;
      /** Present for a new decision; the lease records it with the decision. */
      loss?: ProviderLossRecord;
    }
  | {
      kind: "fresh_workspace";
      state: "available" | "authorized";
      operationId: string | null;
      initiatingSessionId: string | null;
      reason: SandboxFreshWorkspaceReason;
      lostAt: string;
      /** Present for a new decision; the lease records it with the decision. */
      loss?: ProviderLossRecord;
    }
  | {
      kind: "unavailable";
      reason:
        | "not_applicable"
        | "not_required"
        | "loss_unconfirmed"
        | "capture_unresolved"
        | "restore_retry_backoff"
        | "restore_retry_exhausted"
        | "provider_lifetime_unexpired"
        | "provider_death_unproven"
        | "authorization_pending"
        | "authorization_invalid";
      /** For a timed wait: the earliest time a new decision (Retry or a new
       * message) can proceed. Nothing re-decides by itself before then. */
      availableAt?: string;
    };

function isoTimestamp(...candidates: Array<string | null | undefined>): string {
  for (const candidate of candidates) {
    const parsed = typeof candidate === "string" ? Date.parse(candidate) : Number.NaN;
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

/** Backends whose lost boxes the system may recover by itself. Connected
 * Machines and backend-less sessions are never system recovered. */
export function automaticRecoveryBackend(
  session: Pick<typeof schema.sessions.$inferSelect, "sandboxBackend">,
  row: Pick<LeaseRow, "backend" | "resume_backend_id">,
): boolean {
  const backend = row.resume_backend_id ?? row.backend;
  return (
    session.sandboxBackend === backend &&
    row.backend === backend &&
    backend !== "none" &&
    backend !== "selfhosted"
  );
}

/** When the lost object is proven gone, as a database-clock epoch, or null
 * when nothing proves it. Modal: past its hard lifetime, which no Modal
 * sandbox outlives in any workspace. Compute: the control plane, which is
 * authoritative for its own sandboxes, is the only source of a compute
 * NotFound. Others: the backend-specific proof the loss recorded. */
function providerDeathProvenAtMs(row: LeaseRow, loss: ProviderLossRecord): number | null {
  const backend = row.resume_backend_id ?? row.backend;
  if (backend === "modal") {
    return loss.providerDeadlineAt
      ? Date.parse(loss.providerDeadlineAt) + PROVIDER_CREATE_DEADLINE_GRACE_MS
      : Date.parse(loss.observedAt) + MODAL_SANDBOX_MAX_LIFETIME_MS;
  }
  if (backend === "compute") return Date.parse(loss.observedAt);
  return loss.deathProof ? Date.parse(loss.deathProof.provenAt) : null;
}

/** Structural system continuity for a definitively lost managed box. Prefer
 * the latest verified checkpoint; otherwise, only with proof the lost object is
 * gone (providerDeathProvenAtMs), continue on a new EMPTY workspace. Never for
 * an ambiguous provider state, an unresolved create, a live explicit
 * authorization, or an unsettled late capture. Group
 * quiescence is checked separately, at the exact deciding attempt. Rows
 * written by older confirmDrainCold/lost-instance code qualify as-is: the
 * decision reads current lease truth, not a new loss-time receipt. */
export async function automaticRecoveryLaneTx(
  tx: Database,
  row: LeaseRow,
  session: typeof schema.sessions.$inferSelect,
): Promise<AutomaticRecoveryLane> {
  if (portableSelectionId(row) !== null)
    return { kind: "unavailable", reason: "authorization_pending" };
  if (
    session.sandboxGroupId !== row.sandbox_group_id ||
    (session.activeSandboxId !== null && session.activeSandboxId !== row.sandbox_group_id) ||
    row.public_recovery !== null ||
    (row.liveness !== "cold" && row.liveness !== "warming")
  )
    return { kind: "unavailable", reason: "not_applicable" };
  const recovery = recoveryStateFromLeaseRow(row);
  if (recovery.continuity) return { kind: "unavailable", reason: "not_applicable" };

  // An already durable decision is reused, never re-evaluated or duplicated,
  // including while an elected spawner rematerializes it.
  const fresh = await freshWorkspaceAuthorizationTx(tx, row);
  if (fresh)
    return {
      kind: "fresh_workspace",
      state: "authorized",
      operationId: fresh.operationId,
      initiatingSessionId: fresh.initiatingSessionId,
      reason: fresh.reason,
      lostAt: fresh.lostAt,
    };
  if (pendingFreshWorkspaceRecovery(row.resume_state))
    return { kind: "unavailable", reason: "authorization_invalid" };
  if (!automaticRecoveryBackend(session, row))
    return { kind: "unavailable", reason: "not_applicable" };
  const automatic = automaticCheckpointMarker(row.resume_state);
  if (automatic?.status === "accepted") {
    const generation = await authorizedHistoricalArchiveGeneration(tx, row);
    const selection =
      recovery.archive.current && generation !== null
        ? checkpointSelectionForSession(row, session, recovery.archive.current)
        : null;
    return selection && generation === selection.archiveGeneration
      ? {
          kind: "checkpoint",
          state: "authorized",
          selection,
          operationId: automatic.operationId,
          initiatingSessionId: automatic.sessionId || null,
          attempt: automatic.attempt,
        }
      : { kind: "unavailable", reason: "authorization_invalid" };
  }

  // A new decision needs a settled, box-less lease.
  if (
    row.liveness !== "cold" ||
    row.instance_id !== null ||
    Number(row.refcount) !== 0 ||
    row.archive_capture_id !== null ||
    // An unresolved provider create may still own a live box.
    (row.provider_create_attempt != null && row.provider_create_attempt.instanceId === null)
  )
    return { kind: "unavailable", reason: "not_applicable" };
  // A complete archive (or one at the workspace generation) belongs to the
  // ordinary restore path, whose failures stop for an operator. Never select
  // a historical checkpoint over it, and never discard it for an empty box.
  const archiveGeneration = row.archive_generation === null ? null : Number(row.archive_generation);
  if (
    hasCompleteWorkspaceArchive(row) ||
    (archiveGeneration !== null && archiveGeneration >= Number(row.workspace_generation))
  )
    return { kind: "unavailable", reason: "not_required" };
  const automaticFailed = automatic?.status === "failed";
  const blocked =
    (recovery.restore.status === "degraded" && recovery.restore.retryable !== true) ||
    recovery.restore.status === "unrecoverable";
  // The spawner restores only a complete archive or an explicitly authorized
  // one. An incomplete archive is a dead end whatever its restore label says
  // (a reset `pending`, a retryable failure, or a failed system restore).
  const deadEnd =
    blocked ||
    (recovery.archive.status !== "none" &&
      (recovery.restore.status === "degraded" || recovery.restore.status === "pending"));
  if (!deadEnd) return { kind: "unavailable", reason: "not_required" };
  const loss = await providerLossEvidenceTx(tx, row, recovery);
  if (!loss) return { kind: "unavailable", reason: "loss_unconfirmed" };
  if ((await authorizedHistoricalArchiveGeneration(tx, row)) !== null)
    return { kind: "unavailable", reason: "authorization_pending" };
  // A drain capture that was in flight when the provider vanished may still
  // publish the exact lost generation until its durable publication deadline
  // (enforced by persistDrainSnapshot). Neither lane may pre-empt it.
  // Every deadline is compared with the database clock, the same clock
  // persistDrainSnapshot uses for its publication window, never a host clock.
  const late = recovery.lateArchiveCapture;
  const now = (await transactionNow(tx)).getTime();
  const lateDecisionAt = late ? Date.parse(late.recordedAt) + LATE_CAPTURE_DECISION_DELAY_MS : 0;
  if (late && now < lateDecisionAt)
    return {
      kind: "unavailable",
      reason: "capture_unresolved",
      availableAt: new Date(lateDecisionAt).toISOString(),
    };

  // Only a definitive integrity failure of the exact checkpoint abandons it.
  // Retryable or ambiguous failures (provider capacity, worker death, a
  // rejected commit, a changed provider binding) keep the checkpoint lane.
  const definitiveCheckpointFailure =
    (recovery.restore.status === "degraded" || recovery.restore.status === "unrecoverable") &&
    recovery.restore.retryable !== true &&
    DEFINITIVE_CHECKPOINT_FAILURES.has(recovery.restore.failureCode ?? "");
  const selection = definitiveCheckpointFailure
    ? null
    : await verifiedAutomaticCheckpointSelectionTx(tx, row, session, recovery);
  if (selection) {
    const attempt = automaticFailed ? automatic.attempt + 1 : 1;
    if (automaticFailed) {
      // Bounded retries with backoff, then an operator decides. A verified
      // checkpoint is never discarded because restoring it kept failing.
      if (attempt > MAX_AUTOMATIC_CHECKPOINT_ATTEMPTS)
        return { kind: "unavailable", reason: "restore_retry_exhausted" };
      // A failure with no recorded time starts no backoff, rather than one
      // that restarts from the current clock on every evaluation.
      const failedAt =
        [recovery.restore.completedAt, recovery.provider.observedAt]
          .map((value) => (typeof value === "string" ? Date.parse(value) : Number.NaN))
          .find(Number.isFinite) ?? 0;
      const backoffMs =
        AUTOMATIC_CHECKPOINT_RETRY_BACKOFF_MS[
          Math.min(automatic.attempt, AUTOMATIC_CHECKPOINT_RETRY_BACKOFF_MS.length) - 1
        ]!;
      if (now < failedAt + backoffMs)
        return {
          kind: "unavailable",
          reason: "restore_retry_backoff",
          availableAt: new Date(failedAt + backoffMs).toISOString(),
        };
    }
    return {
      kind: "checkpoint",
      state: "available",
      selection,
      operationId: null,
      initiatingSessionId: null,
      attempt,
      loss,
    };
  }
  // No checkpoint Opengeni can restore automatically. An empty workspace is
  // irreversible for the running sandbox, so it needs proof that the lost
  // object, and any workspace only it held, is really gone. A NotFound alone
  // can come from a misconfigured credential or namespace, or a daemon under
  // memory pressure, and must never turn a live workspace into an empty one.
  const lifetimeEndsAt = providerDeathProvenAtMs(row, loss);
  if (lifetimeEndsAt === null) return { kind: "unavailable", reason: "provider_death_unproven" };
  if (now < lifetimeEndsAt)
    return {
      kind: "unavailable",
      reason: "provider_lifetime_unexpired",
      availableAt: new Date(lifetimeEndsAt).toISOString(),
    };
  const reason: SandboxFreshWorkspaceReason = definitiveCheckpointFailure
    ? "checkpoint_restore_failed"
    : recovery.archive.status === "none"
      ? "archive_unavailable"
      : recovery.archive.status === "available"
        ? "checkpoint_unrestorable"
        : "archive_unverified";
  return {
    kind: "fresh_workspace",
    state: "available",
    operationId: null,
    initiatingSessionId: null,
    reason,
    lostAt: isoTimestamp(loss.observedAt),
    loss,
  };
}

/** Public projection reasons for an automatic lane that is structurally
 * available but not yet safe to decide. */
export async function automaticLaneQuiescenceReason(
  tx: Database,
  row: LeaseRow,
  session: typeof schema.sessions.$inferSelect,
): Promise<string | null> {
  if (session.activeTurnId !== null || session.status === "cancelled")
    return "session_not_quiescent";
  const blockers = await sandboxGroupRecoveryBlockersTx(tx, {
    row,
    sessionId: session.id,
    attemptId: null,
  });
  if (blockers.current) return "execution_unresolved";
  if (blockers.others) return "shared_sandbox_member_active";
  // A holder, open admission or retained process on the lost lease is still
  // unsettled execution, whichever member owns it.
  if (blockers.lease) return "execution_unresolved";
  return null;
}

export async function authorizedHistoricalArchiveGeneration(
  db: Database,
  row: LeaseRow,
): Promise<number | null> {
  const publicRecovery = row.public_recovery as Record<string, unknown> | null;
  if (publicRecovery) {
    const selected = SandboxRecoverySelection.safeParse(publicRecovery.selection);
    if (publicRecovery.status !== "accepted" || !selected.success) return null;
    const selection = selected.data;
    const [session] = await db
      .select()
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.accountId, row.account_id),
          eq(schema.sessions.workspaceId, row.workspace_id),
          eq(schema.sessions.id, selection.sessionId),
        ),
      );
    if (
      !session ||
      session.sandboxGroupId !== selection.sandboxGroupId ||
      session.sandboxBackend !== "modal" ||
      session.authorityEpoch !== selection.authorityEpoch ||
      session.activeEpoch !== selection.routeEpoch ||
      (session.activeSandboxId !== null && session.activeSandboxId !== selection.sandboxGroupId) ||
      row.current_checkpoint_artifact_id !== selection.artifactId ||
      recoveryStateFromLeaseRow(row).archive.current?.capturedAt !== selection.capturedAt ||
      publicRecovery.operationId !== row.resume_state?.opengeniHistoricalArchiveRecoveryId
    )
      return null;
    // This is a live-authority oracle for the already authenticated, durable
    // consent actor, NOT an authentication of a request-supplied subject.
    if (
      typeof publicRecovery.subjectId !== "string" ||
      !(await namedSubjectHasLiveWorkspaceAuthority(db, {
        accountId: row.account_id,
        workspaceId: row.workspace_id,
        subjectId: publicRecovery.subjectId,
      }))
    )
      return null;
  }
  const operationId = row.resume_state?.opengeniHistoricalArchiveRecoveryId;
  if (
    typeof operationId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operationId)
  )
    return null;
  const [receipt] = await db
    .select({
      action: schema.auditEvents.action,
      metadata: schema.auditEvents.metadata,
      subjectId: schema.auditEvents.subjectId,
    })
    .from(schema.auditEvents)
    .where(
      and(
        eq(schema.auditEvents.id, operationId),
        eq(schema.auditEvents.accountId, row.account_id),
        eq(schema.auditEvents.workspaceId, row.workspace_id),
        eq(schema.auditEvents.targetId, row.sandbox_group_id),
        inArray(schema.auditEvents.action, [
          "sandbox.historical_checkpoint_recovery.authorized",
          "sandbox.automatic_checkpoint_recovery.authorized",
        ]),
      ),
    );
  const metadata = receipt?.metadata;
  const archiveGeneration = row.archive_generation === null ? null : Number(row.archive_generation);
  if (receipt?.action === "sandbox.automatic_checkpoint_recovery.authorized") {
    if (publicRecovery || typeof metadata?.sessionId !== "string") return null;
    const automatic = row.resume_state?.opengeniAutomaticCheckpointRecovery;
    if (
      !automatic ||
      typeof automatic !== "object" ||
      (automatic as Record<string, unknown>).status !== "accepted" ||
      (automatic as Record<string, unknown>).operationId !== operationId ||
      (automatic as Record<string, unknown>).sessionId !== metadata.sessionId
    )
      return null;
    const [session] = await db
      .select({
        id: schema.sessions.id,
        sandboxGroupId: schema.sessions.sandboxGroupId,
        sandboxBackend: schema.sessions.sandboxBackend,
        activeSandboxId: schema.sessions.activeSandboxId,
      })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.accountId, row.account_id),
          eq(schema.sessions.workspaceId, row.workspace_id),
          eq(schema.sessions.id, metadata.sessionId),
        ),
      );
    // Shared groups qualify: every member received its warning receipt when
    // the decision was made, and the 0526 guard pins membership and routes
    // until verified warm publication.
    if (!session) return null;
    return session.sandboxGroupId === row.sandbox_group_id &&
      automaticRecoveryBackend(session, row) &&
      (session.activeSandboxId === null || session.activeSandboxId === row.sandbox_group_id) &&
      metadata?.version === 1 &&
      metadata.automaticHistoricalCheckpoint === true &&
      metadata.providerMissingBeforeCapture === true &&
      metadata.leaseId === row.id &&
      metadata.leaseEpoch === Number(row.lease_epoch) &&
      metadata.workspaceGeneration === Number(row.workspace_generation) &&
      metadata.archiveGeneration === archiveGeneration &&
      (metadata.artifactId ?? null) === row.current_checkpoint_artifact_id &&
      archiveGeneration !== null &&
      archiveGeneration < Number(row.workspace_generation) &&
      metadata.selectedRevision === recoveryStateFromLeaseRow(row).archive.current?.revision
      ? archiveGeneration
      : null;
  }
  return (!publicRecovery || receipt?.subjectId === publicRecovery.subjectId) &&
    metadata?.version === 1 &&
    metadata.acceptedHistoricalCheckpoint === true &&
    metadata.leaseId === row.id &&
    metadata.leaseEpoch === Number(row.lease_epoch) &&
    metadata.workspaceGeneration === Number(row.workspace_generation) &&
    metadata.archiveGeneration === archiveGeneration &&
    archiveGeneration !== null &&
    archiveGeneration < Number(row.workspace_generation) &&
    metadata.selectedRevision === recoveryStateFromLeaseRow(row).archive.current?.revision
    ? archiveGeneration
    : null;
}
