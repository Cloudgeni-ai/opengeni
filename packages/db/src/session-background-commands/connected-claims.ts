import { SessionCommandFailure } from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import * as schema from "../schema";
import { type Database, withRlsContext, withSessionActivityRlsContext } from "../database";
import { mapCommand } from "./commands";
import { boundedSessionBackgroundCommandReason } from "./identity";
import type { SessionBackgroundCommandTerminalMutation } from "./settlement";
import type { SessionCommandIdentity } from "./identity";

export type ConnectedMachineBackgroundCommandProof = {
  outcome: "exited" | "lost";
  exitCode: number | null;
  reason: string;
  failure?: SessionCommandFailure;
  backgroundChildrenStopped?: boolean;
  observedAt: Date;
};

/** Existing reconciler policy, shared by initial push collection failures. */
export function connectedCommandReconciliationRetryMs(attempts: number, periodMs = 30_000): number {
  return Math.min(
    5 * 60_000,
    Math.max(periodMs, 30_000) * 2 ** Math.min(4, Math.max(0, attempts - 1)),
  );
}

export type ConnectedMachineBackgroundCommandClaim = {
  commandId: string;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  claimId: string;
  state: "running" | "stopping";
  controlWorkspaceId: string;
  enrollmentId: string;
  connectionInstanceId: string;
  opId: string;
  reconcileAttempts: number;
  proof: ConnectedMachineBackgroundCommandProof | null;
};

export type ConnectedMachineBackgroundCommandClaimRow = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  commandId: string;
  claimId: string;
  commandState: string;
  controlWorkspaceId: string;
  enrollmentId: string;
  connectionInstanceId: string;
  opId: string;
  reconcileAttempts: number | string;
  reconcileProofOutcome: string | null;
  reconcileProofExitCode: number | string | null;
  reconcileProofReason: string | null;
  reconcileProofObservedAt: Date | string | null;
};

/** Claim exact Connected Machine locators globally for provider reconciliation.
 * The SECURITY DEFINER SQL function owns the bounded SKIP LOCKED inventory;
 * claim expiry is coordination recovery only and never implies command loss. */
export async function claimConnectedMachineSessionBackgroundCommands(
  db: Database,
  input: { claimId: string; limit: number; claimTtlMs: number; dueBefore?: Date },
): Promise<ConnectedMachineBackgroundCommandClaim[]> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) {
    throw new Error("Connected command reconciliation limit must be between 1 and 100");
  }
  if (
    !Number.isSafeInteger(input.claimTtlMs) ||
    input.claimTtlMs < 0 ||
    input.claimTtlMs > 3_600_000
  ) {
    throw new Error("Connected command reconciliation claim TTL is invalid");
  }
  const rows = await db.execute<ConnectedMachineBackgroundCommandClaimRow>(sql`
    select account_id as "accountId",
      workspace_id as "workspaceId",
      session_id as "sessionId",
      command_id as "commandId",
      claim_id as "claimId",
      command_state as "commandState",
      control_workspace_id as "controlWorkspaceId",
      enrollment_id as "enrollmentId",
      connection_instance_id as "connectionInstanceId",
      op_id as "opId",
      reconcile_attempts as "reconcileAttempts",
      reconcile_proof_outcome as "reconcileProofOutcome",
      reconcile_proof_exit_code as "reconcileProofExitCode",
      reconcile_proof_reason as "reconcileProofReason",
      reconcile_proof_observed_at as "reconcileProofObservedAt"
    from opengeni_private.claim_connected_machine_background_commands(
      ${input.claimId}::uuid, ${input.limit}::integer, ${input.claimTtlMs}::bigint,
      ${(input.dueBefore ?? new Date()).toISOString()}::timestamptz
    )
  `);
  return rows.map((row: ConnectedMachineBackgroundCommandClaimRow) => {
    if (row.commandState !== "running" && row.commandState !== "stopping") {
      throw new Error(`Connected command claim returned invalid state ${row.commandState}`);
    }
    const proof =
      row.reconcileProofOutcome === null
        ? null
        : row.reconcileProofOutcome === "exited" || row.reconcileProofOutcome === "lost"
          ? {
              outcome: row.reconcileProofOutcome,
              exitCode:
                row.reconcileProofExitCode === null ? null : Number(row.reconcileProofExitCode),
              reason: row.reconcileProofReason!,
              observedAt:
                row.reconcileProofObservedAt instanceof Date
                  ? row.reconcileProofObservedAt
                  : new Date(row.reconcileProofObservedAt!),
            }
          : (() => {
              throw new Error(
                `Connected command claim returned invalid proof ${row.reconcileProofOutcome}`,
              );
            })();
    return {
      commandId: row.commandId,
      accountId: row.accountId,
      workspaceId: row.workspaceId,
      sessionId: row.sessionId,
      claimId: row.claimId,
      state: row.commandState,
      controlWorkspaceId: row.controlWorkspaceId,
      enrollmentId: row.enrollmentId,
      connectionInstanceId: row.connectionInstanceId,
      opId: row.opId,
      reconcileAttempts: Number(row.reconcileAttempts),
      proof,
    };
  });
}

