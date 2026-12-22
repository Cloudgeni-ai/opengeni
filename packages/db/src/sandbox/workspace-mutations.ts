import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { runIdempotentPersistenceTransaction } from "../persistence-errors";
import { SandboxTransitionWaitBudget } from "../sandbox-transition-wait";
import { hasWaitingSandboxSetupForWriterTx } from "../sessions/turn-metadata";
import { nextSessionAttemptAwaitingQuiescence } from "../sessions/work-peek";
import { enqueueSessionWorkflowWakeInTransaction } from "../sessions/workflow-wakes";
import { yieldModalTarRead } from "./archive-capture";
import { waitForSandboxTransition } from "./lease-acquisition";
import { archiveCaptureRemainingMs } from "./lease-rows";
import {
  type LockedWorkspaceMutationAuthority,
  SandboxRetainedProcessTerminalError,
  type SandboxWorkspaceMutationAdmission,
  SandboxWorkspaceMutationFencedError,
  SandboxWorkspaceMutationOutputRejectedError,
  type SandboxWorkspaceMutationProviderOutcome,
  type SandboxWorkspaceMutationSettlementResult,
  type WorkspaceMutationAuthority,
  lockWorkspaceMutationAuthorityTx,
  mapWorkspaceMutationAdmission,
  normalizeWorkspaceMutationOperation,
} from "./workspace-mutation-authority";

