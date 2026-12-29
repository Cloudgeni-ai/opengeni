import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext, withSessionActivityRlsContext } from "../database";
import {
  type SandboxRetainedProcessIdentity,
  lockWorkspaceMutationSessionTx,
  retainedProcessMatchesSettlementIdentity,
} from "../sandbox/workspace-mutation-authority";
import {
  type TurnAttemptFenceRejectReason,
  lockTurnAttemptWriteFenceTx,
} from "../session-attempt-fence";
import {
  insertConnectedMachineSessionBackgroundCommandInTransaction,
  insertManagedSessionBackgroundCommandInTransaction,
} from "../session-background-commands/admission";
import { evaluateSessionWriteAdmissionControl } from "../session-control/write-admission";
import { lockBackgroundCommandWorkspaceLifecycle } from "../workspaces/deletion";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

export class SessionBackgroundCommandAdoptionFencedError extends Error {
  readonly name = "SessionBackgroundCommandAdoptionFencedError";

  constructor(public readonly reason: TurnAttemptFenceRejectReason) {
    super(`Background command adoption rejected by turn-attempt fence (${reason})`);
  }
}

/** Transfer one exact Connected Machine operation from a live turn attempt to
 * its session. The canonical write fence gives adoption a total order with
 * Steer, session/workspace Pause, terminal Cancel, and quiescent tree deletion:
 * an earlier adoption is visible to later control, while earlier control makes
 * this stale attempt fail before a session-owned row can appear. */
export async function adoptConnectedMachineSessionBackgroundCommand(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    executionGeneration: number;
    attemptId: string;
    commandId: string;
    controlWorkspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    opId: string;
    command: string;
    /** Record an operation the turn already reported as failed because its
     * machine stopped answering. It enters the ledger with a stop request and
     * needs only proof that this exact attempt launched it: recording a stop
     * grants nothing, so Pause, cancellation or a finished attempt must not
     * leave the operation owned by a turn that can no longer stop it. */
    abandoned?: boolean;
  },
) {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        // A Connected Machine locator may retain both the owning workspace and
        // a distinct physical origin workspace. Lock both prefixes in stable
        // order before the canonical attempt fence so deletion of either side
        // cannot cross or deadlock the adoption transaction.
        await lockBackgroundCommandWorkspaceLifecycle(
          tx,
          [input.workspaceId, input.controlWorkspaceId],
          "share",
        );
        if (input.abandoned) {
          const [attempt] = await tx
            .select({ id: schema.sessionTurnAttempts.id })
            .from(schema.sessionTurnAttempts)
            .where(
              and(
                eq(schema.sessionTurnAttempts.accountId, input.accountId),
                eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
                eq(schema.sessionTurnAttempts.sessionId, input.sessionId),
                eq(schema.sessionTurnAttempts.turnId, input.turnId),
                eq(schema.sessionTurnAttempts.executionGeneration, input.executionGeneration),
                eq(schema.sessionTurnAttempts.id, input.attemptId),
              ),
            )
            .limit(1);
          if (!attempt) throw new SessionBackgroundCommandAdoptionFencedError("not_found");
          return await insertConnectedMachineSessionBackgroundCommandInTransaction(tx, input);
        }
        const fence = await lockTurnAttemptWriteFenceTx(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: input.executionGeneration,
          attemptId: input.attemptId,
        });
        if (!fence.allowed) {
          throw new SessionBackgroundCommandAdoptionFencedError(fence.reason);
        }
        if (fence.session.accountId !== input.accountId) {
          throw new SessionBackgroundCommandAdoptionFencedError("attempt_changed");
        }
        return await insertConnectedMachineSessionBackgroundCommandInTransaction(tx, input);
      }),
  );
}

/** Record one exact Connected Machine or compute operation that a request
 * outside any turn (a direct terminal or file request) abandoned because its
 * machine stopped answering or its agent connection was replaced. The row
 * starts with a stop request bound to the exact enrollment, connection
 * instance and operation, so the reconciler alone decides its outcome: it
 * stops the operation if that runner answers again and settles it once the
 * runner is provably retired. Recording a stop grants nothing, so no turn
 * fence is needed; the workspace lifecycle locks order it against deletion. */
export async function recordAbandonedDirectConnectedMachineCommand(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    commandId: string;
    controlWorkspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    opId: string;
    command: string;
  },
) {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockBackgroundCommandWorkspaceLifecycle(
          tx,
          [input.workspaceId, input.controlWorkspaceId],
          "share",
        );
        return await insertConnectedMachineSessionBackgroundCommandInTransaction(tx, {
          ...input,
          abandoned: true,
        });
      }),
  );
}

/** Record one exact Connected Machine or compute operation the platform runs
 * for itself, outside any turn: a workspace file transfer job whose launch
 * yielded while the job keeps running. The reconciler stops (when
 * `abandoned`, because its machine stopped answering) or settles it like any
 * connected command, but its row has a `purpose`, so no model or person ever
 * sees, reads, stops, counts or is woken by it (visibleBackgroundCommand),
 * and its settlement appends no event or model input. Like an abandoned
 * direct command it needs no turn fence; the workspace lifecycle locks order
 * it against deletion. */
export async function recordInternalConnectedMachineOperation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    commandId: string;
    controlWorkspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    opId: string;
    command: string;
    purpose: "workspace_transfer";
    abandoned?: boolean;
  },
) {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockBackgroundCommandWorkspaceLifecycle(
          tx,
          [input.workspaceId, input.controlWorkspaceId],
          "share",
        );
        return await insertConnectedMachineSessionBackgroundCommandInTransaction(tx, input);
      }),
  );
}