function connectedClaimIdentityWhere(claim: ConnectedMachineBackgroundCommandClaim) {
  return and(
    eq(schema.sessionBackgroundCommands.id, claim.commandId),
    eq(schema.sessionBackgroundCommands.accountId, claim.accountId),
    eq(schema.sessionBackgroundCommands.workspaceId, claim.workspaceId),
    eq(schema.sessionBackgroundCommands.sessionId, claim.sessionId),
    eq(schema.sessionBackgroundCommands.provider, "connected_machine"),
    eq(schema.sessionBackgroundCommands.controlWorkspaceId, claim.controlWorkspaceId),
    eq(schema.sessionBackgroundCommands.enrollmentId, claim.enrollmentId),
    eq(schema.sessionBackgroundCommands.connectionInstanceId, claim.connectionInstanceId),
    eq(schema.sessionBackgroundCommands.opId, claim.opId),
    eq(schema.sessionBackgroundCommands.reconcileClaimId, claim.claimId),
    inArray(schema.sessionBackgroundCommands.state, ["running", "stopping"]),
  );
}

/** Only the first exit notification bypasses polling backoff. Delivery retries
 * cannot erase a failed collector's backoff or steal another active claim. */
export async function claimPushedConnectedCommandCompletion(
  db: Database,
  input: ConnectedCommandOutputIdentity & { claimTtlMs: number },
): Promise<ConnectedMachineBackgroundCommandClaim | null> {
  if (!Number.isSafeInteger(input.claimTtlMs) || input.claimTtlMs <= 0)
    throw new Error("Connected command completion claim TTL is invalid");
  return withRlsContext(db, input, async (tx) => {
    const table = schema.sessionBackgroundCommands;
    const identity = and(
      eq(table.id, input.commandId),
      eq(table.accountId, input.accountId),
      eq(table.workspaceId, input.workspaceId),
      eq(table.sessionId, input.sessionId),
      eq(table.provider, "connected_machine"),
      eq(table.controlWorkspaceId, input.controlWorkspaceId),
      eq(table.enrollmentId, input.enrollmentId),
      eq(table.connectionInstanceId, input.connectionInstanceId),
      eq(table.opId, input.opId),
      inArray(table.state, ["running", "stopping"]),
    );
    const [row] = await tx.select().from(table).where(identity).for("update").limit(1);
    if (!row) return null;
    const now = new Date();
    const firstNotification = row.completionNotifiedAt === null;
    if (firstNotification)
      await tx
        .update(table)
        .set({ reconcileAfter: now, completionNotifiedAt: now })
        .where(identity);
    if (
      (!firstNotification && row.reconcileAfter.getTime() > now.getTime()) ||
      row.reconcileProofOutcome !== null ||
      (row.reconcileClaimId !== null &&
        row.reconcileClaimedAt !== null &&
        row.reconcileClaimedAt.getTime() > now.getTime() - input.claimTtlMs)
    )
      return null;
    const claimId = crypto.randomUUID();
    await tx
      .update(table)
      .set({
        reconcileClaimId: claimId,
        reconcileClaimedAt: now,
        reconcileAfter: new Date(now.getTime() + input.claimTtlMs),
        reconcileAttempts: row.reconcileAttempts + 1,
        lastReconcileOutcome: "claimed",
        updatedAt: now,
      })
      .where(identity);
    return {
      ...input,
      claimId,
      state: row.state as "running" | "stopping",
      reconcileAttempts: row.reconcileAttempts + 1,
      proof: null,
    };
  });
}

/** Checkpoint one exact terminal provider observation before lifecycle settlement.
 * A retry may reuse an identical proof; a divergent proof is a hard identity fault. */
