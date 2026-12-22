import {
  type ModalCheckpointProviderBinding,
  canonicalModalCheckpointProviderBinding,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import * as schema from "../schema";
import type { Database } from "../database";
import { lockTurnAttemptWriteFenceTx } from "../session-attempt-fence";
import {
  sessionAttemptPendingWritersSql,
  sessionMayAwaitQuiescenceSql,
  sessionQuiescenceCandidateAttemptIdsSql,
} from "../session-attempt-writers";
import { lockSessionEventWriteRows } from "../session-control/write-lock";

// §4.8b — persist the /workspace snapshot archive onto the lease BEFORE the
// reaper terminates a drained box (sandbox-file-persistence). The reaper, after
// resuming the live box and capturing `session.persistWorkspace()` (a base64
// snapshot-ref / tar archive), CAS-folds it onto the lease's resume_state under
// the SAME epoch fence confirmDrainCold uses (draining AND refcount=0 AND
// lease_epoch=expected). Folding it into resume_state.sessionState.workspaceArchive
// means a later cold-restore (establishSandboxSessionFromEnvelope) reads it back
// off the same envelope it already deserializes. confirmDrainCold retains only
// this archive/recovery projection after provider teardown, excluding stale live
// provider state.
//
// When workspaceArchive is null this function acts as a PURE CAS-GATE: it checks
// (draining AND refcount=0 AND epoch=expected) under a FOR UPDATE lock and returns
// wrote:true/false WITHOUT writing anything. This is useful to prove that no
// re-arm raced an external action, but it does not itself license deleting a
// resumable cloud box without a verified capture.
//
// Returns `wrote:false` when the CAS missed (re-armed / newer epoch / vanished);
// the caller must NOT terminate because the box is wanted again. Provider-native
// object deletion is never returned to this caller: artifact-ledger GC owns it.
// The fence is the split-brain guard: a stale-epoch reaper writes ZERO rows and
// is told not to terminate.
export class SandboxWorkspaceMutationFencedError extends Error {
  readonly name: string = "SandboxWorkspaceMutationFencedError";

  constructor(
    public readonly code:
      | "attempt_fenced"
      | "holder_fenced"
      | "lease_fenced"
      // The lease still matches the writer's exact epoch/instance/backend, but
      // a provider-deadline/operator rotation was requested: new mutations are
      // fenced only until the current holders checkpoint and the cold
      // successor is elected. Distinct from `lease_fenced` (a genuine
      // epoch/instance/backend mismatch) so callers can hand the turn to the
      // orderly rotation path instead of treating the box as lost.
      | "rotation_in_progress"
      | "route_fenced"
      | "process_fenced"
      | "capture_in_progress"
      | "admission_fenced"
      | "operation_invalid"
      | "generation_exhausted"
      // The writer predates migration 0277 and therefore carries no recorded
      // authority. Nothing may invent one, so a NEW mutation is refused; the
      // live provider process behind it is deliberately left running.
      | "authority_unattributed"
      // The exact grant identity behind this writer is no longer active.
      | "authority_revoked",
    message: string,
    /** Remaining exact archive-capture budget projected by PostgreSQL. This is
     * observational wait input only; it never licenses capture takeover. */
    public readonly captureRemainingMs: number | null = null,
  ) {
    super(message);
  }
}

/** An operation named a durable retained process that has already reached a
 * terminal state. This remains a fence—the provider must not be called again
 * and contradictory proof must not overwrite durable truth—but carries the
 * existing terminal result so routing can reconcile a concurrent settlement
 * or report completion/loss instead of presenting a retryable platform failure
 * for a handle that can never become active again. */
export class SandboxRetainedProcessTerminalError extends SandboxWorkspaceMutationFencedError {
  readonly name = "SandboxRetainedProcessTerminalError";

  constructor(
    public readonly state: "exited" | "lost",
    public readonly exitCode: number | null,
  ) {
    super(
      "process_fenced",
      `Workspace mutation rejected because the retained process already ${state}`,
    );
  }
}

export type SandboxWorkspaceMutationAdmission = {
  id: string;
  leaseId: string;
  sandboxGroupId: string;
  sessionId: string;
  actorKind: "turn" | "direct" | "process";
  actorId: string;
  holderKind: "turn" | "direct" | "process";
  holderId: string;
  leaseEpoch: number;
  providerBackend: string;
  providerInstanceId: string;
  routeKind: "home" | "active";
  routeTargetId: string | null;
  routeEpoch: number;
  workspaceGeneration: number;
};

export type SandboxWorkspaceMutationProviderOutcome = "resolved" | "rejected";

/** Evidence from a committed exact admission settlement. It establishes the
 * physical provider outcome only; mutable output authority remains rejected. */
export type SandboxWorkspaceMutationPhysicalSettlement = Readonly<{
  accountId: string;
  workspaceId: string;
  admission: Readonly<SandboxWorkspaceMutationAdmission>;
  operation: string;
  outcome: "resolved";
}>;

/** Durable terminal truth of the retained process whose concurrent settlement
 * fenced a physically settled mutation's output. */
export type SandboxRetainedProcessTerminalState = Readonly<{
  state: "exited" | "lost";
  exitCode: number | null;
}>;

/** The exact provider outcome committed before its output failed an acceptance
 * fence. A generic admission fence or failed transaction carries no receipt.
 * This error never authorizes accepting output or replaying provider work. */
export class SandboxWorkspaceMutationOutputRejectedError extends SandboxWorkspaceMutationFencedError {
  readonly name = "SandboxWorkspaceMutationOutputRejectedError";
  readonly physicalSettlement: SandboxWorkspaceMutationPhysicalSettlement;
  /** Non-null only when the fence was the retained process itself having
   * already reached a durable terminal state (for example the reaper settled
   * the exit between admission and settlement). The output stays rejected;
   * callers may report this stored terminal truth instead of failing. */
  readonly retainedProcessTerminal: SandboxRetainedProcessTerminalState | null;

  constructor(
    code: SandboxWorkspaceMutationFencedError["code"],
    message: string,
    physicalSettlement: SandboxWorkspaceMutationPhysicalSettlement,
    retainedProcessTerminal: SandboxRetainedProcessTerminalState | null = null,
  ) {
    super(code, message);
    this.physicalSettlement = Object.freeze({
      ...physicalSettlement,
      admission: Object.freeze({ ...physicalSettlement.admission }),
    });
    this.retainedProcessTerminal = retainedProcessTerminal
      ? Object.freeze({
          state: retainedProcessTerminal.state,
          exitCode: retainedProcessTerminal.exitCode,
        })
      : null;
  }

  matchesPhysicalSettlement(input: {
    accountId: string;
    workspaceId: string;
    admission: SandboxWorkspaceMutationAdmission;
    operation: string;
    outcome: SandboxWorkspaceMutationProviderOutcome;
  }): boolean {
    return isDeepStrictEqual(this.physicalSettlement, input);
  }
}

export type SandboxRetainedProcessState = "active" | "exited" | "lost";

export type SandboxRetainedProcess = {
  id: string;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  leaseId: string;
  sandboxGroupId: string;
  parentAdmissionId: string;
  holderId: string;
  ownerActorKind: "turn" | "direct";
  ownerActorId: string;
  ownerTurnId: string | null;
  ownerAttemptId: string | null;
  ownerExecutionGeneration: number | null;
  leaseEpoch: number;
  providerBackend: string;
  providerInstanceId: string;
  providerBindingKey: string | null;
  providerBinding: ModalCheckpointProviderBinding | null;
  routeKind: "home" | "active";
  routeTargetId: string | null;
  routeEpoch: number;
  providerSessionId: number;
  state: SandboxRetainedProcessState;
  exitCode: number | null;
  settlementReason: string | null;
  startedAt: string;
  settledAt: string | null;
  reconcileAfter: string;
  reconcileClaimId: string | null;
  reconcileClaimedAt: string | null;
  reconcileAttempts: number;
  lastReconcileOutcome: string | null;
  cancellationRequestedAt: string | null;
  cancellationReason: string | null;
  deadlineCancellationRequestedAt: string | null;
  reconcileProofOutcome: "exited" | "lost" | null;
  reconcileProofExitCode: number | null;
  reconcileProofReason:
    | "provider_exit_banner"
    | "provider_session_lost_banner"
    | "provider_instance_not_found"
    | "provider_instance_terminated"
    | null;
  reconcileProofObservedAt: string | null;
  /** An internal process the platform owns (migration 2075): a workspace
   * file transfer job, which the reconciler settles by sweeping the box. */
  purpose?: "workspace_transfer" | null;
  /** For a workspace import job: its partial file in the workspace, removed
   * by the reconciler if the job is lost with its private directory. */
  transferPartialPath?: string | null;
};

export type RetainedProcessProviderProof =
  | { outcome: "exited"; exitCode: number; reason: "provider_exit_banner" }
  | {
      outcome: "lost";
      exitCode: null;
      reason:
        | "provider_session_lost_banner"
        | "provider_instance_not_found"
        | "provider_instance_terminated";
    };

export type SandboxRetainedProcessIdentity = Pick<
  SandboxRetainedProcess,
  | "leaseId"
  | "sandboxGroupId"
  | "parentAdmissionId"
  | "holderId"
  | "leaseEpoch"
  | "providerBackend"
  | "providerInstanceId"
  | "routeKind"
  | "routeTargetId"
  | "routeEpoch"
  | "providerSessionId"
>;

export type SandboxRetainedProcessReconciliationClaim = {
  process: SandboxRetainedProcess;
  claimId: string;
  ownerState: string;
  ownerAttemptOutcome: string | null;
};

export type ActiveRetainedProcessOwnerCount = {
  ownerState: string;
  activeCount: number;
  terminalOwnerCount: number;
};

export type ExpiredDrainingSandboxLeaseCount = {
  backend: string;
  ageBucket: "lt_5m" | "5m_1h" | "1h_1d" | "gte_1d";
  count: number;
};

export function retainedProcessSettlementIdentity(
  process: SandboxRetainedProcess,
): SandboxRetainedProcessIdentity {
  return {
    leaseId: process.leaseId,
    sandboxGroupId: process.sandboxGroupId,
    parentAdmissionId: process.parentAdmissionId,
    holderId: process.holderId,
    leaseEpoch: process.leaseEpoch,
    providerBackend: process.providerBackend,
    providerInstanceId: process.providerInstanceId,
    routeKind: process.routeKind,
    routeTargetId: process.routeTargetId,
    routeEpoch: process.routeEpoch,
    providerSessionId: process.providerSessionId,
  };
}

export function retainedProcessReconciliationProof(
  process: SandboxRetainedProcess,
): RetainedProcessProviderProof | null {
  if (
    process.reconcileProofOutcome === "exited" &&
    process.reconcileProofReason === "provider_exit_banner" &&
    process.reconcileProofExitCode !== null
  ) {
    return {
      outcome: "exited",
      exitCode: process.reconcileProofExitCode,
      reason: "provider_exit_banner",
    };
  }
  if (
    process.reconcileProofOutcome === "lost" &&
    (process.reconcileProofReason === "provider_session_lost_banner" ||
      process.reconcileProofReason === "provider_instance_not_found" ||
      process.reconcileProofReason === "provider_instance_terminated")
  ) {
    return {
      outcome: "lost",
      exitCode: null,
      reason: process.reconcileProofReason,
    };
  }
  return null;
}

/** Durable promotion committed before a mutable route/turn authority check
 * rejected the provider output. The process identity is safe to hand to the
 * exact-backend cancellation path; callers must still reject the output and
 * must never replay the provider mutation. */
export class SandboxRetainedProcessPromotionFencedError extends SandboxWorkspaceMutationFencedError {
  readonly name = "SandboxRetainedProcessPromotionFencedError";

  constructor(
    code:
      | "attempt_fenced"
      | "holder_fenced"
      | "lease_fenced"
      | "route_fenced"
      | "process_fenced"
      | "admission_fenced"
      | "authority_unattributed"
      | "authority_revoked",
    message: string,
    public readonly process: SandboxRetainedProcess,
  ) {
    super(code, message);
  }
}

export type SandboxWorkspaceMutationSettlementResult =
  | { failure: null }
  | {
      failure:
        | "admission_fenced"
        | "attempt_fenced"
        | "holder_fenced"
        | "lease_fenced"
        | "route_fenced"
        | "process_fenced"
        | "authority_unattributed"
        | "authority_revoked";
      detail: string;
      physicallySettled?: true;
      retainedProcessTerminal?: SandboxRetainedProcessTerminalState;
    };

export type TurnWorkspaceMutationAuthority = {
  kind: "turn";
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  executionGeneration: number;
  attemptId: string;
  holderId: string;
  sandboxGroupId: string;
  expectedEpoch: number;
  expectedInstanceId: string;
  routeKind: "home" | "active";
  routeTargetId: string | null;
  routeEpoch?: number;
};

export type DirectWorkspaceMutationAuthority = {
  kind: "direct";
  accountId: string;
  workspaceId: string;
  sessionId: string;
  requestId: string;
  holderId: string;
  sandboxGroupId: string;
  expectedEpoch: number;
  expectedInstanceId: string;
  routeKind: "active";
  routeTargetId: string | null;
  routeEpoch: number;
  /** The exact authenticated principal that drove this API request. A direct
   * writer has no frozen turn snapshot, so this is its only causal identity and
   * it is required: an unattributed direct mutation is refused. */
  initiatorSubjectId: string;
};

/** Identity-and-epoch attribution recorded with an admitted workspace writer
 * (migration 0277). Never contains a secret value. */
type AdmittedWorkspaceMutationAuthority = {
  /** `legacy_unattributed` is honest, not broken: a turn frozen before
   * migration 0096 has no causal initiator to copy, and inventing one would be
   * exactly the ownership inference this authority model forbids. */
  initiatorKind: "subject" | "service" | "legacy_unattributed";
  initiatorSubjectId: string;
  initiatingHumanSubjectId: string | null;
  initiatorOrganizationMembershipId: string | null;
  initiatorAuthorizationRevision: number | null;
  authorityEpoch: number;
  authorityVisibility: "user_private" | "workspace_shared";
  authorityOwnerOrganizationMembershipId: string | null;
};

type ProcessWorkspaceMutationAuthority = {
  kind: "process";
  accountId: string;
  workspaceId: string;
  sessionId: string;
  processId: string;
};

export type WorkspaceMutationAuthority =
  | TurnWorkspaceMutationAuthority
  | DirectWorkspaceMutationAuthority
  | ProcessWorkspaceMutationAuthority;

export type LockedWorkspaceMutationAuthority = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  sandboxGroupId: string;
  actorKind: "turn" | "direct" | "process";
  actorId: string;
  turnId: string | null;
  attemptId: string | null;
  executionGeneration: number | null;
  holderKind: "turn" | "direct" | "process";
  holderId: string;
  expectedLeaseId: string | null;
  expectedEpoch: number;
  expectedBackend: string | null;
  expectedInstanceId: string;
  routeKind: "home" | "active";
  routeTargetId: string | null;
  routeEpoch: number;
  authority: AdmittedWorkspaceMutationAuthority;
  session: typeof schema.sessions.$inferSelect;
  retainedProcess: typeof schema.sandboxRetainedProcesses.$inferSelect | null;
};