async function advanceWorkspaceGenerationForAuthorityOnce(
  db: Database,
  authority: WorkspaceMutationAuthority,
  operationInput: string,
  waiting: boolean,
): Promise<SandboxWorkspaceMutationAdmission> {
  const operation = normalizeWorkspaceMutationOperation(operationInput);
  return await withRlsContext(
    db,
    { accountId: authority.accountId, workspaceId: authority.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const locked = await lockWorkspaceMutationAuthorityTx(tx, authority);
        // Keep the admission UPDATE and its rejection diagnostic on one lease
        // state. A concurrent capture release between these READ COMMITTED
        // statements otherwise turns a recoverable capture wait into a false
        // lease_fenced error. Take this after the canonical actor/attempt prefix.
        const [capture] = await tx.execute<{
          id: string;
          archive_capture_id: string | null;
          archive_tar_reader_id: string | null;
        }>(sql`select id, archive_capture_id, archive_tar_reader_id from sandbox_leases
          where account_id = ${locked.accountId}
            and workspace_id = ${locked.workspaceId}
            and sandbox_group_id = ${locked.sandboxGroupId}
          for update`);
        // A failed authority, epoch or holder check below rolls this back in
        // the same transaction. Never classify a shell command as read-only.
        if (
          waiting &&
          capture?.archive_capture_id &&
          capture.archive_tar_reader_id === capture.archive_capture_id
        ) {
          await yieldModalTarRead(tx, capture.id, capture.archive_capture_id);
        }
        const rows = await tx.execute<{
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
        }>(sql`
          with advanced as (
            update sandbox_leases as lease set
              workspace_generation = lease.workspace_generation + 1,
              updated_at = now()
            from sandbox_lease_holders as holder
            where lease.account_id = ${locked.accountId}
              and lease.workspace_id = ${locked.workspaceId}
              and lease.sandbox_group_id = ${locked.sandboxGroupId}
              and lease.liveness = 'warm'
              and lease.rotation_requested_at is null
              and lease.archive_capture_id is null
              and lease.lease_epoch = ${locked.expectedEpoch}
              and lease.instance_id = ${locked.expectedInstanceId}
              and (${locked.expectedLeaseId}::uuid is null or lease.id = ${locked.expectedLeaseId}::uuid)
              and (${locked.expectedBackend}::text is null or lease.backend = ${locked.expectedBackend}::text)
              and lease.workspace_generation < 2147483647
              and holder.lease_id = lease.id
              and holder.account_id = ${locked.accountId}
              and holder.workspace_id = ${locked.workspaceId}
              and holder.kind = ${locked.holderKind}
              and holder.holder_id = ${locked.holderId}
              and holder.subject_id = ${locked.sessionId}
            returning lease.id, lease.backend, lease.workspace_generation
          )
          insert into sandbox_workspace_mutation_admissions (
            account_id, workspace_id, lease_id, sandbox_group_id, session_id,
            actor_kind, actor_id, turn_id, attempt_id, execution_generation,
            holder_kind, holder_id, lease_epoch, provider_backend,
            provider_instance_id, route_kind, route_target_id, route_epoch,
            workspace_generation, operation,
            initiator_kind, initiator_subject_id, initiating_human_subject_id,
            initiator_organization_membership_id, initiator_authorization_revision,
            authority_epoch, authority_visibility,
            authority_owner_organization_membership_id
          )
          select
            ${locked.accountId}, ${locked.workspaceId}, advanced.id,
            ${locked.sandboxGroupId}, ${locked.sessionId}, ${locked.actorKind},
            ${locked.actorId}, ${locked.turnId}, ${locked.attemptId},
            ${locked.executionGeneration}, ${locked.holderKind}, ${locked.holderId},
            ${locked.expectedEpoch}, advanced.backend, ${locked.expectedInstanceId},
            ${locked.routeKind}, ${locked.routeTargetId}, ${locked.routeEpoch},
            advanced.workspace_generation, ${operation},
            ${locked.authority.initiatorKind}, ${locked.authority.initiatorSubjectId},
            ${locked.authority.initiatingHumanSubjectId},
            ${locked.authority.initiatorOrganizationMembershipId},
            ${locked.authority.initiatorAuthorizationRevision},
            ${locked.authority.authorityEpoch}, ${locked.authority.authorityVisibility},
            ${locked.authority.authorityOwnerOrganizationMembershipId}
          from advanced
          returning id, lease_id, sandbox_group_id, session_id, actor_kind,
            actor_id, holder_kind, holder_id, lease_epoch, provider_backend,
            provider_instance_id, route_kind, route_target_id, route_epoch,
            workspace_generation
        `);
        const row = rows[0];
        if (!row) {
          const current = await tx.execute<{
            workspace_generation: number | string;
            lease_current: boolean;
            rotation_pending: boolean;
            holder_current: boolean;
            capture_in_progress: boolean;
            archive_capture_remaining_ms: number | string | null;
          }>(sql`
            select lease.workspace_generation,
              (
                lease.account_id = ${locked.accountId}
                and lease.liveness = 'warm'
                and lease.rotation_requested_at is null
                and lease.lease_epoch = ${locked.expectedEpoch}
                and lease.instance_id = ${locked.expectedInstanceId}
                and (${locked.expectedLeaseId}::uuid is null or lease.id = ${locked.expectedLeaseId}::uuid)
                and (${locked.expectedBackend}::text is null or lease.backend = ${locked.expectedBackend}::text)
              ) as lease_current,
              (
                lease.account_id = ${locked.accountId}
                and lease.liveness = 'warm'
                and lease.rotation_requested_at is not null
                and lease.lease_epoch = ${locked.expectedEpoch}
                and lease.instance_id = ${locked.expectedInstanceId}
                and (${locked.expectedLeaseId}::uuid is null or lease.id = ${locked.expectedLeaseId}::uuid)
                and (${locked.expectedBackend}::text is null or lease.backend = ${locked.expectedBackend}::text)
              ) as rotation_pending,
              (lease.archive_capture_id is not null) as capture_in_progress,
              case
                when lease.archive_capture_deadline_at is null then null
                else greatest(
                  0,
                  ceil(extract(epoch from (
                    lease.archive_capture_deadline_at - clock_timestamp()
                  )) * 1000)
                )::bigint
              end as archive_capture_remaining_ms,
              exists (
                select 1 from sandbox_lease_holders as holder
                where holder.lease_id = lease.id
                  and holder.account_id = ${locked.accountId}
                  and holder.workspace_id = ${locked.workspaceId}
                  and holder.kind = ${locked.holderKind}
                  and holder.holder_id = ${locked.holderId}
                  and holder.subject_id = ${locked.sessionId}
              ) as holder_current
            from sandbox_leases as lease
            where lease.account_id = ${locked.accountId}
              and lease.workspace_id = ${locked.workspaceId}
              and lease.sandbox_group_id = ${locked.sandboxGroupId}
            limit 1
          `);
          if (Number(current[0]?.workspace_generation) >= 2147483647) {
            throw new SandboxWorkspaceMutationFencedError(
              "generation_exhausted",
              "Workspace mutation generation is exhausted",
            );
          }
          if (current[0]?.lease_current && !current[0].holder_current) {
            throw new SandboxWorkspaceMutationFencedError(
              "holder_fenced",
              "Workspace mutation rejected because the exact lease holder is absent",
            );
          }
          if (current[0]?.lease_current && current[0].capture_in_progress) {
            const captureRemainingMs = archiveCaptureRemainingMs({
              archive_capture_remaining_ms: current[0].archive_capture_remaining_ms,
            });
            throw new SandboxWorkspaceMutationFencedError(
              "capture_in_progress",
              "Workspace mutation is waiting for the exact provider archive capture to settle",
              captureRemainingMs,
            );
          }
          if (current[0]?.rotation_pending) {
            // Same epoch/instance/backend, but a rotation was requested: the
            // box is not lost. Admission reopens on the cold successor once
            // the current holders checkpoint and release.
            throw new SandboxWorkspaceMutationFencedError(
              "rotation_in_progress",
              "Workspace mutation is waiting for the sandbox rotation to complete",
            );
          }
          throw new SandboxWorkspaceMutationFencedError(
            "lease_fenced",
            "Workspace mutation rejected by lease epoch/provider fence",
          );
        }
        return mapWorkspaceMutationAdmission(row);
      }),
  );
}