export async function recordConnectedMachineBackgroundCommandProof(
  db: Database,
  input: {
    claim: ConnectedMachineBackgroundCommandClaim;
    proof: ConnectedMachineBackgroundCommandProof;
  },
): Promise<void> {
  const failure = input.proof.failure ? SessionCommandFailure.parse(input.proof.failure) : null;
  const reason = boundedSessionBackgroundCommandReason(
    input.proof.reason,
    "Connected command proof reason",
  );
  if (failure && reason !== `op_failure_${failure.code}`)
    throw new Error("Connected command failure code conflicts with proof reason");
  if (input.proof.outcome === "exited" && input.proof.exitCode === null) {
    throw new Error("Connected command exit proof requires an exit code");
  }
  if (input.proof.outcome === "lost" && input.proof.exitCode !== null) {
    throw new Error("Connected command loss proof cannot carry an exit code");
  }
  await withRlsContext(
    db,
    { accountId: input.claim.accountId, workspaceId: input.claim.workspaceId },
    async (scopedDb) => {
      const [current] = await scopedDb
        .select()
        .from(schema.sessionBackgroundCommands)
        .where(connectedClaimIdentityWhere(input.claim))
        .for("update")
        .limit(1);
      if (!current) throw new Error("Connected command proof was fenced by newer lifecycle state");
      if (current.reconcileProofOutcome !== null) {
        const observedAt = current.reconcileProofObservedAt?.getTime() ?? null;
        if (
          current.reconcileProofOutcome !== input.proof.outcome ||
          current.reconcileProofExitCode !== input.proof.exitCode ||
          current.reconcileProofReason !== reason ||
          !isDeepStrictEqual(current.runnerFailure, failure) ||
          observedAt !== input.proof.observedAt.getTime()
        ) {
          throw new Error("Connected command reconciliation proof conflicts with durable proof");
        }
        return;
      }
      const rows = await scopedDb
        .update(schema.sessionBackgroundCommands)
        .set({
          reconcileProofOutcome: input.proof.outcome,
          reconcileProofExitCode: input.proof.exitCode,
          reconcileProofReason: reason,
          runnerFailure: failure,
          backgroundChildrenStopped: sql`${schema.sessionBackgroundCommands.backgroundChildrenStopped} OR ${input.proof.backgroundChildrenStopped === true}`,
          reconcileProofObservedAt: input.proof.observedAt,
          lastReconcileOutcome: `proof_${input.proof.outcome}`,
          updatedAt: new Date(),
        })
        .where(connectedClaimIdentityWhere(input.claim))
        .returning({ id: schema.sessionBackgroundCommands.id });
      if (rows.length !== 1) {
        throw new Error("Connected command proof lost its exact claim during checkpoint");
      }
    },
  );
}

/** Whether delivering the stop of the command this exact claim holds may wake
 * its sandbox: only while the stop is younger than `freshForMs`, aged by the
 * database's clock. A holder on the sandbox does not count: a held compute
 * sandbox may still nap. False when the command is not stopping or the claim
 * no longer holds it. Read-only. */
export async function connectedCommandStopMayWake(
  db: Database,
  claim: ConnectedMachineBackgroundCommandClaim,
  freshForMs: number,
): Promise<boolean> {
  if (!Number.isSafeInteger(freshForMs) || freshForMs < 0) {
    throw new Error("Connected command stop wake window is invalid");
  }
  const command = schema.sessionBackgroundCommands;
  return await withRlsContext(
    db,
    { accountId: claim.accountId, workspaceId: claim.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select({
          mayWake: sql<boolean>`clock_timestamp() - session_background_commands.cancel_requested_at
            < ${freshForMs} * interval '1 millisecond'`,
        })
        .from(command)
        .where(and(connectedClaimIdentityWhere(claim), eq(command.state, "stopping")))
        .limit(1);
      return row?.mayWake === true;
    },
  );
}

/** Make the stops still pending on one exact sandbox agent connection due
 * now, as its compute sandbox wakes: the next reconciliation pass delivers
 * them while it runs, rather than after a backoff that may outlast the run.
 * Rows under a live claim, or locked by a claim or deferral right now, are
 * left to it, so the caller never waits on them. Runs in the caller's
 * workspace RLS scope. Returns how many were made due. */
export async function makeConnectedStopsOfConnectionDue(
  scopedDb: Database,
  input: { workspaceId: string; enrollmentId: string; connectionInstanceId: string },
): Promise<number> {
  const rows = await scopedDb.execute<{ id: string }>(sql`
    update session_background_commands
    set reconcile_after = now()
    where id in (
      select id from session_background_commands
      where control_workspace_id = ${input.workspaceId}
        and enrollment_id = ${input.enrollmentId}
        and connection_instance_id = ${input.connectionInstanceId}
        and provider = 'connected_machine'
        and state = 'stopping'
        and reconcile_claim_id is null
        and reconcile_after > now()
      for update skip locked
    )
    returning id
  `);
  return (rows as Array<{ id: string }>).length;
}