export function normalizeWorkspaceMutationOperation(operation: string): string {
  const normalized = operation.trim();
  const byteLength = new TextEncoder().encode(normalized).byteLength;
  if (byteLength < 1 || byteLength > 128) {
    throw new SandboxWorkspaceMutationFencedError(
      "operation_invalid",
      "Workspace mutation operation must contain between 1 and 128 UTF-8 bytes",
    );
  }
  return normalized;
}

export function normalizeRetainedProcessSettlementReason(reason: string): string {
  const normalized = reason.trim();
  let bounded = "";
  let bytes = 0;
  for (const character of normalized) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > 512) break;
    bounded += character;
    bytes += characterBytes;
  }
  if (bounded.length === 0) {
    throw new SandboxWorkspaceMutationFencedError(
      "process_fenced",
      "Retained process settlement requires a reason",
    );
  }
  return bounded;
}

export function normalizeRetainedProcessReconciliationOutcome(outcome: string): string {
  const normalized = outcome.trim();
  const byteLength = Buffer.byteLength(normalized, "utf8");
  if (byteLength < 1 || byteLength > 64) {
    throw new SandboxWorkspaceMutationFencedError(
      "process_fenced",
      "Retained process reconciliation outcome must contain between 1 and 64 UTF-8 bytes",
    );
  }
  return normalized;
}

