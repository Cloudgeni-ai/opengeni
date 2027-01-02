import {
  type ModalCheckpointProviderBinding,
  ModalRouterProviderCommand,
  type SessionEvent,
  canonicalModalCheckpointProviderBinding,
} from "@opengeni/contracts";
import { and, eq, exists, isNull, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  retryRlsPersistence,
  withRlsContext,
  withSessionActivityRlsContext,
  withWorkspaceRls,
} from "../database";
import { retainedProviderCommandPersistence as retainedProviderCommandState } from "../retained-provider-commands";
import { insertManagedSessionBackgroundCommandInTransaction } from "../session-background-commands/admission";
import { settleSessionBackgroundCommandForRetainedProcessInTransaction } from "../session-background-commands/settlement";
import { evaluateSessionControl } from "../session-control/effective-control";
import { backgroundCommandTerminalMutation } from "../sessions/background-command-settlement";
import { hasWaitingSandboxSetupForWriterTx } from "../sessions/turn-metadata";
import {
  type SessionWorkflowWake,
  enqueueSessionWorkflowWakeInTransaction,
} from "../sessions/workflow-wakes";
import { lockBackgroundCommandWorkspaceLifecycle } from "../workspaces/deletion";
import type { LeaseRow } from "./lease-types";
import {
  type ActiveRetainedProcessOwnerCount,
  type DirectWorkspaceMutationAuthority,
  type ExpiredDrainingSandboxLeaseCount,
  type LockedWorkspaceMutationAuthority,
  type RetainedProcessProviderProof,
  type SandboxRetainedProcess,
  type SandboxRetainedProcessIdentity,
  SandboxRetainedProcessPromotionFencedError,
  type SandboxRetainedProcessReconciliationClaim,
  SandboxRetainedProcessTerminalError,
  SandboxWorkspaceMutationFencedError,
  type SandboxWorkspaceMutationSettlementResult,
  type TurnWorkspaceMutationAuthority,
  hasPendingSessionAttemptQuiescenceTx,
  lockWorkspaceMutationAuthorityTx,
  lockWorkspaceMutationSessionTx,
  mapRetainedProcess,
  normalizeRetainedProcessReconciliationOutcome,
  normalizeRetainedProcessSettlementReason,
  normalizeWorkspaceMutationOperation,
  retainedProcessMatchesSettlementIdentity,
  retainedProcessReconciliationProof,
} from "./workspace-mutation-authority";
import {
  type AdmissionIdentityRow,
  admissionMatchesAuthorityInput,
  selectExactAdmissionForUpdate,
  verifyResolvedAdmissionAuthority,
  workspaceMutationAuthorityFailure,
} from "./workspace-mutations";
import { inStates } from "../sql-states";

/** Promote one yielded provider exec into durable process authority. The parent
 * admission stays unsettled (`retained`) and a process holder is inserted in the
 * same transaction, so ordinary request/turn cleanup cannot open archive capture. */
