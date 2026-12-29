import {
  SandboxCheckpointSelection,
  type SandboxFreshWorkspaceReason,
  SandboxFreshWorkspaceRecovery,
  type SandboxRecoveryProjection,
  type SandboxRecoveryRequest,
  SandboxRecoveryResponse,
  SandboxRecoverySelection,
  automaticSandboxRecoveryDiscontinuity,
  freshWorkspaceSandboxRecoveryDiscontinuity,
  sandboxRecoveryDiscontinuity,
} from "@opengeni/contracts";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  setSubjectRlsContext,
  withRlsContext,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
  readInWorkspace,
} from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import {
  boundedLockStep,
  lockWorkspaceInferenceControl,
  workspaceControlLockBudget,
  workspaceControlRequestLockTimeoutMs,
} from "../session-control/workspace-lock";
import {
  canonicalSessionCommandHash,
  reserveSessionCommandReceipt,
  updateSessionCommandReceiptResult,
} from "../session-control/command-receipts";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { appendSessionEventToSandboxGroup } from "../sessions/event-append";
import { transactionNow } from "../transaction-clock";
import { subjectHasLiveWorkspaceAuthorityInScope } from "../workspace-authority";
import { authorizeHistoricalSandboxCheckpointRecovery } from "./historical-recovery";
import {
  FRESH_WORKSPACE_RECOVERY_KEY,
  type FreshWorkspaceRecoveryMarker,
  PROVIDER_LOSS_KEY,
  REPLACEMENT_FAILED_DIAGNOSTIC,
  canRevalidateCurrentWorkspaceArchive,
  freshWorkspaceRecoveryMarker,
  hasCompleteWorkspaceArchive,
  lockSandboxLeaseAdmission,
  pendingFreshWorkspaceRecovery,
  recoveryStateFromLeaseRow,
  resumeStateWithRecovery,
} from "./lease-rows";
import type { LeaseRow, SandboxRecoveryState } from "./lease-types";
import {
  AUTOMATIC_SANDBOX_RECOVERY_SUBJECT,
  FRESH_WORKSPACE_RECOVERY_ACTION,
  type SandboxGroupMember,
  SandboxRecoveryConflictError,
  automaticCheckpointMarker,
  recoveryTargetForSession,
  sandboxGroupMembersTx,
  withCompleteSandboxGroupScope,
} from "./recovery-evidence";
import {
  type AutomaticRecoveryLane,
  type PublicRecoveryScope,
  automaticLaneQuiescenceReason,
  automaticRecoveryBackend,
  automaticRecoveryLaneTx,
  checkpointSelectionForSession,
  completeRecoveryGroupCount,
  currentWorkspaceRecoveryProjection,
  hasSandboxGroupAttemptActivityTx,
  sandboxGroupRecoveryBlockersTx,
} from "./recovery-state";