export function mapWorkspaceMutationAdmission(row: {
  id: string;
  lease_id: string;
  sandbox_group_id: string;
  session_id: string;
  actor_kind: string;
  actor_id: string;
  holder_kind: string;
  holder_id: string;
  lease_epoch: number | string;
  provider_backend: string;
  provider_instance_id: string;
  route_kind: string;
  route_target_id: string | null;
  route_epoch: number | string;
  workspace_generation: number | string;
}): SandboxWorkspaceMutationAdmission {
  return {
    id: row.id,
    leaseId: row.lease_id,
    sandboxGroupId: row.sandbox_group_id,
    sessionId: row.session_id,
    actorKind: row.actor_kind as SandboxWorkspaceMutationAdmission["actorKind"],
    actorId: row.actor_id,
    holderKind: row.holder_kind as SandboxWorkspaceMutationAdmission["holderKind"],
    holderId: row.holder_id,
    leaseEpoch: Number(row.lease_epoch),
    providerBackend: row.provider_backend,
    providerInstanceId: row.provider_instance_id,
    routeKind: row.route_kind as SandboxWorkspaceMutationAdmission["routeKind"],
    routeTargetId: row.route_target_id,
    routeEpoch: Number(row.route_epoch),
    workspaceGeneration: Number(row.workspace_generation),
  };
}