async function advanceWorkspaceGenerationForAuthority(
  db: Database,
  authority: WorkspaceMutationAuthority,
  operationInput: string,
  captureWaitMs = 0,
  waitSignal?: AbortSignal,
  onCaptureWait?: (observation: { durationMs: number; outcome: "completed" | "failed" }) => void,
): Promise<SandboxWorkspaceMutationAdmission> {
  if (!Number.isSafeInteger(captureWaitMs) || captureWaitMs < 0 || captureWaitMs > 60 * 60_000) {
    throw new Error("Workspace archive capture wait is invalid");
  }
  const startedAt = performance.now();
  const waitBudget = new SandboxTransitionWaitBudget(captureWaitMs, startedAt);
  let delayMs = 25;
  let captureWaitStartedAt: number | undefined;
  let captureWaitOutcome: "completed" | "failed" = "failed";
  try {
    for (;;) {
      try {
        const admission = await advanceWorkspaceGenerationForAuthorityOnce(
          db,
          authority,
          operationInput,
          captureWaitMs > 0,
        );
        captureWaitOutcome = "completed";
        return admission;
      } catch (error) {
        const now = performance.now();
        if (
          captureWaitMs > 0 &&
          error instanceof SandboxWorkspaceMutationFencedError &&
          error.code === "capture_in_progress"
        ) {
          waitBudget.observeCapture(error.captureRemainingMs, now);
        }
        if (
          !(error instanceof SandboxWorkspaceMutationFencedError) ||
          error.code !== "capture_in_progress" ||
          now >= waitBudget.deadline
        ) {
          throw error;
        }
        captureWaitStartedAt ??= performance.now();
        await waitForSandboxTransition(
          Math.min(delayMs, Math.max(1, waitBudget.deadline - now)),
          waitSignal,
          "Sandbox workspace mutation wait cancelled",
        );
        delayMs = Math.min(500, delayMs * 2);
      }
    }
  } finally {
    if (captureWaitStartedAt !== undefined && onCaptureWait) {
      try {
        onCaptureWait({
          durationMs: Math.max(0, performance.now() - captureWaitStartedAt),
          outcome: captureWaitOutcome,
        });
      } catch {
        // Diagnostics must never alter mutation admission authority.
      }
    }
  }
}

/**
 * Advance the live workspace's mutation generation before an acknowledged
 * filesystem-writing operation reaches the provider. The normal activity write
 * fence is acquired first (workspace control -> workspace -> session -> turn ->
 * attempt), then the exact lease row is updated under its epoch + provider-id
 * predicates. Any failed fence rejects the operation before external effects.
 */