async function projectPublicSandboxRecovery(
  tx: Database,
  input: PublicRecoveryScope,
  purpose: "preview" | "consent" = "preview",
): Promise<SandboxRecoveryProjection> {
  let currentWorkspace: SandboxRecoveryProjection | null = null;
  const workspaceOptions = () =>
    currentWorkspace?.target
      ? {
          target: currentWorkspace.target,
          retryAvailable: currentWorkspace.retryAvailable,
          freshWorkspaceAvailable: currentWorkspace.freshWorkspaceAvailable,
          ...(currentWorkspace.groupSessionCount
            ? { groupSessionCount: currentWorkspace.groupSessionCount }
            : {}),
        }
      : {};
  const unavailable = (
    reason: string,
    checkpoint: SandboxRecoverySelection | null = null,
    availableAt?: string,
  ): SandboxRecoveryProjection => ({
    version: 1,
    status: "blocked",
    reason,
    checkpoint,
    operationId: null,
    ...(availableAt ? { availableAt } : {}),
    ...workspaceOptions(),
  });
  const [session] = await tx
    .select()
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, input.sessionId),
        eq(schema.sessions.accountId, input.accountId),
      ),
    );
  if (!session) return unavailable("session_unavailable");
  if (session.activeSandboxId !== null && session.activeSandboxId !== session.sandboxGroupId) {
    const [target] = await tx
      .select({ kind: schema.sandboxes.kind })
      .from(schema.sandboxes)
      .where(
        and(
          eq(schema.sandboxes.workspaceId, input.workspaceId),
          eq(schema.sandboxes.id, session.activeSandboxId),
        ),
      );
    return {
      ...unavailable(
        target?.kind === "selfhosted"
          ? "connected_machine_selected"
          : "managed_modal_home_required",
      ),
      status: "unsupported",
    };
  }
  if (session.sandboxBackend === "none" || session.sandboxBackend === "selfhosted")
    return { ...unavailable("managed_modal_home_required"), status: "unsupported" };
  const [row] =
    await tx.execute<LeaseRow>(sql`select * from sandbox_leases where workspace_id = ${input.workspaceId}
    and sandbox_group_id = ${session.sandboxGroupId}`);
  if (!row) return { ...unavailable("historical_checkpoint_not_required"), status: "unsupported" };
  currentWorkspace = await currentWorkspaceRecoveryProjection(tx, input, row, session);
  if (
    currentWorkspace &&
    (currentWorkspace.reason === "fresh_workspace_selected" ||
      currentWorkspace.reason === "archive_retry_selected" ||
      canRevalidateCurrentWorkspaceArchive(row))
  )
    return currentWorkspace;
  // Explicit historical-checkpoint consent stays Modal-only; system continuity
  // after a loss serves every automatically recoverable backend.
  const modalHome = session.sandboxBackend === "modal" && row.backend === "modal";
  const homeUnsupported = (): SandboxRecoveryProjection =>
    currentWorkspace ?? { ...unavailable("managed_modal_home_required"), status: "unsupported" };
  if (!modalHome && !automaticRecoveryBackend(session, row)) return homeUnsupported();
  const publicRecovery = row.public_recovery as Record<string, unknown> | null;
  const acceptedSelection = SandboxRecoverySelection.safeParse(publicRecovery?.selection);
  if (publicRecovery && acceptedSelection.success && publicRecovery.sessionId === input.sessionId) {
    const recovery = recoveryStateFromLeaseRow(row);
    const verified = publicRecovery.status === "verified";
    const stale =
      !verified &&
      (session.authorityEpoch !== acceptedSelection.data.authorityEpoch ||
        session.activeEpoch !== acceptedSelection.data.routeEpoch ||
        Number(row.lease_epoch) !== acceptedSelection.data.leaseEpoch);
    return {
      version: 1,
      status:
        verified && recovery.workspace.status === "ready"
          ? "restored"
          : verified || stale || publicRecovery.status === "failed"
            ? "blocked"
            : row.liveness === "warming"
              ? "restoring"
              : "consent_accepted",
      reason:
        publicRecovery.status === "failed"
          ? "restore_failed"
          : stale
            ? "consent_stale"
            : verified && recovery.workspace.status !== "ready"
              ? "restored_checkpoint_no_longer_ready"
              : null,
      checkpoint: acceptedSelection.data,
      operationId: String(publicRecovery.operationId),
      ...workspaceOptions(),
    };
  }
  // System continuity first: a definitively lost box is never a dead end when
  // the complete group is quiescent. Human consent below is the remaining
  // explicit lane for singleton checkpoints the system may not select itself.
  if (purpose === "preview") {
    const lane = await automaticRecoveryLaneTx(tx, row, session);
    if (lane.kind === "checkpoint" || lane.kind === "fresh_workspace") {
      const automaticCheckpoint = lane.kind === "checkpoint" ? lane.selection : null;
      // `checkpoint` keeps its public shape: a native checkpoint only. A
      // portable one is named by `automaticCheckpoint` alone.
      const nativeCheckpoint = SandboxRecoverySelection.safeParse(automaticCheckpoint);
      const checkpoint = nativeCheckpoint.success ? nativeCheckpoint.data : null;
      const blocked = (blockedReason: string): SandboxRecoveryProjection => ({
        ...unavailable(blockedReason, checkpoint),
        ...(automaticCheckpoint ? { automaticCheckpoint } : {}),
      });
      const reason =
        lane.state === "authorized" ? null : await automaticLaneQuiescenceReason(tx, row, session);
      if (reason) return blocked(reason);
      // Retry reopens the latest failed turn, and never with a tool call whose
      // outcome it cannot prove. A new message still recovers the sandbox.
      const [retryTarget] = await rawRows<{ unresolved: boolean }>(
        tx,
        sql`select exists(select 1 from session_pending_tool_calls pending
          where pending.workspace_id = ${input.workspaceId} and pending.session_id = ${session.id}
            and pending.turn_id = (select turn.id from session_turns turn
              where turn.workspace_id = ${input.workspaceId} and turn.session_id = ${session.id}
              order by turn.position desc, turn.created_at desc limit 1)) as unresolved`,
      );
      if (retryTarget?.unresolved) return blocked("retry_tool_outcome_unresolved");
      return {
        version: 1,
        status: "eligible",
        reason: null,
        checkpoint,
        ...(automaticCheckpoint ? { automaticCheckpoint } : {}),
        operationId: null,
        automaticAvailable: true,
        automaticLane: lane.kind,
      };
    }
    // A timed wait (Retry or a new message can re-decide at `availableAt`;
    // nothing proceeds by itself) or an operator hand-off; explain which.
    if (
      lane.reason === "capture_unresolved" ||
      lane.reason === "restore_retry_backoff" ||
      lane.reason === "restore_retry_exhausted" ||
      lane.reason === "provider_lifetime_unexpired"
    )
      return unavailable(lane.reason, null, lane.availableAt);
  }
  if (!modalHome) return homeUnsupported();
  // A system decision already owns this lease; consent may not compete with it.
  if (
    pendingFreshWorkspaceRecovery(row.resume_state) ||
    automaticCheckpointMarker(row.resume_state)?.status === "accepted"
  )
    return unavailable("automatic_recovery_pending");
  if (currentWorkspace && !row.current_checkpoint_artifact_id) return currentWorkspace;
  if ((await completeRecoveryGroupCount(tx, input, session.sandboxGroupId)) !== 1)
    return currentWorkspace?.freshWorkspaceAvailable
      ? currentWorkspace
      : { ...unavailable("singleton_required"), status: "unsupported" };
  const recovery = recoveryStateFromLeaseRow(row);
  // No authoritative recovery failure: a model/transport failure must keep its
  // ordinary remedies even before the first checkpoint or lease exists.
  if (
    recovery.restore.status !== "unrecoverable" &&
    recovery.restore.status !== "degraded" &&
    (recovery.archive.status !== "available" || hasCompleteWorkspaceArchive(row))
  )
    return { ...unavailable("historical_checkpoint_not_required"), status: "unsupported" };
  const descriptor = recovery.archive.current;
  if (
    !descriptor ||
    descriptor.version !== 2 ||
    recovery.archive.status !== "available" ||
    !row.current_checkpoint_artifact_id
  )
    return unavailable("registered_current_checkpoint_required");
  // Human consent is offered only for a registered native checkpoint, so the
  // public selection always names its artifact.
  const parsedSelection = SandboxRecoverySelection.safeParse(
    checkpointSelectionForSession(row, session, descriptor),
  );
  if (!parsedSelection.success) return unavailable("checkpoint_metadata_invalid");
  const selection = parsedSelection.data;
  if (selection.archiveGeneration >= selection.workspaceGeneration)
    return unavailable("historical_checkpoint_not_required", selection);
  if (row.liveness !== "cold" || row.instance_id !== null || Number(row.refcount) !== 0)
    return unavailable("lease_not_quiescent", selection);
  if (session.activeTurnId !== null || session.status === "cancelled")
    return unavailable("session_not_quiescent", selection);
  const [pending] = await rawRows<{ present: boolean }>(
    tx,
    sql`select
    exists(select 1 from session_turns where workspace_id = ${input.workspaceId} and session_id = ${input.sessionId}
      and status in ('queued','running','recovering','requires_action','waiting_capacity'))
    or exists(select 1 from sandbox_lease_holders where lease_id = ${row.id})
    or exists(select 1 from sandbox_workspace_mutation_admissions where lease_id = ${row.id} and settled_at is null)
    or exists(select 1 from sandbox_retained_processes where lease_id = ${row.id} and state = 'active') as present`,
  );
  if (
    pending?.present ||
    (await hasSandboxGroupAttemptActivityTx(tx, {
      workspaceId: input.workspaceId,
      sandboxGroupId: session.sandboxGroupId,
      idleGraceMs: 0,
    }))
  )
    return unavailable("execution_unresolved", selection);
  if (row.archive_capture_id !== null && row.archive_capture_published_at === null)
    return unavailable("capture_unresolved", selection);
  const [artifact] = await rawRows<{ valid: boolean }>(
    tx,
    sql`select exists(select 1 from sandbox_checkpoint_artifacts
    where id = ${selection.artifactId} and account_id = ${input.accountId} and workspace_id = ${input.workspaceId}
      and sandbox_group_id = ${selection.sandboxGroupId} and source_lease_id = ${selection.leaseId}
      and state = 'current' and provider_backend = 'modal' and descriptor_revision = ${selection.revision}
      and (descriptor->>'capturedAt') = ${selection.capturedAt}
      and provenance = 'native_capture' and source_workspace_generation = ${selection.archiveGeneration}) as valid`,
  );
  if (!artifact?.valid) return unavailable("checkpoint_artifact_invalid", selection);
  const [activation] = await rawRows<{ consent_enabled: boolean }>(
    tx,
    sql`select consent_enabled from opengeni_private.sandbox_recovery_rollout where singleton`,
  );
  if (!activation?.consent_enabled) return unavailable("recovery_not_enabled", selection);
  return {
    version: 1,
    status: "eligible",
    reason: null,
    checkpoint: selection,
    operationId: null,
    ...workspaceOptions(),
  };
}