export function mapRetainedProcess(
  row: typeof schema.sandboxRetainedProcesses.$inferSelect,
): SandboxRetainedProcess {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    leaseId: row.leaseId,
    sandboxGroupId: row.sandboxGroupId,
    parentAdmissionId: row.parentAdmissionId,
    holderId: row.holderId,
    ownerActorKind: row.ownerActorKind as "turn" | "direct",
    ownerActorId: row.ownerActorId,
    ownerTurnId: row.ownerTurnId ?? null,
    ownerAttemptId: row.ownerAttemptId ?? null,
    ownerExecutionGeneration: row.ownerExecutionGeneration ?? null,
    leaseEpoch: row.leaseEpoch,
    providerBackend: row.providerBackend,
    providerInstanceId: row.providerInstanceId,
    providerBindingKey: row.providerBindingKey ?? null,
    providerBinding: row.providerBinding
      ? (canonicalModalCheckpointProviderBinding(row.providerBinding)?.binding ?? null)
      : null,
    routeKind: row.routeKind as "home" | "active",
    routeTargetId: row.routeTargetId ?? null,
    routeEpoch: row.routeEpoch,
    providerSessionId: row.providerSessionId,
    state: row.state as SandboxRetainedProcessState,
    exitCode: row.exitCode ?? null,
    settlementReason: row.settlementReason ?? null,
    startedAt: row.startedAt.toISOString(),
    settledAt: row.settledAt?.toISOString() ?? null,
    reconcileAfter: row.reconcileAfter.toISOString(),
    reconcileClaimId: row.reconcileClaimId ?? null,
    reconcileClaimedAt: row.reconcileClaimedAt?.toISOString() ?? null,
    reconcileAttempts: row.reconcileAttempts,
    lastReconcileOutcome: row.lastReconcileOutcome ?? null,
    cancellationRequestedAt: row.cancellationRequestedAt?.toISOString() ?? null,
    cancellationReason: row.cancellationReason ?? null,
    deadlineCancellationRequestedAt: row.deadlineCancellationRequestedAt?.toISOString() ?? null,
    reconcileProofOutcome: row.reconcileProofOutcome ?? null,
    reconcileProofExitCode: row.reconcileProofExitCode ?? null,
    reconcileProofReason:
      (row.reconcileProofReason as SandboxRetainedProcess["reconcileProofReason"]) ?? null,
    reconcileProofObservedAt: row.reconcileProofObservedAt?.toISOString() ?? null,
    purpose: row.purpose ?? null,
    transferPartialPath: row.transferPartialPath ?? null,
  };
}

export function retainedProcessMatchesSettlementIdentity(
  process: typeof schema.sandboxRetainedProcesses.$inferSelect,
  expected: SandboxRetainedProcessIdentity,
): boolean {
  return (
    process.leaseId === expected.leaseId &&
    process.sandboxGroupId === expected.sandboxGroupId &&
    process.parentAdmissionId === expected.parentAdmissionId &&
    process.holderId === expected.holderId &&
    process.leaseEpoch === expected.leaseEpoch &&
    process.providerBackend === expected.providerBackend &&
    process.providerInstanceId === expected.providerInstanceId &&
    process.routeKind === expected.routeKind &&
    (process.routeTargetId ?? null) === expected.routeTargetId &&
    process.routeEpoch === expected.routeEpoch &&
    process.providerSessionId === expected.providerSessionId
  );
}