export async function advanceWorkspaceGeneration(
  db: Database,
  input: {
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
    operation: string;
    /** Wait before provider admission while an exact archive capture owns this
     * lease. The attempt/route fences are re-read on every bounded retry. */
    captureWaitMs?: number;
    /** Cancel the bounded transition wait without creating an admission. */
    waitSignal?: AbortSignal;
    /** Observe only time actually spent blocked behind an archive capture. */
    onCaptureWait?: (observation: { durationMs: number; outcome: "completed" | "failed" }) => void;
    /** Active-routed mutations bind to the exact session pointer. Omitted means
     * an intentional home-provider write outside the routing surface. */
    routeKind?: "home" | "active";
    routeTargetId?: string | null;
    routeEpoch?: number;
  },
): Promise<SandboxWorkspaceMutationAdmission> {
  const routeKind = input.routeKind ?? "home";
  return await advanceWorkspaceGenerationForAuthority(
    db,
    {
      kind: "turn",
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      executionGeneration: input.executionGeneration,
      attemptId: input.attemptId,
      holderId: input.holderId,
      sandboxGroupId: input.sandboxGroupId,
      expectedEpoch: input.expectedEpoch,
      expectedInstanceId: input.expectedInstanceId,
      routeKind,
      routeTargetId: routeKind === "home" ? null : (input.routeTargetId ?? null),
      ...(input.routeEpoch === undefined ? {} : { routeEpoch: input.routeEpoch }),
    },
    input.operation,
    input.captureWaitMs,
    input.waitSignal,
    input.onCaptureWait,
  );
}

/** Admit an API/direct mutation under an exact request holder and active route.
 * Direct actors intentionally have no turn identity and can never inherit the
 * attempt-quiescence archive fallback. `initiatorSubjectId` is the exact
 * authenticated principal behind the request and is required: it is this
 * writer's only causal identity, and it is re-proved against the live grant
 * inside the admission transaction. */
export async function advanceWorkspaceGenerationForDirectRequest(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    requestId: string;
    holderId: string;
    initiatorSubjectId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
    routeTargetId: string | null;
    routeEpoch: number;
    operation: string;
    captureWaitMs?: number;
    waitSignal?: AbortSignal;
  },
): Promise<SandboxWorkspaceMutationAdmission> {
  return await advanceWorkspaceGenerationForAuthority(
    db,
    { kind: "direct", routeKind: "active", ...input },
    input.operation,
    input.captureWaitMs,
    input.waitSignal,
  );
}

/** Admit one model/user-visible stdin write for an exact retained process. The
 * process's original provider and route are authoritative even if the session's
 * active pointer has since moved. */
export async function advanceWorkspaceGenerationForRetainedProcess(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    processId: string;
    operation: string;
    captureWaitMs?: number;
    waitSignal?: AbortSignal;
  },
): Promise<SandboxWorkspaceMutationAdmission> {
  return await advanceWorkspaceGenerationForAuthority(
    db,
    { kind: "process", ...input },
    input.operation,
    input.captureWaitMs,
    input.waitSignal,
  );
}

export type AdmissionIdentityRow = {
  id: string;
  lease_id: string;
  sandbox_group_id: string;
  session_id: string;
  actor_kind: "turn" | "direct" | "process";
  actor_id: string;
  turn_id: string | null;
  attempt_id: string | null;
  execution_generation: number | string | null;
  holder_kind: "turn" | "direct" | "process";
  holder_id: string;
  lease_epoch: number | string;
  provider_backend: string;
  provider_instance_id: string;
  route_kind: "home" | "active";
  route_target_id: string | null;
  route_epoch: number | string;
  workspace_generation: number | string;
  operation: string;
  // Migration 0277 attribution. A row admitted by a pre-0277 writer carries the
  // sentinel and null epochs; it is never upgraded in place.
  initiator_kind: "subject" | "service" | "legacy_unattributed";
  initiator_subject_id: string;
  initiating_human_subject_id: string | null;
  initiator_organization_membership_id: string | null;
  initiator_authorization_revision: number | string | null;
  authority_epoch: number | string | null;
  authority_visibility: "user_private" | "workspace_shared" | null;
  authority_owner_organization_membership_id: string | null;
  provider_outcome: "resolved" | "rejected" | "retained" | null;
  settled_at: Date | string | null;
} & Record<string, unknown>;

export async function selectExactAdmissionForUpdate(
  tx: Database,
  input: {
    accountId: string;
    workspaceId: string;
    admissionId: string;
    actorKind: "turn" | "direct" | "process";
    actorId: string;
    sessionId: string;
    admittedWorkspaceGeneration: number;
    operation: string;
  },
): Promise<AdmissionIdentityRow | null> {
  const rows = await tx.execute<AdmissionIdentityRow>(sql`
    select * from sandbox_workspace_mutation_admissions
    where id = ${input.admissionId}
      and account_id = ${input.accountId}
      and workspace_id = ${input.workspaceId}
      and session_id = ${input.sessionId}
      and actor_kind = ${input.actorKind}
      and actor_id = ${input.actorId}
      and workspace_generation = ${input.admittedWorkspaceGeneration}
      and operation = ${input.operation}
    for update
  `);
  return rows[0] ?? null;
}