/** Authorized caller only; provider-free and mutation-free (transaction scope only). */
export async function readPublicSandboxRecovery(
  db: Database,
  input: PublicRecoveryScope,
): Promise<SandboxRecoveryProjection> {
  return withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, (tx) =>
    projectPublicSandboxRecovery(tx, input),
  );
}

/** Core authenticates the canonical managed human before calling this seam.
 * Exclusive tenancy precedes the complete membership proof and is shared by
 * every attach/child writer. No provider operation or inference is dispatched. */
export async function consentPublicSandboxRecovery(
  db: Database,
  input: PublicRecoveryScope & { request: SandboxRecoveryRequest },
): Promise<SandboxRecoveryResponse> {
  const budget = workspaceControlLockBudget(workspaceControlRequestLockTimeoutMs());
  return withRlsContext(
    db,
    input,
    async (tx) => {
      const lock = <T>(step: () => Promise<T>) =>
        boundedLockStep(tx, input.workspaceId, budget, step);
      await lock(() =>
        tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`organization-membership:${input.accountId}`}, 0))`,
        ),
      );
      await lock(() =>
        tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`session-tenancy:${input.workspaceId}`}, 0))`,
        ),
      );
      await setSubjectRlsContext(tx, input.subjectId);
      if (!(await subjectHasLiveWorkspaceAuthorityInScope(tx, input)))
        throw new SandboxRecoveryConflictError("Current human authority is unavailable");
      const activity = tx;
      await lockWorkspaceInferenceControl(activity, input.workspaceId, "update", { budget });
      const locks = await lock(() =>
        lockSessionEventWriteRows(activity, {
          workspaceId: input.workspaceId,
          controlLock: "none",
          sessionIds: [input.sessionId],
        }),
      );
      const session = locks.sessions[0];
      if (!session || session.accountId !== input.accountId)
        throw new SandboxRecoveryConflictError("Session is unavailable");
      if ("action" in input.request) {
        return applySandboxWorkspaceRecoveryTx(activity, input, session, input.request, false);
      }
      const reserved = await reserveSessionCommandReceipt(activity, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        targetSessionId: input.sessionId,
        targetTurnId: null,
        actor: { type: "human", subjectId: input.subjectId },
        action: "sandbox.recovery.consent",
        operationKey: input.request.operationId,
        canonicalRequestHash: canonicalSessionCommandHash(input.request),
      });
      if (reserved.replay)
        return {
          ...SandboxRecoveryResponse.parse(reserved.receipt.result),
          outcome: "replayed" as const,
        };
      if (input.request.selection.sessionId !== input.sessionId)
        throw new SandboxRecoveryConflictError("Consent names a different session");
      await lock(() =>
        lockSandboxLeaseAdmission(activity, input.workspaceId, session.sandboxGroupId),
      );
      await lock(() =>
        activity.execute(
          sql`select id from sandbox_leases where workspace_id = ${input.workspaceId} and sandbox_group_id = ${session.sandboxGroupId} for update`,
        ),
      );
      // Consent stays singleton-only and uses its own eligibility: the
      // automatic system lanes never widen what a human may accept.
      const projection = await projectPublicSandboxRecovery(activity, input, "consent");
      if (
        projection.status !== "eligible" ||
        canonicalSessionCommandHash(projection.checkpoint) !==
          canonicalSessionCommandHash(input.request.selection)
      )
        throw new SandboxRecoveryConflictError(
          "The checkpoint or recovery eligibility changed; review a fresh preview",
        );
      const selection = input.request.selection;
      const authorized = await authorizeHistoricalSandboxCheckpointRecovery(activity, {
        ...input,
        sandboxGroupId: selection.sandboxGroupId,
        expectedEpoch: selection.leaseEpoch,
        expectedWorkspaceGeneration: selection.workspaceGeneration,
        expectedArchiveGeneration: selection.archiveGeneration,
        selectedRevision: selection.revision,
        operationId: input.request.operationId,
        acceptHistoricalCheckpoint: true,
        reason: `Explicit same-session checkpoint consent at ${selection.capturedAt}`,
      });
      if (!authorized.authorized)
        throw new SandboxRecoveryConflictError("Recovery quiescence changed");
      await activity.execute(
        sql`update sandbox_leases set public_recovery = ${JSON.stringify({
          version: 1,
          status: "accepted",
          sessionId: input.sessionId,
          subjectId: input.subjectId,
          operationId: input.request.operationId,
          selection,
        })}::jsonb where id = ${selection.leaseId}`,
      );
      const result: SandboxRecoveryResponse = {
        outcome: "accepted",
        operationId: input.request.operationId,
        recovery: {
          ...projection,
          status: "consent_accepted",
          operationId: input.request.operationId,
        },
      };
      await updateSessionCommandReceiptResult(activity, reserved.receipt.id, { result });
      return result;
    },
    undefined,
    "none",
  );
}