export async function lockWorkspaceMutationSessionTx(
  tx: Database,
  workspaceId: string,
  sessionId: string,
): Promise<typeof schema.sessions.$inferSelect> {
  const locks = await lockSessionEventWriteRows(tx, {
    workspaceId,
    controlLock: "share",
    sessionIds: [sessionId],
  });
  const session = locks.sessions.find((row) => row.id === sessionId);
  if (!session) {
    throw new SandboxWorkspaceMutationFencedError(
      "attempt_fenced",
      "Workspace mutation rejected because its session no longer exists",
    );
  }
  return session;
}

/**
 * False only when no attempt of the session can await its physical-quiescence
 * receipt (see `sessionMayAwaitQuiescenceSql`). It lets the hot peek and claim
 * paths skip the exact quiescence and writer queries, which cost tens of
 * milliseconds of planning on every call, for the sessions that have none of
 * their rows.
 */
async function sessionMayAwaitQuiescence(
  db: Database,
  scope: { workspaceId: string; sessionId: string },
): Promise<boolean> {
  const [row] = await db.execute<{ possible: boolean }>(
    sql`select ${sessionMayAwaitQuiescenceSql(scope)} as possible`,
  );
  return row?.possible === true;
}

/**
 * False when the session has no closed, unquiesced attempt among its
 * quiescence candidates, or when `sessionMayAwaitQuiescenceSql` is false.
 * `nextSessionAttemptAwaitingQuiescence` can only return a closed, unquiesced
 * candidate that awaits its receipt, and each test is necessary for that, so a
 * false answer gives the same result without its exact query.
 *
 * The closed-attempt test is added there because a workspace mutation is
 * settled while its own admission is still unsettled: that admission makes the
 * session's running attempt a pending writer, so the writer test alone was true
 * on every settlement and every shell command paid the exact query's planning
 * cost (tens of milliseconds under row security). A running attempt is not
 * closed, so it no longer passes. Closed attempts without writers,
 * interruptions or recovery debt still skip the exact query, as before.
 */
export async function sessionMayHaveClosedAttemptAwaitingQuiescence(
  db: Database,
  scope: { workspaceId: string; sessionId: string },
): Promise<boolean> {
  const [row] = await db.execute<{ possible: boolean }>(sql`
    select case
      when exists (
        select 1
        from ${sessionQuiescenceCandidateAttemptIdsSql(scope)} as candidate(id)
        join session_turn_attempts closed_attempt on closed_attempt.id = candidate.id
        where closed_attempt.workspace_id = ${scope.workspaceId}
          and closed_attempt.session_id = ${scope.sessionId}
          and closed_attempt.state = 'closed'
          and closed_attempt.quiesced_at is null
      ) then ${sessionMayAwaitQuiescenceSql(scope)}
      else false
    end as possible
  `);
  return row?.possible === true;
}

/** True while an exact closed attempt still owns the physical-quiescence gate.
 * Both user control interruptions and activity-owned recoverable shutdowns use
 * this predicate so wake delivery cannot turn an unfinished writer drain into
 * an acknowledged edge-trigger. */
export async function hasPendingSessionAttemptQuiescenceTx(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    attemptId?: string;
    /** `containment` ignores crashed-worker orphan requests, which sandbox
     * containment and drains settle themselves after exact termination. */
    writerMode?: "physical" | "containment";
  },
): Promise<boolean> {
  if (!(await sessionMayAwaitQuiescence(tx, input))) return false;
  const [row] = await tx.execute<{ pending: boolean }>(sql`
    select exists (
      select 1
      from session_turn_attempts attempt
      where attempt.workspace_id = ${input.workspaceId}
        and attempt.session_id = ${input.sessionId}
        ${input.attemptId ? sql`and attempt.id = ${input.attemptId}` : sql``}
        and attempt.state = 'closed'
        and attempt.quiesced_at is null
        and attempt.id in ${sessionQuiescenceCandidateAttemptIdsSql(input)}
        and (
          ${sessionAttemptPendingWritersSql(sql`attempt`, input.writerMode ?? "physical")}
          or exists (
            select 1
            from session_attempt_interruptions interruption
            where interruption.workspace_id = attempt.workspace_id
              and interruption.session_id = attempt.session_id
              and interruption.attempt_id = attempt.id
              and interruption.state in ('settled', 'rejected_stale')
          )
          or (
            attempt.outcome = 'interrupted_recoverable'
            and not exists (
              select 1
              from session_turn_attempts successor
              where successor.account_id = attempt.account_id
                and successor.workspace_id = attempt.workspace_id
                and successor.session_id = attempt.session_id
                and (
                  successor.started_at > attempt.started_at
                  or (
                    successor.started_at = attempt.started_at
                    and successor.id > attempt.id
                  )
                )
            )
            and exists (
              select 1
              from session_events event
              where event.account_id = attempt.account_id
                and event.workspace_id = attempt.workspace_id
                and event.session_id = attempt.session_id
                and event.turn_id = attempt.turn_id
                and event.turn_attempt_id = attempt.id
                and event.type = 'turn.recovery.requested'
            )
          )
        )
    ) as pending
  `);
  return row?.pending === true;
}