export async function retainWorkspaceMutationProcess(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    processId: string;
    providerSessionId: number;
    admissionId: string;
    admittedWorkspaceGeneration: number;
    operation: string;
    providerBinding: {
      key: string;
      binding: ModalCheckpointProviderBinding;
    } | null;
    backgroundCommand?: {
      commandId: string;
      command: string;
    };
    /** A Docker or local command under the in-sandbox supervisor: any worker
     * built with that supervisor can reach it, older ones cannot. */
    inSandboxSupervisor?: boolean;
    /** An internal process the platform owns: a workspace file transfer
     * job, which the reconciler settles by sweeping the box. */
    purpose?: "workspace_transfer";
    /** For such an import job: its partial file in the workspace (an
     * absolute path in the box), which the reconciler removes if the job is
     * lost together with its private directory. */
    transferPartialPath?: string;
    owner:
      | {
          kind: "turn";
          turnId: string;
          executionGeneration: number;
          attemptId: string;
          holderId: string;
          sandboxGroupId: string;
          expectedEpoch: number;
          expectedInstanceId: string;
          routeKind?: "home" | "active";
          routeTargetId?: string | null;
          routeEpoch?: number;
        }
      | {
          kind: "direct";
          requestId: string;
          holderId: string;
          initiatorSubjectId: string;
          sandboxGroupId: string;
          expectedEpoch: number;
          expectedInstanceId: string;
          routeTargetId: string | null;
          routeEpoch: number;
        };
  },
): Promise<SandboxRetainedProcess> {
  if (!Number.isSafeInteger(input.providerSessionId) || input.providerSessionId <= 0) {
    throw new SandboxWorkspaceMutationFencedError(
      "process_fenced",
      "Retained provider session id must be a positive safe integer",
    );
  }
  if (input.backgroundCommand && input.backgroundCommand.commandId !== input.processId) {
    throw new SandboxWorkspaceMutationFencedError(
      "process_fenced",
      "Managed background command id must equal its exact retained process id",
    );
  }
  const operation = normalizeWorkspaceMutationOperation(input.operation);
  const providerBinding = input.providerBinding
    ? canonicalModalCheckpointProviderBinding(input.providerBinding.binding)
    : null;
  if (input.providerBinding && providerBinding?.key !== input.providerBinding.key) {
    throw new SandboxWorkspaceMutationFencedError(
      "process_fenced",
      "Retained process provider binding is not canonical",
    );
  }
  const authorityInput: TurnWorkspaceMutationAuthority | DirectWorkspaceMutationAuthority =
    input.owner.kind === "turn"
      ? {
          kind: "turn",
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.owner.turnId,
          executionGeneration: input.owner.executionGeneration,
          attemptId: input.owner.attemptId,
          holderId: input.owner.holderId,
          sandboxGroupId: input.owner.sandboxGroupId,
          expectedEpoch: input.owner.expectedEpoch,
          expectedInstanceId: input.owner.expectedInstanceId,
          routeKind: input.owner.routeKind ?? "home",
          routeTargetId:
            (input.owner.routeKind ?? "home") === "home"
              ? null
              : (input.owner.routeTargetId ?? null),
          ...(input.owner.routeEpoch === undefined ? {} : { routeEpoch: input.owner.routeEpoch }),
        }
      : {
          kind: "direct",
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          requestId: input.owner.requestId,
          holderId: input.owner.holderId,
          initiatorSubjectId: input.owner.initiatorSubjectId,
          sandboxGroupId: input.owner.sandboxGroupId,
          expectedEpoch: input.owner.expectedEpoch,
          expectedInstanceId: input.owner.expectedInstanceId,
          routeKind: "active",
          routeTargetId: input.owner.routeTargetId,
          routeEpoch: input.owner.routeEpoch,
        };
  const result = await retryRlsPersistence(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    {
      stage: "sandbox_retained_process_promotion",
      maxAttempts: 5,
      correlationId: input.processId,
    },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        if (input.backgroundCommand) {
          await lockBackgroundCommandWorkspaceLifecycle(tx, [input.workspaceId], "share");
        }
        // Use the same ownership prefix as mutation admission and settlement.
        // A stale authority still cannot strand a provider process: remember
        // the fence, durably promote the exact process, then reject its output
        // after this transaction commits.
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
          authorityInput.kind === "turn" ? authorityInput.attemptId : authorityInput.requestId;
        const admission = await selectExactAdmissionForUpdate(tx, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          admissionId: input.admissionId,
          actorKind,
          actorId,
          sessionId: input.sessionId,
          admittedWorkspaceGeneration: input.admittedWorkspaceGeneration,
          operation,
        });
        if (!admission || !admissionMatchesAuthorityInput(admission, authorityInput)) {
          throw new SandboxWorkspaceMutationFencedError(
            "admission_fenced",
            "Retained process did not match its exact parent admission",
          );
        }
        if (admission.provider_backend === "modal" && !providerBinding) {
          throw new SandboxWorkspaceMutationFencedError(
            "process_fenced",
            "Modal retained process requires its exact authenticated provider binding",
          );
        }
        if (admission.provider_backend !== "modal" && providerBinding) {
          throw new SandboxWorkspaceMutationFencedError(
            "process_fenced",
            "Only Modal retained processes may carry a Modal provider binding",
          );
        }
        const [existing] = await tx
          .select()
          .from(schema.sandboxRetainedProcesses)
          .where(eq(schema.sandboxRetainedProcesses.parentAdmissionId, input.admissionId))
          .limit(1);
        if (existing) {
          if (
            existing.id !== input.processId ||
            existing.providerSessionId !== input.providerSessionId ||
            existing.state !== "active" ||
            (existing.providerBindingKey !== null &&
              existing.providerBindingKey !== (providerBinding?.key ?? null))
          ) {
            throw new SandboxWorkspaceMutationFencedError(
              "process_fenced",
              "Parent admission is already bound to a different retained process",
            );
          }
        }
        let process = existing;
        if (process?.providerBindingKey === null && providerBinding) {
          const [bound] = await tx
            .update(schema.sandboxRetainedProcesses)
            .set({
              providerBindingKey: providerBinding.key,
              providerBinding: providerBinding.binding,
            })
            .where(
              and(
                eq(schema.sandboxRetainedProcesses.id, process.id),
                eq(schema.sandboxRetainedProcesses.state, "active"),
                isNull(schema.sandboxRetainedProcesses.providerBindingKey),
                isNull(schema.sandboxRetainedProcesses.providerBinding),
              ),
            )
            .returning();
          if (!bound) {
            throw new SandboxWorkspaceMutationFencedError(
              "process_fenced",
              "Retained process changed while binding its provider namespace",
            );
          }
          process = bound;
        }
        if (!process) {
          if (admission.provider_outcome !== null || admission.settled_at !== null) {
            throw new SandboxWorkspaceMutationFencedError(
              "admission_fenced",
              "Settled workspace mutation cannot be promoted to a retained process",
            );
          }
          // Holder mutations follow the canonical lease -> holder lock order.
          // The physical provider process already exists, so this lock does not
          // re-evaluate mutable attempt authority; it only serializes its
          // durable holder/refcount publication with acquire/release/reaping.
          const processLeases = await tx.execute<{ id: string }>(sql`
            select id from sandbox_leases
            where id = ${admission.lease_id}
            for update
          `);
          if (!processLeases[0]) {
            throw new SandboxWorkspaceMutationFencedError(
              "lease_fenced",
              "Retained process lease vanished before durable promotion",
            );
          }
          const processHolderId = `process:${input.processId}`;
          await tx.execute(sql`
            insert into sandbox_lease_holders
              (account_id, workspace_id, lease_id, kind, holder_id, subject_id,
               last_heartbeat_at)
            values (${input.accountId}, ${input.workspaceId}, ${admission.lease_id},
              'process', ${processHolderId}, ${input.sessionId}, now())
            on conflict (lease_id, kind, holder_id) do nothing
          `);
          const [created] = await tx
            .insert(schema.sandboxRetainedProcesses)
            .values({
              id: input.processId,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              leaseId: admission.lease_id,
              sandboxGroupId: admission.sandbox_group_id,
              parentAdmissionId: admission.id,
              holderId: processHolderId,
              ownerActorKind: admission.actor_kind as "turn" | "direct",
              ownerActorId: admission.actor_id,
              ownerTurnId: admission.turn_id,
              ownerAttemptId: admission.attempt_id,
              ownerExecutionGeneration:
                admission.execution_generation === null
                  ? null
                  : Number(admission.execution_generation),
              leaseEpoch: Number(admission.lease_epoch),
              providerBackend: admission.provider_backend,
              providerInstanceId: admission.provider_instance_id,
              providerBindingKey: providerBinding?.key ?? null,
              providerBinding: providerBinding?.binding ?? null,
              routeKind: admission.route_kind,
              routeTargetId: admission.route_target_id,
              routeEpoch: Number(admission.route_epoch),
              providerSessionId: input.providerSessionId,
              reconcilerVersion: input.inSandboxSupervisor ? 2 : 1,
              ...(input.purpose ? { purpose: input.purpose } : {}),
              ...(input.purpose && input.transferPartialPath
                ? { transferPartialPath: input.transferPartialPath }
                : {}),
              // The retained process inherits the EXACT authority admitted with
              // its parent operation. It is copied, never re-resolved: the
              // process may outlive the request or turn behind it, and a later
              // membership or visibility change must fence it rather than
              // silently re-own it.
              initiatorKind: admission.initiator_kind,
              initiatorSubjectId: admission.initiator_subject_id,
              initiatingHumanSubjectId: admission.initiating_human_subject_id,
              initiatorOrganizationMembershipId: admission.initiator_organization_membership_id,
              initiatorAuthorizationRevision:
                admission.initiator_authorization_revision === null
                  ? null
                  : Number(admission.initiator_authorization_revision),
              authorityEpoch:
                admission.authority_epoch === null ? null : Number(admission.authority_epoch),
              authorityVisibility: admission.authority_visibility,
              authorityOwnerOrganizationMembershipId:
                admission.authority_owner_organization_membership_id,
              state: "active",
            })
            .returning();
          await tx.execute(sql`
            update sandbox_workspace_mutation_admissions set provider_outcome = 'retained'
            where id = ${admission.id} and provider_outcome is null and settled_at is null
          `);
          await tx.execute(sql`
            update sandbox_leases as lease set
              refcount = counts.total,
              turn_holders = counts.turns,
              viewer_holders = counts.viewers,
              updated_at = now()
            from (
              select count(*)::int as total,
                count(*) filter (where kind = 'turn')::int as turns,
                count(*) filter (where kind = 'viewer')::int as viewers
              from sandbox_lease_holders
              where lease_id = ${admission.lease_id}
            ) as counts
            where lease.id = ${admission.lease_id}
          `);
          process = created;
        }

        // A yielded provider process is already a physical outcome. Persist its
        // exact route and non-TTL holder even when the earlier authority check
        // found a stale route/turn, then report staleness after commit.
        if (authorityFailure) {
          return {
            process: mapRetainedProcess(process!),
            failure: authorityFailure,
          };
        }
        if (!authority) {
          throw new Error("Retained process promotion lost its locked authority");
        }
        const identity = await verifyResolvedAdmissionAuthority(tx, authority, admission);
        if (identity.failure !== null) {
          return { process: mapRetainedProcess(process!), failure: identity };
        }
        if (input.backgroundCommand) {
          if (authorityInput.kind === "direct") {
            const effectiveControl = await evaluateSessionControl(
              tx,
              input.workspaceId,
              input.sessionId,
              { lock: "none" },
            );
            if (effectiveControl.state !== "active") {
              return {
                process: mapRetainedProcess(process!),
                failure: {
                  failure: "attempt_fenced" as const,
                  detail: "Managed background command adoption was preceded by Pause or Cancel",
                },
              };
            }
          }
          await insertManagedSessionBackgroundCommandInTransaction(tx, {
            ...input,
            retainedProcessId: input.processId,
            ...input.backgroundCommand,
          });
        }
        return { process: mapRetainedProcess(process!), failure: identity };
      }),
  );
  if (result.failure.failure !== null) {
    throw new SandboxRetainedProcessPromotionFencedError(
      result.failure.failure,
      result.failure.detail,
      result.process,
    );
  }
  return result.process;
}