type WorkspaceRecoveryRequest = Extract<SandboxRecoveryRequest, { action: string }>;

/** Shared human/operator decision seam. The caller holds organization tenancy,
 * workspace control and session locks; no provider work happens in this transaction. */
async function applySandboxWorkspaceRecoveryTx(
  tx: Database,
  input: PublicRecoveryScope,
  session: typeof schema.sessions.$inferSelect,
  request: WorkspaceRecoveryRequest,
  operator: boolean,
): Promise<SandboxRecoveryResponse> {
  const members = await sandboxGroupMembersTx(tx, {
    ...input,
    sandboxGroupId: session.sandboxGroupId,
  });
  if (request.action === "continue_fresh" && !operator) {
    if (!input.canControlMember || members.length === 0)
      throw new SandboxRecoveryConflictError("Control of the complete sandbox group is required");
    for (const member of members) {
      if (!(await input.canControlMember(tx, member.id)))
        throw new SandboxRecoveryConflictError("Control of the complete sandbox group is required");
    }
  }
  await lockSessionEventWriteRows(tx, {
    rowProjection: "event",
    workspaceId: input.workspaceId,
    controlLock: "none",
    sessionIds: members.map((member) => member.id),
  });
  const reserved = await reserveSessionCommandReceipt(tx, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    targetSessionId: input.sessionId,
    targetTurnId: null,
    actor: { type: operator ? "service" : "human", subjectId: input.subjectId },
    action: "sandbox.recovery.request",
    operationKey: request.operationId,
    canonicalRequestHash: canonicalSessionCommandHash(request),
  });
  if (reserved.replay)
    return { ...SandboxRecoveryResponse.parse(reserved.receipt.result), outcome: "replayed" };
  await lockSandboxLeaseAdmission(tx, input.workspaceId, session.sandboxGroupId);
  const [row] = await tx.execute<LeaseRow>(sql`select * from sandbox_leases
    where workspace_id = ${input.workspaceId} and sandbox_group_id = ${session.sandboxGroupId} for update`);
  if (
    !row ||
    (session.activeSandboxId !== null && session.activeSandboxId !== session.sandboxGroupId) ||
    canonicalSessionCommandHash(recoveryTargetForSession(row, session)) !==
      canonicalSessionCommandHash(request.target)
  )
    throw new SandboxRecoveryConflictError("Recovery selection changed; review its current status");
  const projection = await currentWorkspaceRecoveryProjection(tx, input, row, session, operator);
  if (
    !projection ||
    (request.action === "retry" ? !projection.retryAvailable : !projection.freshWorkspaceAvailable)
  )
    throw new SandboxRecoveryConflictError(
      "Recovery is not available until the sandbox group is quiescent and authorized",
    );
  const recovery = recoveryStateFromLeaseRow(row);
  const now = (await transactionNow(tx)).toISOString();
  const fresh = request.action === "continue_fresh";
  await tx.insert(schema.auditEvents).values(
    withLosslessContentWriteVersion(
      {
        id: request.operationId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.subjectId,
        action: fresh ? FRESH_WORKSPACE_RECOVERY_ACTION : "sandbox.archive_recovery.retried",
        targetType: "sandbox_group",
        targetId: row.sandbox_group_id,
        metadata: {
          version: 1,
          leaseId: row.id,
          leaseEpoch: Number(row.lease_epoch),
          sessionId: session.id,
          workspaceGeneration: Number(row.workspace_generation),
          archiveGeneration:
            row.archive_generation === null ? null : Number(row.archive_generation),
          archiveRevision: recovery.archive.current?.revision ?? null,
          previousRecovery: recovery,
          previousPublicRecovery: row.public_recovery,
          groupSessionCount: members.length,
          operator,
          ...(fresh ? { freshWorkspace: true, reason: "restore_abandoned", lostAt: now } : {}),
        },
      },
      "metadata",
      "metadataCodecVersion",
    ),
  );
  if (fresh) {
    await writeAutomaticRecoveryReceiptsTx(tx, {
      ...input,
      row,
      operationId: request.operationId,
      initiatingSessionId: session.id,
      currentSessionId: session.id,
      actor: { type: operator ? "service" : "human", subjectId: input.subjectId },
      members,
      lane: {
        kind: "fresh_workspace",
        state: "authorized",
        operationId: request.operationId,
        initiatingSessionId: session.id,
        reason: "restore_abandoned",
        lostAt: now,
      },
    });
    const marker: FreshWorkspaceRecoveryMarker = {
      version: 1,
      operationId: request.operationId,
      sessionId: session.id,
      status: "accepted",
      authorizedAt: now,
      source: "explicit",
      ...(recovery.archive.current?.revision
        ? { abandonedRevision: recovery.archive.current.revision }
        : {}),
    };
    await tx.execute(sql`update sandbox_leases set public_recovery = null,
      resume_state = (coalesce(resume_state, '{}'::jsonb) #- '{opengeniRecovery,lateArchiveCapture}') ||
        ${JSON.stringify({ [FRESH_WORKSPACE_RECOVERY_KEY]: marker })}::jsonb,
      updated_at = now() where id = ${row.id}`);
    await withCompleteSandboxGroupScope(tx, () =>
      appendSessionEventToSandboxGroup(tx, input.workspaceId, row.sandbox_group_id, {
        type: "sandbox.recovery.selected",
        payload: {
          operationId: request.operationId,
          mode: "fresh_workspace",
          text: "An empty workspace was selected for this chat and any chats sharing it. Previous files were not restored. The old archive is retained; conversations and changes outside the workspace are unchanged. No commands were replayed.",
        },
      }),
    );
  } else {
    const pending: SandboxRecoveryState = {
      ...recovery,
      restore: {
        status: "pending",
        rematerializationId: null,
        selectedRevision: null,
        startedAt: null,
        completedAt: null,
      },
      workspace: { status: "not_ready", verifiedRevision: null, verifiedAt: null },
    };
    await tx.execute(sql`update sandbox_leases set
      resume_state = ${JSON.stringify({
        ...resumeStateWithRecovery(row.resume_state, pending),
        opengeniWorkspaceRecoveryRequest: {
          operationId: request.operationId,
          sessionId: session.id,
        },
      })}::jsonb,
      updated_at = now() where id = ${row.id}`);
  }
  const result: SandboxRecoveryResponse = {
    outcome: "accepted",
    operationId: request.operationId,
    recovery: {
      version: 1,
      status: "consent_accepted",
      reason: fresh ? "fresh_workspace_selected" : "archive_retry_selected",
      checkpoint: null,
      operationId: request.operationId,
    },
  };
  await updateSessionCommandReceiptResult(tx, reserved.receipt.id, { result });
  return result;
}