/**
 * Resolve the organization grant identity behind a causal human, and refuse the
 * operation when that grant has been revoked or suspended.
 *
 * `organization_memberships` is unique per (account, subject), so this is an
 * exact lookup and never a guess. A principal with no membership row at all is
 * not an organization human (deployment/API-key/local principals): it keeps its
 * subject attribution and carries no membership, because inventing one would be
 * exactly the ownership inference this authority model forbids. A `provisioning` membership
 * is not yet a grant and is likewise not recorded, but it is not a revocation
 * either and must not fence.
 */
async function resolveWorkspaceMutationGrantIdentityTx(
  tx: Database,
  input: { accountId: string; humanSubjectId: string | null },
): Promise<{
  membershipId: string | null;
  authorizationRevision: number | null;
}> {
  if (!input.humanSubjectId) return { membershipId: null, authorizationRevision: null };
  // `organization_memberships` has no runtime SELECT (0263). Migration 0277
  // installs one narrow tenant-fenced SECURITY DEFINER seam that returns only
  // this identity/status/revision triple.
  const rows = await tx.execute<{
    membership_id: string;
    membership_status: string;
    authorization_revision: number | string;
  }>(sql`
    select membership_id, membership_status, authorization_revision
    from resolve_workspace_writer_grant_identity(
      ${input.accountId}::uuid, ${input.humanSubjectId}::text
    )
  `);
  const membership = rows[0];
  if (!membership) return { membershipId: null, authorizationRevision: null };
  if (membership.membership_status === "revoked" || membership.membership_status === "suspended") {
    throw new SandboxWorkspaceMutationFencedError(
      "authority_revoked",
      `Workspace mutation rejected because its organization grant is ${membership.membership_status}`,
    );
  }
  if (membership.membership_status !== "active") {
    return { membershipId: null, authorizationRevision: null };
  }
  return {
    membershipId: membership.membership_id,
    authorizationRevision: Number(membership.authorization_revision),
  };
}

/** The initiator half, copied verbatim from the accepted turn. A turn frozen
 * before migration 0096 carries the subject sentinel with the default
 * `service` kind; that is honestly "no causal initiator", so it is normalized
 * to the explicit sentinel instead of being promoted to a real one. Turn work
 * is never refused for this - the attempt fence remains its authority - but
 * anything the turn retains inherits the honest absence. */
function frozenTurnInitiator(
  turn: typeof schema.sessionTurns.$inferSelect,
): Pick<
  AdmittedWorkspaceMutationAuthority,
  "initiatorKind" | "initiatorSubjectId" | "initiatingHumanSubjectId"
> {
  const kind = turn.initiatorKind === "subject" ? "subject" : "service";
  if (turn.initiatorSubjectId === "unattributed-legacy") {
    return {
      initiatorKind: "legacy_unattributed",
      initiatorSubjectId: "unattributed-legacy",
      initiatingHumanSubjectId: null,
    };
  }
  return {
    initiatorKind: kind,
    initiatorSubjectId: turn.initiatorSubjectId,
    initiatingHumanSubjectId: turn.initiatingHumanSubjectId,
  };
}

/** The tenancy half of the tuple, read from the exact locked session row. A
 * direct writer has no frozen snapshot, so the live session IS its authority -
 * which is also why the private-session owner check below runs here, inside the
 * same transaction that advances the generation. */
function directSessionAuthorityTx(
  session: typeof schema.sessions.$inferSelect,
  initiatorSubjectId: string,
  grant: { membershipId: string | null },
): Pick<
  AdmittedWorkspaceMutationAuthority,
  "authorityEpoch" | "authorityVisibility" | "authorityOwnerOrganizationMembershipId"
> {
  const visibility = session.visibility === "user_private" ? "user_private" : "workspace_shared";
  if (visibility === "user_private") {
    const ownedBySubject = session.ownerSubjectId === initiatorSubjectId;
    const ownedByMembership =
      grant.membershipId !== null && session.ownerOrganizationMembershipId === grant.membershipId;
    if (!ownedBySubject && !ownedByMembership) {
      throw new SandboxWorkspaceMutationFencedError(
        "authority_revoked",
        "Direct workspace mutation rejected because the request no longer owns this private session",
      );
    }
    if (!session.ownerOrganizationMembershipId) {
      throw new SandboxWorkspaceMutationFencedError(
        "authority_revoked",
        "Direct workspace mutation rejected because the private session has no owning membership",
      );
    }
  }
  return {
    authorityEpoch: session.authorityEpoch,
    authorityVisibility: visibility,
    authorityOwnerOrganizationMembershipId: session.ownerOrganizationMembershipId,
  };
}