function admissionMatchesAuthority(
  admission: AdmissionIdentityRow,
  authority: LockedWorkspaceMutationAuthority,
): boolean {
  return (
    admission.lease_id === (authority.expectedLeaseId ?? admission.lease_id) &&
    admission.sandbox_group_id === authority.sandboxGroupId &&
    admission.session_id === authority.sessionId &&
    admission.actor_kind === authority.actorKind &&
    admission.actor_id === authority.actorId &&
    admission.turn_id === authority.turnId &&
    admission.attempt_id === authority.attemptId &&
    (admission.execution_generation === null
      ? authority.executionGeneration === null
      : Number(admission.execution_generation) === authority.executionGeneration) &&
    admission.holder_kind === authority.holderKind &&
    admission.holder_id === authority.holderId &&
    Number(admission.lease_epoch) === authority.expectedEpoch &&
    admission.provider_instance_id === authority.expectedInstanceId &&
    (authority.expectedBackend === null ||
      admission.provider_backend === authority.expectedBackend) &&
    admission.route_kind === authority.routeKind &&
    admission.route_target_id === authority.routeTargetId &&
    Number(admission.route_epoch) === authority.routeEpoch
  );
}

function admissionMatchesSnapshot(
  admission: AdmissionIdentityRow,
  snapshot: SandboxWorkspaceMutationAdmission,
): boolean {
  return (
    admission.id === snapshot.id &&
    admission.lease_id === snapshot.leaseId &&
    admission.sandbox_group_id === snapshot.sandboxGroupId &&
    admission.session_id === snapshot.sessionId &&
    admission.actor_kind === snapshot.actorKind &&
    admission.actor_id === snapshot.actorId &&
    admission.holder_kind === snapshot.holderKind &&
    admission.holder_id === snapshot.holderId &&
    Number(admission.lease_epoch) === snapshot.leaseEpoch &&
    admission.provider_backend === snapshot.providerBackend &&
    admission.provider_instance_id === snapshot.providerInstanceId &&
    admission.route_kind === snapshot.routeKind &&
    admission.route_target_id === snapshot.routeTargetId &&
    Number(admission.route_epoch) === snapshot.routeEpoch &&
    Number(admission.workspace_generation) === snapshot.workspaceGeneration
  );
}

function admissionSnapshotMatchesAuthorityInput(
  admission: SandboxWorkspaceMutationAdmission,
  authority: WorkspaceMutationAuthority,
): boolean {
  if (admission.sessionId !== authority.sessionId) return false;
  if (authority.kind === "process") {
    return admission.actorKind === "process" && admission.actorId === authority.processId;
  }
  if (
    admission.sandboxGroupId !== authority.sandboxGroupId ||
    admission.leaseEpoch !== authority.expectedEpoch ||
    admission.providerInstanceId !== authority.expectedInstanceId ||
    admission.holderId !== authority.holderId
  ) {
    return false;
  }
  if (authority.kind === "direct") {
    return (
      admission.actorKind === "direct" &&
      admission.actorId === authority.requestId &&
      admission.holderKind === "direct" &&
      admission.routeKind === "active" &&
      admission.routeTargetId === authority.routeTargetId &&
      admission.routeEpoch === authority.routeEpoch
    );
  }
  const routeKind = authority.routeKind;
  return (
    admission.actorKind === "turn" &&
    admission.actorId === authority.attemptId &&
    admission.holderKind === "turn" &&
    admission.routeKind === routeKind &&
    admission.routeTargetId === (routeKind === "home" ? null : authority.routeTargetId) &&
    (authority.routeEpoch === undefined || admission.routeEpoch === authority.routeEpoch)
  );
}