/** Transfer one exact managed retained process from a live turn attempt to its
 * session. Retaining the provider process and backgrounding it are deliberately
 * separate: a provider yield only preserves physical ownership; this adoption
 * occurs immediately before the running receipt becomes model-visible. */
export async function adoptManagedSessionBackgroundCommand(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    executionGeneration: number;
    attemptId: string;
    processId: string;
    expected: SandboxRetainedProcessIdentity;
    command: string;
    /** Turn shell marker path of an unsupervised command (migration 1560). */
    processGroupMarker?: string | undefined;
  },
) {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockBackgroundCommandWorkspaceLifecycle(tx, [input.workspaceId], "share");
        const fence = await lockTurnAttemptWriteFenceTx(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: input.executionGeneration,
          attemptId: input.attemptId,
        });
        if (!fence.allowed) {
          throw new SessionBackgroundCommandAdoptionFencedError(fence.reason);
        }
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
          fence.session.accountId !== input.accountId ||
          !process ||
          process.state !== "active" ||
          process.ownerActorKind !== "turn" ||
          process.ownerActorId !== input.attemptId ||
          process.ownerTurnId !== input.turnId ||
          process.ownerAttemptId !== input.attemptId ||
          process.ownerExecutionGeneration !== input.executionGeneration ||
          process.sandboxGroupId !== fence.session.sandboxGroupId ||
          !retainedProcessMatchesSettlementIdentity(process, input.expected)
        ) {
          throw new SessionBackgroundCommandAdoptionFencedError("attempt_changed");
        }
        return await insertManagedSessionBackgroundCommandInTransaction(tx, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          commandId: input.processId,
          retainedProcessId: input.processId,
          command: input.command,
          processGroupMarker: input.processGroupMarker,
          turnId: input.turnId,
          attemptId: input.attemptId,
          executionGeneration: input.executionGeneration,
        });
      }),
  );
}

/** Recover the missed receipt when a turn closes after retaining a legacy
 * Modal command. Unknown observation is not exit proof or a reason to block
 * subsequent turns: preserve the original process and adopt its background
 * lifetime. The exact reaper claim replaces the now-closed attempt's fence. */
export async function recoverManagedSessionBackgroundCommand(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    processId: string;
    expected: SandboxRetainedProcessIdentity;
    reconciliationClaimId: string;
  },
) {
  return await withSessionActivityRlsContext(db, input, async (tx) => {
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
    if (
      session.accountId !== input.accountId ||
      !process ||
      process.state !== "active" ||
      process.reconcileClaimId !== input.reconciliationClaimId ||
      !retainedProcessMatchesSettlementIdentity(process, input.expected) ||
      process.providerBackend !== "modal" ||
      process.routeTargetId !== null ||
      process.providerCommand?.kind !== "modal-router-v1" ||
      process.providerCommand.supervision ||
      process.ownerActorKind !== "turn" ||
      !process.ownerAttemptId ||
      !process.ownerTurnId ||
      process.ownerActorId !== process.ownerAttemptId ||
      process.ownerExecutionGeneration === null
    )
      return null;
    const [owner] = await tx
      .select({ state: schema.sessionTurnAttempts.state })
      .from(schema.sessionTurnAttempts)
      .where(
        and(
          eq(schema.sessionTurnAttempts.accountId, input.accountId),
          eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
          eq(schema.sessionTurnAttempts.sessionId, input.sessionId),
          eq(schema.sessionTurnAttempts.id, process.ownerAttemptId),
          eq(schema.sessionTurnAttempts.turnId, process.ownerTurnId),
          eq(schema.sessionTurnAttempts.executionGeneration, process.ownerExecutionGeneration),
        ),
      )
      .limit(1);
    if (owner?.state !== "closed") return null;
    const [existing] = await tx
      .select({ id: schema.sessionBackgroundCommands.id })
      .from(schema.sessionBackgroundCommands)
      .where(eq(schema.sessionBackgroundCommands.retainedProcessId, process.id))
      .limit(1);
    if (existing) return null;
    const command = await insertManagedSessionBackgroundCommandInTransaction(tx, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      commandId: process.id,
      retainedProcessId: process.id,
      turnId: process.ownerTurnId,
      attemptId: process.ownerAttemptId,
      executionGeneration: process.ownerExecutionGeneration,
      command: `Retained command ${process.providerSessionId}; execution outcome unknown after interrupted turn. Inspect the existing execution; it has not been replayed.`,
    });
    const control = await evaluateSessionWriteAdmissionControl(
      tx,
      input.workspaceId,
      input.sessionId,
      {
        lock: "none",
        lockedSession: session,
      },
    );
    const stopping = process.cancellationRequestedAt !== null || control.state !== "active";
    if (stopping)
      await tx
        .update(schema.sessionBackgroundCommands)
        .set({
          state: "stopping",
          cancelRequestedAt: process.cancellationRequestedAt ?? new Date(),
          cancelRequestedBy: "system:retained-command-recovery",
        })
        .where(eq(schema.sessionBackgroundCommands.id, command.id));
    await enqueueSessionWorkflowWakeInTransaction(tx, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      temporalWorkflowId: session.temporalWorkflowId ?? `session-${input.sessionId}`,
      reason: "retained_command_background_recovery",
    });
    return {
      ...command,
      state: stopping ? ("stopping" as const) : command.state,
    };
  });
}