export async function lockWorkspaceMutationAuthorityTx(
  tx: Database,
  authority: WorkspaceMutationAuthority,
): Promise<LockedWorkspaceMutationAuthority> {
  if (authority.kind === "turn") {
    const fence = await lockTurnAttemptWriteFenceTx(tx, {
      workspaceId: authority.workspaceId,
      sessionId: authority.sessionId,
      turnId: authority.turnId,
      executionGeneration: authority.executionGeneration,
      attemptId: authority.attemptId,
    });
    if (!fence.allowed) {
      throw new SandboxWorkspaceMutationFencedError(
        "attempt_fenced",
        `Workspace mutation rejected by turn-attempt fence (${fence.reason})`,
      );
    }
    if (
      fence.session.accountId !== authority.accountId ||
      fence.session.sandboxGroupId !== authority.sandboxGroupId
    ) {
      throw new SandboxWorkspaceMutationFencedError(
        "attempt_fenced",
        "Workspace mutation rejected because the turn session does not own the sandbox group",
      );
    }
    const routeEpoch = authority.routeEpoch ?? fence.session.activeEpoch;
    if (
      authority.routeKind === "active" &&
      (fence.session.activeSandboxId !== authority.routeTargetId ||
        fence.session.activeEpoch !== routeEpoch)
    ) {
      throw new SandboxWorkspaceMutationFencedError(
        "route_fenced",
        "Workspace mutation rejected because its active route moved before admission",
      );
    }
    // The accepted turn already froze its causal initiator and tenancy tuple;
    // copy them verbatim so recovery, retry and continuation all record the
    // same authority. The grant identity below is the one live resolution: it
    // can fence a frozen human whose membership was since revoked or
    // suspended, matching the 0263 teardown that cancels work initiated by a
    // suspended subject.
    const turnInitiator = frozenTurnInitiator(fence.turn);
    const turnGrant = await resolveWorkspaceMutationGrantIdentityTx(tx, {
      accountId: authority.accountId,
      humanSubjectId: turnInitiator.initiatingHumanSubjectId,
    });
    return {
      accountId: authority.accountId,
      workspaceId: authority.workspaceId,
      sessionId: authority.sessionId,
      sandboxGroupId: authority.sandboxGroupId,
      actorKind: "turn",
      actorId: authority.attemptId,
      turnId: authority.turnId,
      attemptId: authority.attemptId,
      executionGeneration: authority.executionGeneration,
      holderKind: "turn",
      holderId: authority.holderId,
      expectedLeaseId: null,
      expectedEpoch: authority.expectedEpoch,
      expectedBackend: null,
      expectedInstanceId: authority.expectedInstanceId,
      routeKind: authority.routeKind,
      routeTargetId: authority.routeKind === "home" ? null : authority.routeTargetId,
      routeEpoch,
      authority: {
        ...turnInitiator,
        initiatorOrganizationMembershipId: turnGrant.membershipId,
        initiatorAuthorizationRevision: turnGrant.authorizationRevision,
        authorityEpoch: fence.attempt.authorityEpoch,
        authorityVisibility:
          fence.attempt.authorityVisibility === "user_private"
            ? "user_private"
            : "workspace_shared",
        authorityOwnerOrganizationMembershipId:
          fence.attempt.authorityOwnerOrganizationMembershipId,
      },
      session: fence.session,
      retainedProcess: null,
    };
  }

  const session = await lockWorkspaceMutationSessionTx(
    tx,
    authority.workspaceId,
    authority.sessionId,
  );
  if (session.accountId !== authority.accountId) {
    throw new SandboxWorkspaceMutationFencedError(
      "attempt_fenced",
      "Workspace mutation rejected because its session account changed",
    );
  }
  if (authority.kind === "direct") {
    if (session.sandboxGroupId !== authority.sandboxGroupId) {
      throw new SandboxWorkspaceMutationFencedError(
        "attempt_fenced",
        "Direct workspace mutation rejected because the session does not own the sandbox group",
      );
    }
    if (
      session.activeSandboxId !== authority.routeTargetId ||
      session.activeEpoch !== authority.routeEpoch
    ) {
      throw new SandboxWorkspaceMutationFencedError(
        "route_fenced",
        "Direct workspace mutation rejected because its active route moved before admission",
      );
    }
    const initiatorSubjectId = authority.initiatorSubjectId.trim();
    if (initiatorSubjectId.length === 0 || initiatorSubjectId === "unattributed-legacy") {
      throw new SandboxWorkspaceMutationFencedError(
        "authority_unattributed",
        "Direct workspace mutation rejected because it carries no causal initiator",
      );
    }
    // A direct writer has no frozen snapshot, so its grant is re-proved here,
    // in the same transaction that advances the generation: a revocation
    // committed before this statement fences the operation instead of relying
    // on stale HTTP authorization. A revocation committing after this
    // lock-free read still races the admission commit; the recorded grant
    // identity and observed revision exist so the offboarding teardown and a
    // later revocation sweep can find and settle exactly those writers.
    const directGrant = await resolveWorkspaceMutationGrantIdentityTx(tx, {
      accountId: authority.accountId,
      humanSubjectId: initiatorSubjectId,
    });
    const directTenancy = directSessionAuthorityTx(session, initiatorSubjectId, directGrant);
    return {
      accountId: authority.accountId,
      workspaceId: authority.workspaceId,
      sessionId: authority.sessionId,
      sandboxGroupId: authority.sandboxGroupId,
      actorKind: "direct",
      actorId: authority.requestId,
      turnId: null,
      attemptId: null,
      executionGeneration: null,
      holderKind: "direct",
      holderId: authority.holderId,
      expectedLeaseId: null,
      expectedEpoch: authority.expectedEpoch,
      expectedBackend: null,
      expectedInstanceId: authority.expectedInstanceId,
      routeKind: "active",
      routeTargetId: authority.routeTargetId,
      routeEpoch: authority.routeEpoch,
      authority: {
        initiatorKind: "subject",
        initiatorSubjectId,
        initiatingHumanSubjectId: directGrant.membershipId ? initiatorSubjectId : null,
        initiatorOrganizationMembershipId: directGrant.membershipId,
        initiatorAuthorizationRevision: directGrant.authorizationRevision,
        ...directTenancy,
      },
      session,
      retainedProcess: null,
    };
  }

  const [process] = await tx
    .select()
    .from(schema.sandboxRetainedProcesses)
    .where(
      and(
        eq(schema.sandboxRetainedProcesses.accountId, authority.accountId),
        eq(schema.sandboxRetainedProcesses.workspaceId, authority.workspaceId),
        eq(schema.sandboxRetainedProcesses.sessionId, authority.sessionId),
        eq(schema.sandboxRetainedProcesses.id, authority.processId),
      ),
    )
    .for("update")
    .limit(1);
  if (!process) {
    throw new SandboxWorkspaceMutationFencedError(
      "process_fenced",
      "Workspace mutation rejected because the retained process does not exist",
    );
  }
  if (process.state !== "active") {
    throw new SandboxRetainedProcessTerminalError(process.state, process.exitCode);
  }
  if (process.cancellationRequestedAt || process.supervisionReceipt) {
    throw new SandboxWorkspaceMutationFencedError(
      "process_fenced",
      "Workspace mutation rejected because retained command input is closed",
    );
  }
  if (session.sandboxGroupId !== process.sandboxGroupId) {
    throw new SandboxWorkspaceMutationFencedError(
      "process_fenced",
      "Workspace mutation rejected because the retained process scope is stale",
    );
  }
  // A retained process outlives the request or turn that started it, so its
  // frozen authority is the only thing that can license a further write. It is
  // never re-derived: an unattributed (pre-0277) process is refused rather than
  // adopted, and the running provider process is deliberately left alone.
  const processAuthority = assertRetainedProcessAuthority(process);
  const processGrant = await resolveWorkspaceMutationGrantIdentityTx(tx, {
    accountId: authority.accountId,
    humanSubjectId: processAuthority.initiatingHumanSubjectId,
  });
  if (
    processAuthority.authorityEpoch < session.executionAuthorityEpoch ||
    processAuthority.authorityEpoch > session.authorityEpoch ||
    (processAuthority.authorityVisibility !== session.visibility &&
      !(
        processAuthority.authorityVisibility === "user_private" &&
        session.visibility === "workspace_shared"
      ))
  ) {
    throw new SandboxWorkspaceMutationFencedError(
      "authority_revoked",
      "Workspace mutation rejected because the retained process authority no longer matches its session",
    );
  }
  return {
    accountId: authority.accountId,
    workspaceId: authority.workspaceId,
    sessionId: authority.sessionId,
    sandboxGroupId: process.sandboxGroupId,
    actorKind: "process",
    actorId: process.id,
    turnId: null,
    attemptId: null,
    executionGeneration: null,
    holderKind: "process",
    holderId: process.holderId,
    expectedLeaseId: process.leaseId,
    expectedEpoch: process.leaseEpoch,
    expectedBackend: process.providerBackend,
    expectedInstanceId: process.providerInstanceId,
    routeKind: process.routeKind as "home" | "active",
    routeTargetId: process.routeTargetId,
    routeEpoch: process.routeEpoch,
    authority: {
      ...processAuthority,
      // A frozen grant identity is never replaced. A process admitted before
      // its human's membership row existed may backfill it from the live
      // unique (account, subject) row - memberships are never deleted or
      // recreated, so the id cannot diverge from the frozen human - and the
      // observed revision refreshes because it is evidence, not a fence.
      initiatorOrganizationMembershipId:
        processAuthority.initiatorOrganizationMembershipId ?? processGrant.membershipId,
      initiatorAuthorizationRevision:
        processGrant.authorizationRevision ?? processAuthority.initiatorAuthorizationRevision,
    },
    session,
    retainedProcess: process,
  };
}