export function admissionMatchesAuthorityInput(
  admission: AdmissionIdentityRow,
  authority: WorkspaceMutationAuthority,
): boolean {
  if (
    !admissionSnapshotMatchesAuthorityInput(mapWorkspaceMutationAdmission(admission), authority)
  ) {
    return false;
  }
  if (authority.kind === "turn") {
    return (
      admission.turn_id === authority.turnId &&
      admission.attempt_id === authority.attemptId &&
      Number(admission.execution_generation) === authority.executionGeneration
    );
  }
  return admission.turn_id === null && admission.attempt_id === null;
}

export function workspaceMutationAuthorityFailure(
  error: unknown,
): SandboxWorkspaceMutationSettlementResult | null {
  if (!(error instanceof SandboxWorkspaceMutationFencedError)) return null;
  if (
    error.code !== "admission_fenced" &&
    error.code !== "attempt_fenced" &&
    error.code !== "holder_fenced" &&
    error.code !== "lease_fenced" &&
    error.code !== "route_fenced" &&
    error.code !== "process_fenced" &&
    // A physically yielded provider process must still be promoted durably when
    // its authority turns out to be unattributed or revoked; the output is
    // rejected after commit instead of stranding a running process.
    error.code !== "authority_unattributed" &&
    error.code !== "authority_revoked"
  ) {
    return null;
  }
  if (error instanceof SandboxRetainedProcessTerminalError) {
    return {
      failure: error.code,
      detail: error.message,
      retainedProcessTerminal: { state: error.state, exitCode: error.exitCode },
    };
  }
  return { failure: error.code, detail: error.message };
}

export async function verifyResolvedAdmissionAuthority(
  tx: Database,
  authority: LockedWorkspaceMutationAuthority,
  admission: AdmissionIdentityRow,
): Promise<SandboxWorkspaceMutationSettlementResult> {
  if (!admissionMatchesAuthority(admission, authority)) {
    return {
      failure: "admission_fenced",
      detail: "Workspace mutation settlement did not match its exact durable admission",
    };
  }
  if (
    admission.route_kind === "active" &&
    authority.actorKind !== "process" &&
    (authority.session.activeSandboxId !== admission.route_target_id ||
      authority.session.activeEpoch !== Number(admission.route_epoch))
  ) {
    return {
      failure: "route_fenced",
      detail: "Workspace mutation output rejected because its active route moved",
    };
  }
  const [identity] = await tx.execute<{
    lease_current: boolean;
    holder_current: boolean;
  }>(sql`
    select
      (
        lease.account_id = ${authority.accountId}
        and lease.workspace_id = ${authority.workspaceId}
        and lease.sandbox_group_id = ${authority.sandboxGroupId}
        and lease.liveness = 'warm'
        and lease.lease_epoch = ${authority.expectedEpoch}
        and lease.backend = ${admission.provider_backend}
        and lease.instance_id = ${authority.expectedInstanceId}
        and lease.workspace_generation >= ${Number(admission.workspace_generation)}
      ) as lease_current,
      exists (
        select 1 from sandbox_lease_holders as holder
        where holder.lease_id = lease.id
          and holder.account_id = ${authority.accountId}
          and holder.workspace_id = ${authority.workspaceId}
          and holder.kind = ${authority.holderKind}
          and holder.holder_id = ${authority.holderId}
          and holder.subject_id = ${authority.sessionId}
      ) as holder_current
    from sandbox_leases as lease
    where lease.id = ${admission.lease_id}
    for share
  `);
  if (!identity?.lease_current) {
    return {
      failure: "lease_fenced",
      detail: "Workspace mutation output rejected by lease epoch/provider fence",
    };
  }
  if (!identity.holder_current) {
    return {
      failure: "holder_fenced",
      detail: "Workspace mutation output rejected because the exact holder is absent",
    };
  }
  return { failure: null };
}