/** Read one retained process by durable UUID. Callers must use the copied route
 * identity; a numeric provider session id alone is never sufficient authority. */
export async function getRetainedProcess(
  db: Database,
  input: { workspaceId: string; sessionId: string; processId: string },
): Promise<SandboxRetainedProcess | null> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sandboxRetainedProcesses)
      .where(
        and(
          eq(schema.sandboxRetainedProcesses.workspaceId, input.workspaceId),
          eq(schema.sandboxRetainedProcesses.sessionId, input.sessionId),
          eq(schema.sandboxRetainedProcesses.id, input.processId),
        ),
      )
      .limit(1);
    return row ? mapRetainedProcess(row) : null;
  });
}

/** The session background command a later turn of the same session reaches
 * by the provider handle an earlier turn returned to the model. The handle is
 * a lookup key here, not authority: the row must be an active process of this
 * exact session, on the caller's exact home lease epoch and provider instance,
 * whose lifecycle was transferred to a still-running background command.
 * Anything else, or more than one match, is null. */
export async function findRunningSessionBackgroundProcess(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    providerSessionId: number;
    providerBackend: string;
    /** Omit only when the caller binds the result to an exact live backend
     * identity itself; more than one match is then null as well. */
    providerInstanceId?: string | undefined;
    leaseEpoch?: number | undefined;
  },
): Promise<SandboxRetainedProcess | null> {
  if (!Number.isSafeInteger(input.providerSessionId) || input.providerSessionId <= 0) return null;
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const process = schema.sandboxRetainedProcesses;
    const background = schema.sessionBackgroundCommands;
    const rows = await scopedDb
      .select()
      .from(process)
      .where(
        and(
          eq(process.workspaceId, input.workspaceId),
          eq(process.sessionId, input.sessionId),
          eq(process.providerSessionId, input.providerSessionId),
          inStates(process.state, ["active"]),
          eq(process.providerBackend, input.providerBackend),
          ...(input.providerInstanceId === undefined
            ? []
            : [eq(process.providerInstanceId, input.providerInstanceId)]),
          ...(input.leaseEpoch === undefined ? [] : [eq(process.leaseEpoch, input.leaseEpoch)]),
          eq(process.routeKind, "home"),
          isNull(process.routeTargetId),
          exists(
            scopedDb
              .select({ id: background.id })
              .from(background)
              .where(
                and(
                  eq(background.workspaceId, process.workspaceId),
                  eq(background.sessionId, process.sessionId),
                  eq(background.retainedProcessId, process.id),
                  eq(background.state, "running"),
                ),
              ),
          ),
        ),
      )
      .limit(2);
    return rows.length === 1 ? mapRetainedProcess(rows[0]!) : null;
  });
}