/** Operator-controlled database access is the authority boundary. Shares the
 * exact human recovery transaction and never edits archive bytes/generations. */
export async function readSandboxWorkspaceRecoveryAsOperator(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; subjectId: string },
): Promise<SandboxRecoveryProjection | null> {
  return withRlsContext(db, input, async (tx) => {
    const [session] = await tx
      .select()
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.accountId, input.accountId),
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      );
    if (!session) return null;
    const [row] = await tx.execute<LeaseRow>(sql`select * from sandbox_leases
      where workspace_id = ${input.workspaceId} and sandbox_group_id = ${session.sandboxGroupId}`);
    return row ? currentWorkspaceRecoveryProjection(tx, input, row, session, true) : null;
  });
}

export async function recoverSandboxWorkspaceAsOperator(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    subjectId: string;
    request: WorkspaceRecoveryRequest;
  },
): Promise<SandboxRecoveryResponse> {
  if (!input.subjectId.trim())
    throw new SandboxRecoveryConflictError("An identified operator is required");
  return withRlsContext(
    db,
    input,
    async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`organization-membership:${input.accountId}`}, 0))`,
      );
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`session-tenancy:${input.workspaceId}`}, 0))`,
      );
      await lockWorkspaceInferenceControl(tx, input.workspaceId, "update");
      const locks = await lockSessionEventWriteRows(tx, {
        workspaceId: input.workspaceId,
        controlLock: "none",
        sessionIds: [input.sessionId],
      });
      const session = locks.sessions[0];
      if (!session || session.accountId !== input.accountId)
        throw new SandboxRecoveryConflictError("Session is unavailable");
      return applySandboxWorkspaceRecoveryTx(tx, input, session, input.request, true);
    },
    undefined,
    "none",
  );
}

export type AutomaticSandboxRecoveryAuthorization =
  | { status: "not_eligible" }
  | {
      status: "authorized" | "already_authorized";
      lane: "checkpoint";
      selection: SandboxCheckpointSelection;
      groupSessionCount: number;
    }
  | {
      status: "authorized" | "already_authorized";
      lane: "fresh_workspace";
      operationId: string;
      reason: SandboxFreshWorkspaceReason;
      lostAt: string;
      groupSessionCount: number;
    };

type SessionCommandActorInput = Parameters<typeof reserveSessionCommandReceipt>[1]["actor"];

/** One immutable warning receipt per group member for the exact decision.
 * The deciding attempt is the actor for its own session; every other member
 * is attributed to the system recovery subject. Members created after the
 * decision receive the same receipt on their next turn start. */