async function verifyWorkspaceMutationSettlementForAuthority(
  db: Database,
  authorityInput: WorkspaceMutationAuthority,
  input: {
    admission: SandboxWorkspaceMutationAdmission;
    operation: string;
    outcome: SandboxWorkspaceMutationProviderOutcome;
  },
): Promise<void> {
  const operation = normalizeWorkspaceMutationOperation(input.operation);
  const admissionSnapshot = { ...input.admission };
  const outcome = input.outcome;
  // Savepoint release cannot prove an outer caller-owned transaction committed.
  const ownsCommit = typeof (db as Database & { rollback?: unknown }).rollback !== "function";
  const settleOnce = async (): Promise<SandboxWorkspaceMutationSettlementResult> =>
    await withRlsContext(
      db,
      {
        accountId: authorityInput.accountId,
        workspaceId: authorityInput.workspaceId,
      },
      async (scopedDb) =>
        await scopedDb.transaction(async (txRaw) => {
          const tx = txRaw as unknown as Database;
          // Admission and settlement must take the same canonical ownership
          // prefix before either touches the lease. The former order
          // (admission row -> authority -> lease) deadlocked a completed
          // parallel exec settlement against retained-process promotion
          // (admission row -> lease -> authority). PostgreSQL then rolled
          // back the losing admission settlement and permanently blocked
          // checkpoint capture.
          //
          // Preserve physical-settlement semantics when mutable authority
          // is stale: retain the typed fence, settle the exact immutable
          // admission below, commit, and only then reject its output.
          let authority: LockedWorkspaceMutationAuthority | null = null;
          let authorityFailure: SandboxWorkspaceMutationSettlementResult | null = null;
          try {
            authority = await lockWorkspaceMutationAuthorityTx(tx, authorityInput);
          } catch (error) {
            const failure = workspaceMutationAuthorityFailure(error);
            if (!failure) throw error;
            authorityFailure = failure;
          }

          const actorKind = authorityInput.kind;
          const actorId =
            authorityInput.kind === "turn"
              ? authorityInput.attemptId
              : authorityInput.kind === "direct"
                ? authorityInput.requestId
                : authorityInput.processId;
          const admission = await selectExactAdmissionForUpdate(tx, {
            accountId: authorityInput.accountId,
            workspaceId: authorityInput.workspaceId,
            admissionId: admissionSnapshot.id,
            actorKind,
            actorId,
            sessionId: authorityInput.sessionId,
            admittedWorkspaceGeneration: admissionSnapshot.workspaceGeneration,
            operation,
          });
          if (
            !admission ||
            !admissionMatchesSnapshot(admission, admissionSnapshot) ||
            !admissionMatchesAuthorityInput(admission, authorityInput) ||
            admission.provider_outcome === "retained" ||
            (admission.provider_outcome && admission.provider_outcome !== outcome) ||
            (admission.settled_at && admission.provider_outcome !== outcome)
          ) {
            return {
              failure: "admission_fenced" as const,
              detail: "Workspace mutation settlement did not match its exact durable admission",
            };
          }
          if (!admission.settled_at) {
            const pendingAttempt = await nextSessionAttemptAwaitingQuiescence(
              tx,
              authorityInput.workspaceId,
              authorityInput.sessionId,
            );
            const [physical] = await tx.execute<{
              provider_outcome: string;
              settled_at: Date;
            }>(sql`
              update sandbox_workspace_mutation_admissions set
                provider_outcome = ${outcome}, settled_at = now()
              where id = ${admissionSnapshot.id} and settled_at is null
              returning provider_outcome, settled_at
            `);
            if (physical?.provider_outcome !== outcome || !physical.settled_at) {
              return {
                failure: "admission_fenced" as const,
                detail: "Workspace mutation settlement did not commit its exact provider outcome",
              };
            }
            if (
              pendingAttempt ||
              (authorityInput.kind !== "direct" &&
                (!authority || authority.session.status === "recovering") &&
                (await hasWaitingSandboxSetupForWriterTx(
                  tx,
                  authorityInput.workspaceId,
                  authorityInput.sessionId,
                  actorKind,
                  actorId,
                )))
            ) {
              const [wakeTarget] = await tx
                .select({
                  workflowId: schema.sessions.temporalWorkflowId,
                  contentArchiveState: schema.sessions.contentArchiveState,
                  importedArchiveImportId: schema.sessions.importedArchiveImportId,
                })
                .from(schema.sessions)
                .where(
                  and(
                    eq(schema.sessions.workspaceId, authorityInput.workspaceId),
                    eq(schema.sessions.id, authorityInput.sessionId),
                  ),
                )
                .limit(1);
              // A read-only (archived or imported) chat refuses wakes; the
              // settlement itself must still commit.
              if (
                wakeTarget?.contentArchiveState == null &&
                wakeTarget?.importedArchiveImportId == null
              ) {
                await enqueueSessionWorkflowWakeInTransaction(tx, {
                  accountId: authorityInput.accountId,
                  workspaceId: authorityInput.workspaceId,
                  sessionId: authorityInput.sessionId,
                  temporalWorkflowId:
                    wakeTarget?.workflowId ?? `session-${authorityInput.sessionId}`,
                  reason: "workspace_mutation_settled_quiescence",
                });
              }
            }
          }
          if (outcome === "rejected") return { failure: null };
          if (authorityFailure) return { ...authorityFailure, physicallySettled: true };
          if (!authority) {
            throw new Error("Workspace mutation settlement lost its locked authority");
          }
          const acceptance = await verifyResolvedAdmissionAuthority(tx, authority, admission);
          return acceptance.failure === null
            ? acceptance
            : { ...acceptance, physicallySettled: true };
        }),
    );
  const settlement = await runIdempotentPersistenceTransaction(
    {
      stage: "sandbox_workspace_mutation_settlement",
      maxAttempts: 5,
    },
    settleOnce,
  );
  if (settlement.failure !== null) {
    if (settlement.physicallySettled && ownsCommit) {
      // This branch is reached only after the transaction committed a matching
      // terminal admission. A failed commit or contradictory receipt never
      // reaches it, even when the provider returned successfully.
      throw new SandboxWorkspaceMutationOutputRejectedError(
        settlement.failure,
        settlement.detail,
        {
          accountId: authorityInput.accountId,
          workspaceId: authorityInput.workspaceId,
          admission: admissionSnapshot,
          operation,
          outcome: "resolved",
        },
        settlement.retainedProcessTerminal ?? null,
      );
    }
    throw new SandboxWorkspaceMutationFencedError(settlement.failure, settlement.detail);
  }
}