/** The newest retained-process kind this build's reaper can reach. Version 2
 * adds Docker and local commands under the in-sandbox supervisor. The claim
 * returns only rows at or below the caller's version, so during a rolling
 * deploy an older worker's reaper leaves newer rows to a newer worker instead
 * of probing its own memory for them and settling a live command as lost. */
export const RETAINED_PROCESS_RECONCILER_VERSION = 2;

/** Claim a bounded, oldest-due batch of active retained processes whose exact
 * owner attempt is closed, whose direct request returned, or whose lifecycle
 * was explicitly transferred to a session background command. Claim
 * expiry only recovers coordination after worker death; it is never provider
 * exit proof. Rows that settle between the global claim and scoped read are
 * deliberately omitted. */
export async function claimTerminalRetainedProcesses(
  db: Database,
  input: { claimId: string; limit: number; claimTtlMs: number },
): Promise<SandboxRetainedProcessReconciliationClaim[]> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) {
    throw new Error("Retained process reconciliation limit must be between 1 and 100");
  }
  if (
    !Number.isSafeInteger(input.claimTtlMs) ||
    input.claimTtlMs < 0 ||
    input.claimTtlMs > 3_600_000
  ) {
    throw new Error("Retained process reconciliation claim TTL is invalid");
  }
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    session_id: string;
    process_id: string;
    claim_id: string;
    owner_state: string;
    owner_attempt_outcome: string | null;
  }>(
    db,
    sql`
      select account_id, workspace_id, session_id, process_id, claim_id,
        owner_state, owner_attempt_outcome
      from opengeni_private.claim_terminal_retained_processes(
        ${input.claimId}::uuid, ${input.limit}::integer, ${input.claimTtlMs}::bigint,
        ${RETAINED_PROCESS_RECONCILER_VERSION}::integer
      )
    `,
  );
  const claims: SandboxRetainedProcessReconciliationClaim[] = [];
  for (const row of rows) {
    const process = await getRetainedProcess(db, {
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
      processId: row.process_id,
    });
    if (
      !process ||
      process.accountId !== row.account_id ||
      process.state !== "active" ||
      process.reconcileClaimId !== row.claim_id
    ) {
      continue;
    }
    claims.push({
      process,
      claimId: row.claim_id,
      ownerState: row.owner_state,
      ownerAttemptOutcome: row.owner_attempt_outcome,
    });
  }
  return claims;
}

/**
 * Adopt the provider namespace for one legacy retained process only after a
 * positive lookup of its exact historical Modal sandbox. A NotFound response
 * is deliberately insufficient: without a pre-existing binding it cannot
 * distinguish deletion from a credential/workspace change.
 */
export async function bindRetainedProcessProviderIdentity(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    processId: string;
    expected: SandboxRetainedProcessIdentity;
    claimId: string;
    providerBindingKey: string;
    providerBinding: ModalCheckpointProviderBinding;
  },
): Promise<SandboxRetainedProcess> {
  const binding = canonicalModalCheckpointProviderBinding(input.providerBinding);
  if (!binding || binding.key !== input.providerBindingKey) {
    throw new SandboxWorkspaceMutationFencedError(
      "process_fenced",
      "Retained process provider binding is not canonical",
    );
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [process] = await tx
          .select()
          .from(schema.sandboxRetainedProcesses)
          .where(
            and(
              eq(schema.sandboxRetainedProcesses.accountId, input.accountId),
              eq(schema.sandboxRetainedProcesses.workspaceId, input.workspaceId),
              eq(schema.sandboxRetainedProcesses.sessionId, input.sessionId),
              eq(schema.sandboxRetainedProcesses.id, input.processId),
            ),
          )
          .for("update")
          .limit(1);
        if (
          !process ||
          process.state !== "active" ||
          process.providerBackend !== "modal" ||
          !retainedProcessMatchesSettlementIdentity(process, input.expected)
        ) {
          throw new SandboxWorkspaceMutationFencedError(
            "process_fenced",
            "Retained process binding did not match an active copied Modal identity",
          );
        }
        if (process.reconcileClaimId !== input.claimId) {
          throw new SandboxWorkspaceMutationFencedError(
            "process_fenced",
            "Retained process binding claim was lost or superseded",
          );
        }
        if (process.providerBindingKey !== null || process.providerBinding !== null) {
          const existing = canonicalModalCheckpointProviderBinding(process.providerBinding);
          if (!existing || existing.key !== binding.key) {
            throw new SandboxWorkspaceMutationFencedError(
              "process_fenced",
              "Retained process already belongs to a different provider namespace",
            );
          }
          return mapRetainedProcess(process);
        }
        const [updated] = await tx
          .update(schema.sandboxRetainedProcesses)
          .set({
            providerBindingKey: binding.key,
            providerBinding: binding.binding,
            lastReconcileOutcome: "provider_binding_adopted",
          })
          .where(
            and(
              eq(schema.sandboxRetainedProcesses.id, process.id),
              eq(schema.sandboxRetainedProcesses.state, "active"),
              eq(schema.sandboxRetainedProcesses.reconcileClaimId, input.claimId),
              isNull(schema.sandboxRetainedProcesses.providerBindingKey),
              isNull(schema.sandboxRetainedProcesses.providerBinding),
            ),
          )
          .returning();
        if (!updated) {
          throw new SandboxWorkspaceMutationFencedError(
            "process_fenced",
            "Retained process changed while adopting its provider namespace",
          );
        }
        return mapRetainedProcess(updated);
      }),
  );
}