async function writeAutomaticRecoveryReceiptsTx(
  tx: Database,
  input: {
    accountId: string;
    workspaceId: string;
    row: LeaseRow;
    lane: Exclude<AutomaticRecoveryLane, { kind: "unavailable" }>;
    operationId: string;
    initiatingSessionId: string;
    currentSessionId: string;
    actor: SessionCommandActorInput;
    members: SandboxGroupMember[];
  },
): Promise<void> {
  const action =
    input.lane.kind === "checkpoint"
      ? "sandbox.recovery.automatic"
      : "sandbox.recovery.fresh_workspace";
  await withCompleteSandboxGroupScope(tx, async () => {
    const existing = await rawRows<{ target_session_id: string }>(
      tx,
      sql`select target_session_id from session_command_receipts
        where workspace_id = ${input.workspaceId} and action = ${action}
          and result->>'operationId' = ${input.operationId}`,
    );
    const covered = new Set(existing.map((receipt) => receipt.target_session_id));
    const shared = input.members.length > 1;
    for (const member of input.members) {
      if (covered.has(member.id)) continue;
      const actor: SessionCommandActorInput =
        member.id === input.currentSessionId
          ? input.actor
          : { type: "service", subjectId: AUTOMATIC_SANDBOX_RECOVERY_SUBJECT };
      if (input.lane.kind === "checkpoint") {
        const checkpoint = SandboxCheckpointSelection.parse({
          ...input.lane.selection,
          sessionId: member.id,
          routeEpoch: member.activeEpoch,
          authorityEpoch: member.authorityEpoch,
        });
        await reserveSessionCommandReceipt(tx, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          targetSessionId: member.id,
          targetTurnId: null,
          actor,
          action,
          operationKey: input.operationId,
          canonicalRequestHash: canonicalSessionCommandHash(checkpoint),
          initialResult: {
            operationId: input.operationId,
            checkpoint,
            ...(shared ? { scope: "shared", initiatingSessionId: input.initiatingSessionId } : {}),
          },
        });
        continue;
      }
      const freshWorkspace = SandboxFreshWorkspaceRecovery.parse({
        version: 1,
        sessionId: member.id,
        sandboxGroupId: input.row.sandbox_group_id,
        leaseId: input.row.id,
        leaseEpoch: Number(input.row.lease_epoch),
        workspaceGeneration: Number(input.row.workspace_generation),
        archiveGeneration:
          input.row.archive_generation === null ? null : Number(input.row.archive_generation),
        lostAt: input.lane.lostAt,
        reason: input.lane.reason,
      });
      await reserveSessionCommandReceipt(tx, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        targetSessionId: member.id,
        targetTurnId: null,
        actor,
        action,
        operationKey: input.operationId,
        canonicalRequestHash: canonicalSessionCommandHash(freshWorkspace),
        initialResult: {
          operationId: input.operationId,
          freshWorkspace,
          initiatingSessionId: input.initiatingSessionId,
        },
      });
    }
  });
}

/** Turn-start-only continuity after definitive managed-provider loss. This is
 * system policy, never a fabricated human consent or permission to replay an
 * operation. It selects the latest verified checkpoint when the restore path
 * can use it, otherwise a new EMPTY workspace, for the complete sandbox group
 * at once. No box is created here; rematerialization rechecks the exact
 * decision before publishing a usable sandbox. */