/** Physically settle one exact provider mutation admission after its promise
 * resolves or rejects. Rejections need no output acceptance, but still clear
 * the in-flight capture blocker. Resolved output is accepted only after the
 * canonical attempt fence plus the exact live lease-holder/provider identity
 * are revalidated. A failed acceptance fence is reported only AFTER the
 * settlement transaction commits, so stale output can be rejected without
 * resurrecting the physical blocker. */
export async function verifyWorkspaceMutationSettlement(
  db: Database,
  input: {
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
    admission: SandboxWorkspaceMutationAdmission;
    operation: string;
    outcome: SandboxWorkspaceMutationProviderOutcome;
    routeKind?: "home" | "active";
    routeTargetId?: string | null;
    routeEpoch?: number;
  },
): Promise<void> {
  const routeKind = input.routeKind ?? "home";
  // Settle the exact admission: without an explicit route epoch, the route
  // epoch is the one recorded when it was admitted, never the session's
  // current epoch. A swap during a home-sandbox command moves the session's
  // active route but changes nothing about where that command ran, so it must
  // not reject the command's output (an active-route move is still fenced as
  // route_fenced against the admission's recorded route).
  const routeEpoch = input.routeEpoch ?? input.admission.routeEpoch;
  await verifyWorkspaceMutationSettlementForAuthority(
    db,
    {
      kind: "turn",
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      executionGeneration: input.executionGeneration,
      attemptId: input.attemptId,
      holderId: input.holderId,
      sandboxGroupId: input.sandboxGroupId,
      expectedEpoch: input.expectedEpoch,
      expectedInstanceId: input.expectedInstanceId,
      routeKind,
      routeTargetId: routeKind === "home" ? null : (input.routeTargetId ?? null),
      routeEpoch,
    },
    input,
  );
}

export async function verifyDirectWorkspaceMutationSettlement(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    requestId: string;
    holderId: string;
    initiatorSubjectId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
    routeTargetId: string | null;
    routeEpoch: number;
    admission: SandboxWorkspaceMutationAdmission;
    operation: string;
    outcome: SandboxWorkspaceMutationProviderOutcome;
  },
): Promise<void> {
  await verifyWorkspaceMutationSettlementForAuthority(
    db,
    { kind: "direct", routeKind: "active", ...input },
    input,
  );
}

export async function verifyRetainedProcessMutationSettlement(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    processId: string;
    admission: SandboxWorkspaceMutationAdmission;
    operation: string;
    outcome: SandboxWorkspaceMutationProviderOutcome;
  },
): Promise<void> {
  await verifyWorkspaceMutationSettlementForAuthority(db, { kind: "process", ...input }, input);
}