/** Durably checkpoint exact provider exit/loss proof before canonical
 * settlement. This closes the worker-death window between provider observation
 * and settlement without converting owner state, age, timeout, or claim expiry
 * into physical proof. */
export async function recordRetainedProcessReconciliationProof(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    processId: string;
    expected: SandboxRetainedProcessIdentity;
    claimId: string;
    proof: RetainedProcessProviderProof;
  },
): Promise<SandboxRetainedProcess> {
  if (
    input.proof.outcome === "exited" &&
    (!Number.isSafeInteger(input.proof.exitCode) || input.proof.exitCode === null)
  ) {
    throw new SandboxWorkspaceMutationFencedError(
      "process_fenced",
      "Retained process reconciliation exit proof requires a safe integer exit code",
    );
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [process] = await tx
          .select()
          .from(schema.sandboxRetainedProcesses)
          .where(
            and(
              eq(schema.sandboxRetainedProcesses.accountId, input.accountId),
              eq(schema.sandboxRetainedProcesses.workspaceId, input.workspaceId),
              eq(schema.sandboxRetainedProcesses.sessionId, input.sessionId),
              eq(schema.sandboxRetainedProcesses.id, input.processId),
            ),
          )
          .for("update")
          .limit(1);
        if (
          !process ||
          process.state !== "active" ||
          !retainedProcessMatchesSettlementIdentity(process, input.expected)
        ) {
          throw new SandboxWorkspaceMutationFencedError(
            "process_fenced",
            "Retained process proof did not match an active copied durable identity",
          );
        }
        if (process.reconcileClaimId !== input.claimId) {
          throw new SandboxWorkspaceMutationFencedError(
            "process_fenced",
            "Retained process proof claim was lost or superseded",
          );
        }
        const existing = mapRetainedProcess(process);
        const existingProof = retainedProcessReconciliationProof(existing);
        if (existingProof) {
          if (
            existingProof.outcome !== input.proof.outcome ||
            existingProof.exitCode !== input.proof.exitCode ||
            existingProof.reason !== input.proof.reason
          ) {
            throw new SandboxWorkspaceMutationFencedError(
              "process_fenced",
              "Retained process already carries different provider proof",
            );
          }
          return existing;
        }
        const [updated] = await tx
          .update(schema.sandboxRetainedProcesses)
          .set({
            reconcileProofOutcome: input.proof.outcome,
            reconcileProofExitCode: input.proof.exitCode,
            reconcileProofReason: input.proof.reason,
            reconcileProofObservedAt: new Date(),
            lastReconcileOutcome: `proof_${input.proof.outcome}`,
          })
          .where(
            and(
              eq(schema.sandboxRetainedProcesses.id, process.id),
              eq(schema.sandboxRetainedProcesses.state, "active"),
              eq(schema.sandboxRetainedProcesses.reconcileClaimId, input.claimId),
            ),
          )
          .returning();
        if (!updated) {
          throw new SandboxWorkspaceMutationFencedError(
            "process_fenced",
            "Retained process changed while checkpointing provider proof",
          );
        }
        return mapRetainedProcess(updated);
      }),
  );
}

/** Release one exact reconciliation claim after an ambiguous/running provider
 * observation. This schedules a bounded retry but never changes process,
 * admission, holder, lease, archive, snapshot, or workspace state. */
export async function deferRetainedProcessReconciliation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    processId: string;
    expected: SandboxRetainedProcessIdentity;
    claimId: string;
    outcome: string;
    retryAfterMs: number;
  },
): Promise<boolean> {
  const outcome = normalizeRetainedProcessReconciliationOutcome(input.outcome);
  if (
    !Number.isSafeInteger(input.retryAfterMs) ||
    input.retryAfterMs < 0 ||
    input.retryAfterMs > 86_400_000
  ) {
    throw new SandboxWorkspaceMutationFencedError(
      "process_fenced",
      "Retained process reconciliation retry delay is invalid",
    );
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [process] = await tx
          .select()
          .from(schema.sandboxRetainedProcesses)
          .where(
            and(
              eq(schema.sandboxRetainedProcesses.accountId, input.accountId),
              eq(schema.sandboxRetainedProcesses.workspaceId, input.workspaceId),
              eq(schema.sandboxRetainedProcesses.sessionId, input.sessionId),
              eq(schema.sandboxRetainedProcesses.id, input.processId),
            ),
          )
          .for("update")
          .limit(1);
        if (!process || !retainedProcessMatchesSettlementIdentity(process, input.expected)) {
          throw new SandboxWorkspaceMutationFencedError(
            "process_fenced",
            "Retained process reconciliation did not match the copied durable identity",
          );
        }
        if (process.state !== "active") return false;
        if (process.reconcileClaimId !== input.claimId) {
          throw new SandboxWorkspaceMutationFencedError(
            "process_fenced",
            "Retained process reconciliation claim was lost or superseded",
          );
        }
        const [updated] = await tx
          .update(schema.sandboxRetainedProcesses)
          .set({
            reconcileAfter: new Date(Date.now() + input.retryAfterMs),
            reconcileClaimId: null,
            reconcileClaimedAt: null,
            lastReconcileOutcome: outcome,
          })
          .where(
            and(
              eq(schema.sandboxRetainedProcesses.id, process.id),
              eq(schema.sandboxRetainedProcesses.state, "active"),
              eq(schema.sandboxRetainedProcesses.reconcileClaimId, input.claimId),
            ),
          )
          .returning({ id: schema.sandboxRetainedProcesses.id });
        return Boolean(updated);
      }),
  );
}