export async function authorizeAutomaticSandboxCheckpointRecovery(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    attemptId: string;
  },
): Promise<AutomaticSandboxRecoveryAuthorization> {
  return withRlsContext(db, input, async (tx) => {
    // Healthy turns, including the ordinary idle-drained resume of a complete
    // archive (`not_created`/`pending`), must not acquire a workspace-wide
    // inference or session write lock just to discover that no system recovery
    // is needed. Only an incomplete archive with a loss-shaped provider record
    // can ever be decided (see automaticRecoveryLaneTx/providerLossEvidenceTx).
    const [candidate] = await rawRows<{ present: boolean }>(
      tx,
      sql`select exists(select 1 from sessions session
        join sandbox_leases lease on lease.workspace_id = session.workspace_id
          and lease.sandbox_group_id = session.sandbox_group_id
        where session.account_id = ${input.accountId}
          and session.workspace_id = ${input.workspaceId}
          and session.id = ${input.sessionId}
          and ((lease.liveness = 'cold'
              and (lease.archive_generation is null
                or lease.archive_generation < lease.workspace_generation)
              and (lease.resume_state #>> '{opengeniRecovery,provider,status}' = 'missing'
                or lease.resume_state ? ${PROVIDER_LOSS_KEY}
                or lease.resume_state #>> '{opengeniRecovery,provider,diagnostic}'
                  = ${REPLACEMENT_FAILED_DIAGNOSTIC})
              and lease.resume_state #>> '{opengeniRecovery,provider,status}' in ('missing', 'not_created')
              and lease.resume_state #>> '{opengeniRecovery,restore,status}' in
                ('degraded', 'unrecoverable', 'pending'))
            -- A pending decision still delivers receipts to members that
            -- joined after it, including while its box is being created.
            or (lease.liveness in ('cold', 'warming') and (
              lease.resume_state #>> '{opengeniAutomaticCheckpointRecovery,status}' = 'accepted'
              or lease.resume_state #>> '{opengeniFreshWorkspaceRecovery,status}' = 'accepted')))) as present`,
    );
    if (!candidate?.present) return { status: "not_eligible" };
    await lockWorkspaceInferenceControl(tx, input.workspaceId, "update");
    const [session] = await tx
      .select()
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.accountId, input.accountId),
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      )
      .for("update");
    if (!session) return { status: "not_eligible" };
    const [attempt] = await tx
      .select()
      .from(schema.sessionTurnAttempts)
      .where(
        and(
          eq(schema.sessionTurnAttempts.accountId, input.accountId),
          eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
          eq(schema.sessionTurnAttempts.sessionId, input.sessionId),
          eq(schema.sessionTurnAttempts.id, input.attemptId),
        ),
      );
    if (
      !attempt ||
      !["claimed", "running"].includes(attempt.state) ||
      attempt.quiescedAt !== null ||
      session.activeTurnId !== attempt.turnId ||
      session.authorityEpoch !== attempt.authorityEpoch ||
      session.visibility !== attempt.authorityVisibility ||
      session.ownerOrganizationMembershipId !== attempt.authorityOwnerOrganizationMembershipId
    )
      return { status: "not_eligible" };
    await lockSandboxLeaseAdmission(tx, input.workspaceId, session.sandboxGroupId);
    const [row] = await tx.execute<LeaseRow>(sql`select * from sandbox_leases
      where workspace_id = ${input.workspaceId} and sandbox_group_id = ${session.sandboxGroupId}
      for update`);
    if (!row) return { status: "not_eligible" };
    const lane = await automaticRecoveryLaneTx(tx, row, session);
    if (lane.kind === "unavailable") return { status: "not_eligible" };
    const members = await sandboxGroupMembersTx(tx, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sandboxGroupId: row.sandbox_group_id,
    });
    if (!members.some((member) => member.id === session.id)) return { status: "not_eligible" };
    const actor: SessionCommandActorInput = {
      type: "agent_attempt",
      attemptId: input.attemptId,
      sessionId: input.sessionId,
      turnId: attempt.turnId,
      executionGeneration: attempt.executionGeneration,
    };
    const result = (
      status: "authorized" | "already_authorized",
      operationId: string,
    ): AutomaticSandboxRecoveryAuthorization =>
      lane.kind === "checkpoint"
        ? {
            status,
            lane: "checkpoint",
            selection: lane.selection,
            groupSessionCount: members.length,
          }
        : {
            status,
            lane: "fresh_workspace",
            operationId,
            reason: lane.reason,
            lostAt: lane.lostAt,
            groupSessionCount: members.length,
          };
    if (lane.state === "authorized") {
      // The durable decision is reused, not re-evaluated against quiescence.
      await writeAutomaticRecoveryReceiptsTx(tx, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        row,
        lane,
        operationId: lane.operationId!,
        initiatingSessionId: lane.initiatingSessionId ?? input.sessionId,
        currentSessionId: input.sessionId,
        actor,
        members,
      });
      return result("already_authorized", lane.operationId!);
    }
    const blockers = await sandboxGroupRecoveryBlockersTx(tx, {
      row,
      sessionId: input.sessionId,
      attemptId: input.attemptId,
    });
    if (blockers.lease || blockers.current || blockers.others) return { status: "not_eligible" };

    const operationId = crypto.randomUUID();
    const recovery = recoveryStateFromLeaseRow(row);
    const priorAutomatic = automaticCheckpointMarker(row.resume_state);
    if (lane.kind === "checkpoint") {
      const selection = lane.selection;
      await tx.insert(schema.auditEvents).values(
        withLosslessContentWriteVersion(
          {
            id: operationId,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: "opengeni:automatic-checkpoint-recovery",
            action: "sandbox.automatic_checkpoint_recovery.authorized",
            targetType: "sandbox_group",
            targetId: row.sandbox_group_id,
            metadata: {
              version: 1,
              leaseId: row.id,
              leaseEpoch: selection.leaseEpoch,
              workspaceGeneration: selection.workspaceGeneration,
              archiveGeneration: selection.archiveGeneration,
              selectedRevision: selection.revision,
              artifactId: selection.artifactId,
              sessionId: input.sessionId,
              attemptId: input.attemptId,
              automaticHistoricalCheckpoint: true,
              providerMissingBeforeCapture: true,
              groupSessionCount: members.length,
              attempt: lane.attempt,
              ...(lane.loss ? { providerLoss: lane.loss } : {}),
              ...(priorAutomatic ? { supersededAutomaticRecovery: priorAutomatic } : {}),
            },
          },
          "metadata",
          "metadataCodecVersion",
        ),
      );
      await tx.execute(sql`select opengeni_private.record_sandbox_recovery_operator_event(
        ${operationId}::uuid, 'checkpoint_fallback_selected')`);
      await writeAutomaticRecoveryReceiptsTx(tx, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        row,
        lane,
        operationId,
        initiatingSessionId: input.sessionId,
        currentSessionId: input.sessionId,
        actor,
        members,
      });
      // The decision also pins its loss evidence, so a failed restore of the
      // selected checkpoint cannot erase why this lineage is recoverable.
      await tx.execute(sql`update sandbox_leases set
        resume_state = coalesce(resume_state, '{}'::jsonb) || ${JSON.stringify({
          opengeniHistoricalArchiveRecoveryId: operationId,
          opengeniAutomaticCheckpointRecovery: {
            operationId,
            sessionId: input.sessionId,
            status: "accepted",
            attempt: lane.attempt,
            // The verified warm commit tells the people in the group which
            // save their files came back from (see commitWarmingToWarm).
            capturedAt: selection.capturedAt,
          },
          ...(lane.loss ? { [PROVIDER_LOSS_KEY]: lane.loss } : {}),
        })}::jsonb,
        updated_at = now()
        where id = ${row.id} and liveness = 'cold' and lease_epoch = ${selection.leaseEpoch}`);
      return result("authorized", operationId);
    }

    await tx.insert(schema.auditEvents).values(
      withLosslessContentWriteVersion(
        {
          id: operationId,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: AUTOMATIC_SANDBOX_RECOVERY_SUBJECT,
          action: FRESH_WORKSPACE_RECOVERY_ACTION,
          targetType: "sandbox_group",
          targetId: row.sandbox_group_id,
          // The lost workspace's full recovery evidence stays on the lease and
          // its checkpoint artifacts; this receipt names what was abandoned.
          metadata: {
            version: 1,
            freshWorkspace: true,
            providerMissing: true,
            leaseId: row.id,
            leaseEpoch: Number(row.lease_epoch),
            workspaceGeneration: Number(row.workspace_generation),
            archiveGeneration:
              row.archive_generation === null ? null : Number(row.archive_generation),
            reason: lane.reason,
            lostAt: lane.lostAt,
            sessionId: input.sessionId,
            attemptId: input.attemptId,
            groupSessionCount: members.length,
            providerDiagnostic: recovery.provider.diagnostic ?? null,
            restoreStatus: recovery.restore.status,
            restoreFailureCode: recovery.restore.failureCode ?? null,
            archiveStatus: recovery.archive.status,
            archiveRevision: recovery.archive.current?.revision ?? null,
            currentCheckpointArtifactId: row.current_checkpoint_artifact_id,
            previousCheckpointArtifactId: row.previous_checkpoint_artifact_id,
            ...(lane.loss ? { providerLoss: lane.loss } : {}),
            ...(recovery.lateArchiveCapture
              ? { retiredLateArchiveCapture: recovery.lateArchiveCapture }
              : {}),
            ...(priorAutomatic ? { supersededAutomaticRecovery: priorAutomatic } : {}),
          },
        },
        "metadata",
        "metadataCodecVersion",
      ),
    );
    await tx.execute(sql`select opengeni_private.record_sandbox_recovery_operator_event(
      ${operationId}::uuid, 'fresh_workspace_selected')`);
    await writeAutomaticRecoveryReceiptsTx(tx, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      row,
      lane,
      operationId,
      initiatingSessionId: input.sessionId,
      currentSessionId: input.sessionId,
      actor,
      members,
    });
    const marker: FreshWorkspaceRecoveryMarker = {
      version: 1,
      operationId,
      sessionId: input.sessionId,
      status: "accepted",
      authorizedAt: new Date().toISOString(),
      ...(freshWorkspaceRecoveryMarker(row.resume_state)?.abandonedRevision
        ? { abandonedRevision: freshWorkspaceRecoveryMarker(row.resume_state)!.abandonedRevision }
        : {}),
    };
    // The decision retires any late-capture receipt in the same commit, so a
    // capture of the lost generation can no longer land behind the empty box.
    await tx.execute(sql`update sandbox_leases set
      resume_state = (coalesce(resume_state, '{}'::jsonb) #- '{opengeniRecovery,lateArchiveCapture}')
        || ${JSON.stringify({
          [FRESH_WORKSPACE_RECOVERY_KEY]: marker,
          ...(lane.loss ? { [PROVIDER_LOSS_KEY]: lane.loss } : {}),
        })}::jsonb,
      resume_backend_id = coalesce(resume_backend_id, backend),
      updated_at = now()
      where id = ${row.id} and liveness = 'cold' and lease_epoch = ${Number(row.lease_epoch)}`);
    return result("authorized", operationId);
  });
}