/** Read the frozen authority of a retained process, refusing a pre-0277 row.
 * The refusal is a write fence only: the caller never terminates the process.
 *
 * The MISSING TENANCY HALF is what marks a pre-0277 row. A recorded but
 * `legacy_unattributed` initiator is not the same thing: that process still has
 * a real session epoch and visibility to be fenced against, and refusing it
 * would fence ordinary work on sessions whose turns predate migration 0096. */
function assertRetainedProcessAuthority(
  process: typeof schema.sandboxRetainedProcesses.$inferSelect,
): AdmittedWorkspaceMutationAuthority {
  if (process.authorityEpoch === null || process.authorityVisibility === null) {
    throw new SandboxWorkspaceMutationFencedError(
      "authority_unattributed",
      "Workspace mutation rejected because the retained process predates recorded authority; " +
        "start a new command - the running process is untouched",
    );
  }
  return {
    initiatorKind: process.initiatorKind,
    initiatorSubjectId: process.initiatorSubjectId,
    initiatingHumanSubjectId: process.initiatingHumanSubjectId,
    initiatorOrganizationMembershipId: process.initiatorOrganizationMembershipId,
    initiatorAuthorizationRevision: process.initiatorAuthorizationRevision,
    authorityEpoch: process.authorityEpoch,
    authorityVisibility: process.authorityVisibility,
    authorityOwnerOrganizationMembershipId: process.authorityOwnerOrganizationMembershipId,
  };
}