export async function countActiveRetainedProcessesByOwnerState(
  db: Database,
): Promise<ActiveRetainedProcessOwnerCount[]> {
  const rows = await rawRows<{
    owner_state: string;
    active_count: number | string;
    terminal_owner_count: number | string;
  }>(
    db,
    sql`
      select owner_state, active_count, terminal_owner_count
      from opengeni_private.count_active_retained_processes_by_owner_state()
    `,
  );
  return rows.map((row) => ({
    ownerState: row.owner_state,
    activeCount: Number(row.active_count),
    terminalOwnerCount: Number(row.terminal_owner_count),
  }));
}

export async function countExpiredDrainingSandboxLeases(
  db: Database,
): Promise<ExpiredDrainingSandboxLeaseCount[]> {
  const rows = await rawRows<{
    backend: string;
    age_bucket: ExpiredDrainingSandboxLeaseCount["ageBucket"];
    count: number | string;
  }>(
    db,
    sql`
      select backend, age_bucket, count
      from opengeni_private.count_expired_draining_sandbox_leases()
    `,
  );
  return rows.map((row) => ({
    backend: row.backend,
    ageBucket: row.age_bucket,
    count: Number(row.count),
  }));
}

/** Settle an exact retained process only after exit or definitive loss proof.
 * The process row, parent admission, non-TTL holder, lease count, and any
 * linked background-command terminal input commit atomically. A duplicate
 * terminal state + exit code is idempotent and
 * preserves the first durable evidence reason; contradictory physical truth
 * fails closed. */
export async function settleRetainedProcess(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    processId: string;
    expected: SandboxRetainedProcessIdentity;
    reconciliationClaimId?: string;
    outcome: "exited" | "lost";
    exitCode?: number | null;
    reason: string;
    idleGraceMs: number;
  },
): Promise<{
  settled: boolean;
  process: SandboxRetainedProcess;
  backgroundCommandEvents: SessionEvent[];
  /** Committed wakes to signal after commit; see `signalBackgroundCommandWakes`. */
  backgroundCommandWakes: SessionWorkflowWake[];
}> {
  return settleRetainedProcessWithAuthority(db, input);
}

/** Only call for an authenticated, typed provider response proving this exact
 * retained launch was never started. Ambiguous dispatch is NOT rejection proof.
 * The command equality and empty launch checks repeat under the settlement lock. */
export async function rejectRetainedSupervisedLaunch(
  db: Database,
  scope: { accountId: string; workspaceId: string; sessionId: string; processId: string },
  command: ModalRouterProviderCommand,
): Promise<void> {
  const expectedCommand = ModalRouterProviderCommand.parse(command);
  if (!expectedCommand.supervision) throw new Error("Launch rejection requires supervision");
  const process = await getRetainedProcess(db, scope);
  if (!process) throw new Error("Retained supervised launch is unavailable");
  await settleRetainedProcessWithAuthority(
    db,
    {
      ...scope,
      expected: process,
      outcome: "lost",
      reason: "provider_start_rejected",
      idleGraceMs: 0,
    },
    expectedCommand,
  );
}

/** Compose the leaf cursor/proof persistence with canonical settlement. The
 * leaf subpath cannot import this root without reversing the DB boundary. */
export function retainedProviderCommandPersistence(
  ...[db, scope, publish]: Parameters<typeof retainedProviderCommandState>
) {
  return {
    ...retainedProviderCommandState(db, scope, publish),
    rejectSupervisedLaunch: (command: ModalRouterProviderCommand) =>
      rejectRetainedSupervisedLaunch(db, scope, command),
  };
}