/** True once any empty-workspace decision was delivered to this session. A
 * spawner must then never restore a per-session legacy archive: that session
 * was told its pre-loss files are gone, whatever the lease marker says now. */
export async function sessionHoldsFreshWorkspaceRecovery(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  return withWorkspaceRls(db, workspaceId, async (tx) => {
    const [row] = await rawRows<{ present: boolean }>(
      tx,
      sql`select exists(select 1 from session_command_receipts
        where workspace_id = ${workspaceId} and target_session_id = ${sessionId}
          and action = 'sandbox.recovery.fresh_workspace') as present`,
    );
    return row?.present === true;
  });
}

/** These warnings are outside compactable history and survive ordinary context
 * reconstruction. Receipts describe decisions, never unverified restore success. */
export async function getSandboxRecoveryDiscontinuity(
  db: Database,
  workspaceId: string,
  sessionId: string,
  projection: "all" | "legacy_instructions" | "explicit_notice" = "all",
): Promise<string | null> {
  return readInWorkspace(db, workspaceId, async (tx) => {
    const rows = await tx
      .select({
        action: schema.sessionCommandReceipts.action,
        result: schema.sessionCommandReceipts.result,
      })
      .from(schema.sessionCommandReceipts)
      .where(
        and(
          eq(schema.sessionCommandReceipts.workspaceId, workspaceId),
          eq(schema.sessionCommandReceipts.targetSessionId, sessionId),
          inArray(schema.sessionCommandReceipts.action, [
            "sandbox.recovery.consent",
            "sandbox.recovery.automatic",
            "sandbox.recovery.fresh_workspace",
          ]),
          projection === "explicit_notice"
            ? sql`${schema.sessionCommandReceipts.action} = 'sandbox.recovery.fresh_workspace'
                and ${schema.sessionCommandReceipts.result} #>> '{freshWorkspace,reason}' = 'restore_abandoned'`
            : projection === "legacy_instructions"
              ? sql`not (${schema.sessionCommandReceipts.action} = 'sandbox.recovery.fresh_workspace'
                  and coalesce(${schema.sessionCommandReceipts.result} #>> '{freshWorkspace,reason}', '') = 'restore_abandoned')`
              : undefined,
        ),
      )
      .orderBy(desc(schema.sessionCommandReceipts.createdAt))
      .limit(1);
    if (!rows[0]) return null;
    if (rows[0].action === "sandbox.recovery.fresh_workspace") {
      return freshWorkspaceSandboxRecoveryDiscontinuity(
        SandboxFreshWorkspaceRecovery.parse(rows[0].result.freshWorkspace),
      );
    }
    if (rows[0].action === "sandbox.recovery.automatic") {
      const selection = SandboxCheckpointSelection.parse(rows[0].result.checkpoint);
      return automaticSandboxRecoveryDiscontinuity(
        selection,
        rows[0].result.scope === "shared" ? "shared" : "session",
      );
    }
    const receipt = SandboxRecoveryResponse.parse(rows[0].result);
    return receipt.recovery.checkpoint
      ? sandboxRecoveryDiscontinuity(receipt.recovery.checkpoint)
      : null;
  });
}