export async function deferConnectedMachineBackgroundCommandReconciliation(
  db: Database,
  input: {
    claim: ConnectedMachineBackgroundCommandClaim;
    outcome: string;
    retryAfterMs: number;
    /** Its runner reports its own operation inventory and did not answer a
     * recovery request: forget the completion notice that made it due, so the
     * running command (outcome provider_unanswered, on any enrollment kind) is
     * claimed again only once the runner reports it again (or it is stopped,
     * proven or retired). */
    leaveToRunner?: boolean;
  },
): Promise<boolean> {
  if (!Number.isSafeInteger(input.retryAfterMs) || input.retryAfterMs < 0) {
    throw new Error("Connected command reconciliation retry delay is invalid");
  }
  const outcome = input.outcome.trim().slice(0, 64);
  if (!outcome) throw new Error("Connected command reconciliation outcome must not be empty");
  return await withRlsContext(
    db,
    { accountId: input.claim.accountId, workspaceId: input.claim.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .update(schema.sessionBackgroundCommands)
        .set({
          reconcileAfter: sql`case when ${outcome} = 'provider_running'
            and ${schema.sessionBackgroundCommands.completionNotifiedAt} > ${schema.sessionBackgroundCommands.reconcileClaimedAt}
            then now() else ${new Date(Date.now() + input.retryAfterMs).toISOString()}::timestamptz end`,
          reconcileClaimId: null,
          reconcileClaimedAt: null,
          lastReconcileOutcome: outcome,
          ...(input.leaveToRunner ? { completionNotifiedAt: null } : {}),
          updatedAt: new Date(),
        })
        .where(connectedClaimIdentityWhere(input.claim))
        .returning({ id: schema.sessionBackgroundCommands.id });
      return rows.length === 1;
    },
  );
}

/** Settle only from the proof already checkpointed under this exact claim. */
export async function settleClaimedConnectedMachineBackgroundCommandWithMutation(
  db: Database,
  input: { claim: ConnectedMachineBackgroundCommandClaim },
  mutateTerminal: SessionBackgroundCommandTerminalMutation,
): Promise<boolean> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.claim.accountId, workspaceId: input.claim.workspaceId },
    async (tx) => {
      await mutateTerminal.prepare(tx);
      const rows = await tx.execute<{ id: string }>(sql`
          update ${schema.sessionBackgroundCommands} command set
            state = command.reconcile_proof_outcome,
            exit_code = case
              when command.reconcile_proof_outcome = 'exited'
                then command.reconcile_proof_exit_code
              else null
            end,
            settlement_reason = command.reconcile_proof_reason,
            settled_at = command.reconcile_proof_observed_at,
            reconcile_claim_id = null,
            reconcile_claimed_at = null,
            last_reconcile_outcome = 'settled_' || command.reconcile_proof_outcome,
            updated_at = clock_timestamp()
          where command.id = ${input.claim.commandId}
            and command.account_id = ${input.claim.accountId}
            and command.workspace_id = ${input.claim.workspaceId}
            and command.session_id = ${input.claim.sessionId}
            and command.provider = 'connected_machine'
            and command.control_workspace_id = ${input.claim.controlWorkspaceId}
            and command.enrollment_id = ${input.claim.enrollmentId}
            and command.connection_instance_id = ${input.claim.connectionInstanceId}
            and command.op_id = ${input.claim.opId}
            and command.reconcile_claim_id = ${input.claim.claimId}
            and command.state in ('running', 'stopping')
            and command.reconcile_proof_outcome in ('exited', 'lost')
            and command.reconcile_proof_observed_at is not null
          returning command.id
        `);
      if (rows.length !== 1) return false;
      const [row] = await tx
        .select()
        .from(schema.sessionBackgroundCommands)
        .where(eq(schema.sessionBackgroundCommands.id, input.claim.commandId))
        .limit(1);
      if (!row) throw new Error("Settled Connected Machine command disappeared");
      await mutateTerminal.commit(tx, mapCommand(row));
      return true;
    },
  );
}

export type ConnectedCommandOutputIdentity = SessionCommandIdentity & {
  controlWorkspaceId: string;
  enrollmentId: string;
  connectionInstanceId: string;
  opId: string;
};