// Never expose the launch-rejection authority on the public generic settlement
// input: ordinary lost callbacks must not become never-started evidence.
async function settleRetainedProcessWithAuthority(
  db: Database,
  input: Parameters<typeof settleRetainedProcess>[1],
  rejectedLaunch?: ModalRouterProviderCommand,
): ReturnType<typeof settleRetainedProcess> {
  const reason = normalizeRetainedProcessSettlementReason(input.reason);
  const exitCode = input.outcome === "exited" ? (input.exitCode ?? null) : null;
  if (exitCode !== null && !Number.isSafeInteger(exitCode)) {
    throw new SandboxWorkspaceMutationFencedError(
      "process_fenced",
      "Retained process exit code must be a safe integer or null",
    );
  }
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const session = await lockWorkspaceMutationSessionTx(tx, input.workspaceId, input.sessionId);
      const [process] = await tx
        .select()
        .from(schema.sandboxRetainedProcesses)
        .where(
          and(
            eq(schema.sandboxRetainedProcesses.accountId, input.accountId),
            eq(schema.sandboxRetainedProcesses.workspaceId, input.workspaceId),
            eq(schema.sandboxRetainedProcesses.sessionId, input.sessionId),
            eq(schema.sandboxRetainedProcesses.id, input.processId),
          ),
        )
        .for("update")
        .limit(1);
      if (!process) {
        throw new SandboxWorkspaceMutationFencedError(
          "process_fenced",
          "Retained process settlement did not match a durable process",
        );
      }
      if (!retainedProcessMatchesSettlementIdentity(process, input.expected)) {
        throw new SandboxWorkspaceMutationFencedError(
          "process_fenced",
          "Retained process settlement did not match the copied durable identity",
        );
      }
      if (rejectedLaunch) {
        if (
          input.outcome !== "lost" ||
          reason !== "provider_start_rejected" ||
          !isDeepStrictEqual(process.providerCommand, rejectedLaunch) ||
          process.supervisionReceipt !== null ||
          process.supervisionOutputCaptured ||
          process.reconcileProofOutcome !== null ||
          process.providerCommandInputIndex !== 0 ||
          !Object.values(rejectedLaunch.streams).every(
            (stream) =>
              stream.byteOffset === 0 &&
              stream.utf8Remainder === "" &&
              !stream.eof &&
              stream.exitCode === null,
          ) ||
          (process.state !== "active" &&
            (process.state !== "lost" || process.settlementReason !== reason))
        ) {
          throw new SandboxWorkspaceMutationFencedError(
            "process_fenced",
            "Launch rejection requires the exact pristine retained invocation",
          );
        }
        const [children] = await tx.execute<{ present: boolean }>(sql`
          select exists(select 1 from sandbox_workspace_mutation_admissions
            where account_id=${input.accountId} and workspace_id=${input.workspaceId}
              and actor_kind='process' and actor_id=${input.processId}) as present
        `);
        if (children?.present)
          throw new SandboxWorkspaceMutationFencedError(
            "process_fenced",
            "Launch rejection cannot retire admitted process input",
          );
      }
      if (process.state !== "active") {
        if (process.state !== input.outcome || process.exitCode !== exitCode) {
          throw new SandboxRetainedProcessTerminalError(process.state, process.exitCode);
        }
        await tx
          .update(schema.sandboxPtySessions)
          .set({ status: "closed", closedAt: new Date() })
          .where(
            and(
              eq(schema.sandboxPtySessions.retainedProcessId, process.id),
              inStates(schema.sandboxPtySessions.status, ["open"]),
            ),
          );
        const terminalProcess = mapRetainedProcess(process);
        const commandMutation = backgroundCommandTerminalMutation({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
        });
        await settleSessionBackgroundCommandForRetainedProcessInTransaction(
          tx,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            retainedProcessId: input.processId,
            outcome: input.outcome,
            exitCode,
            reason: terminalProcess.settlementReason ?? reason,
          },
          commandMutation,
        );
        return {
          settled: false,
          process: terminalProcess,
          backgroundCommandEvents: [...commandMutation.events],
          backgroundCommandWakes: [...commandMutation.wakes],
        };
      }
      if (
        input.reconciliationClaimId !== undefined &&
        process.reconcileClaimId !== input.reconciliationClaimId
      ) {
        throw new SandboxWorkspaceMutationFencedError(
          "process_fenced",
          "Retained process settlement reconciliation claim was lost or superseded",
        );
      }
      const durableProof = retainedProcessReconciliationProof(mapRetainedProcess(process));
      if (
        process.providerCommand?.kind === "modal-router-v1" &&
        process.providerCommand.supervision &&
        !rejectedLaunch &&
        (input.outcome !== "exited" ||
          !process.supervisionReceipt ||
          !process.supervisionOutputCaptured ||
          exitCode !== process.supervisionReceipt.leaderExitCode)
      ) {
        throw new SandboxWorkspaceMutationFencedError(
          "process_fenced",
          "Supervised command requires immutable quiescence, provider termination and captured output",
        );
      }
      if (
        durableProof &&
        (durableProof.outcome !== input.outcome || durableProof.exitCode !== exitCode)
      ) {
        throw new SandboxWorkspaceMutationFencedError(
          "process_fenced",
          "Retained process settlement conflicts with checkpointed provider proof",
        );
      }
      const wasAwaitingQuiescence =
        process.ownerAttemptId !== null &&
        (await hasPendingSessionAttemptQuiescenceTx(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          attemptId: process.ownerAttemptId,
        }));
      const admissions = await tx.execute<AdmissionIdentityRow>(sql`
          select * from sandbox_workspace_mutation_admissions
          where id = ${process.parentAdmissionId}
            and account_id = ${input.accountId}
            and workspace_id = ${input.workspaceId}
            and session_id = ${input.sessionId}
            and lease_id = ${process.leaseId}
            and sandbox_group_id = ${process.sandboxGroupId}
            and lease_epoch = ${process.leaseEpoch}
            and provider_backend = ${process.providerBackend}
            and provider_instance_id = ${process.providerInstanceId}
            and route_kind = ${process.routeKind}
            and route_target_id is not distinct from ${process.routeTargetId}
            and route_epoch = ${process.routeEpoch}
            and provider_outcome = 'retained'
            and settled_at is null
          for update
        `);
      if (!admissions[0]) {
        throw new SandboxWorkspaceMutationFencedError(
          "admission_fenced",
          "Retained process parent admission is not open",
        );
      }
      const leases = await tx.execute<LeaseRow>(sql`
          select * from sandbox_leases
          where id = ${process.leaseId}
            and account_id = ${input.accountId}
            and workspace_id = ${input.workspaceId}
            and sandbox_group_id = ${process.sandboxGroupId}
          for update
        `);
      const lease = leases[0];
      if (!lease) {
        throw new SandboxWorkspaceMutationFencedError(
          "lease_fenced",
          "Retained process settlement lease no longer exists",
        );
      }
      const processOwnsCurrentLease =
        Number(lease.lease_epoch) === process.leaseEpoch &&
        lease.backend === process.providerBackend &&
        lease.instance_id === process.providerInstanceId;
      // A successor lease may inherit stale process-holder rows from the old
      // provider identity. Removing those rows is necessary, but only a
      // reconciliation claim carrying durable provider exit/loss proof may
      // cross that identity boundary. A late owner callback without such a
      // proof remains fenced.
      if (
        !processOwnsCurrentLease &&
        (input.reconciliationClaimId === undefined || durableProof === null)
      ) {
        throw new SandboxWorkspaceMutationFencedError(
          "lease_fenced",
          "Superseded retained process settlement requires durable provider proof",
        );
      }
      await tx
        .update(schema.sandboxPtySessions)
        .set({ status: "closed", closedAt: new Date() })
        .where(
          and(
            eq(schema.sandboxPtySessions.retainedProcessId, process.id),
            inStates(schema.sandboxPtySessions.status, ["open"]),
          ),
        );
      const [priorRejectionBinding] = rejectedLaunch
        ? await tx.execute<{ value: string | null }>(sql`
        select current_setting('opengeni.supervised_launch_rejection_binding', true) as value
      `)
        : [];
      if (rejectedLaunch)
        await tx.execute(sql`
        select set_config('opengeni.supervised_launch_rejection_binding',
          ${JSON.stringify({ processId: process.id, command: rejectedLaunch })}, true)
      `);
      const [updated] = await tx
        .update(schema.sandboxRetainedProcesses)
        .set({
          state: input.outcome,
          exitCode,
          // A checkpointed provider proof is the first durable evidence for
          // this physical terminal state. A later owner/reaper observation
          // may classify the same state + exit code differently, but it must
          // not overwrite that already-durable evidence provenance.
          settlementReason: durableProof?.reason ?? reason,
          settledAt: new Date(),
          reconcileClaimId: null,
          reconcileClaimedAt: null,
          lastReconcileOutcome:
            input.reconciliationClaimId === undefined
              ? `owner_settled_${input.outcome}`
              : `reconciled_${input.outcome}`,
        })
        .where(
          and(
            eq(schema.sandboxRetainedProcesses.id, process.id),
            eq(schema.sandboxRetainedProcesses.state, "active"),
          ),
        )
        .returning();
      if (rejectedLaunch)
        await tx.execute(sql`
        select set_config('opengeni.supervised_launch_rejection_binding', ${priorRejectionBinding?.value ?? ""}, true)
      `);
      if (!updated) {
        throw new SandboxWorkspaceMutationFencedError(
          "process_fenced",
          "Retained process changed while its row was locked",
        );
      }
      await tx.execute(sql`
          update sandbox_workspace_mutation_admissions set
            provider_outcome = ${input.outcome === "exited" ? "resolved" : "rejected"},
            settled_at = now()
          where id = ${process.parentAdmissionId}
            and provider_outcome = 'retained' and settled_at is null
        `);
      await tx.execute(sql`
          delete from sandbox_lease_holders
          where lease_id = ${process.leaseId}
            and account_id = ${input.accountId}
            and workspace_id = ${input.workspaceId}
            and kind = 'process' and holder_id = ${process.holderId}
        `);
      const [counts] = await tx.execute<{
        total: number;
        turns: number;
        viewers: number;
      }>(sql`
          select count(*)::int as total,
            count(*) filter (where kind = 'turn')::int as turns,
            count(*) filter (where kind = 'viewer')::int as viewers
          from sandbox_lease_holders where lease_id = ${process.leaseId}
        `);
      const enterDraining = processOwnsCurrentLease && (counts?.total ?? 0) === 0;
      await tx.execute(sql`
          update sandbox_leases set
            refcount = ${counts?.total ?? 0},
            turn_holders = ${counts?.turns ?? 0},
            viewer_holders = ${counts?.viewers ?? 0},
            ${
              enterDraining
                ? sql`liveness = case when liveness = 'warm' then 'draining' else liveness end,
                      expires_at = case when liveness = 'warm'
                        then case when rotation_requested_at is not null
                          then now()
                          else now() + (${String(input.idleGraceMs)} || ' milliseconds')::interval
                        end
                        else expires_at end,`
                : sql``
            }
            updated_at = now()
          where id = ${process.leaseId}
            and sandbox_group_id = ${process.sandboxGroupId}
        `);
      const settledProcess = mapRetainedProcess(updated);
      const commandMutation = backgroundCommandTerminalMutation({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
      });
      await settleSessionBackgroundCommandForRetainedProcessInTransaction(
        tx,
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          retainedProcessId: input.processId,
          outcome: input.outcome,
          exitCode,
          reason: settledProcess.settlementReason ?? reason,
        },
        commandMutation,
      );
      const setupAwaitingCompletion =
        process.ownerAttemptId &&
        session.status === "recovering" &&
        (await hasWaitingSandboxSetupForWriterTx(
          tx,
          input.workspaceId,
          input.sessionId,
          "turn",
          process.ownerAttemptId,
        ));
      // A read-only (archived or imported) chat refuses wakes and has no turn
      // to resume; its restore wakes it afresh.
      if (
        process.ownerAttemptId &&
        session.contentArchiveState === null &&
        session.importedArchiveImportId === null &&
        (setupAwaitingCompletion ||
          wasAwaitingQuiescence ||
          (await hasPendingSessionAttemptQuiescenceTx(tx, {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            attemptId: process.ownerAttemptId,
          })))
      ) {
        await enqueueSessionWorkflowWakeInTransaction(tx, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          temporalWorkflowId: session.temporalWorkflowId ?? `session-${input.sessionId}`,
          reason: "retained_process_settled_quiescence",
        });
      }
      return {
        settled: true,
        process: settledProcess,
        backgroundCommandEvents: [...commandMutation.events],
        backgroundCommandWakes: [...commandMutation.wakes],
      };
    },
  );
}
