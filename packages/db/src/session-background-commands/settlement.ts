import { type SessionBackgroundCommand, SessionCommandFailure } from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  type SessionActivityDatabase,
  withSessionActivityRlsContext,
} from "../database";
import { mapCommand } from "./commands";
import { boundedSessionBackgroundCommandReason } from "./identity";

export type SessionBackgroundCommandTerminalMutation = {
  prepare: (tx: SessionActivityDatabase) => Promise<void>;
  commit: (tx: SessionActivityDatabase, command: SessionBackgroundCommand) => Promise<void>;
};

export async function settleSessionBackgroundCommandForRetainedProcessInTransaction(
  tx: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    retainedProcessId: string;
    outcome: "exited" | "lost";
    exitCode: number | null;
    reason: string;
  },
  mutateTerminal: SessionBackgroundCommandTerminalMutation,
): Promise<SessionBackgroundCommand | null> {
  const reason = boundedSessionBackgroundCommandReason(
    input.reason,
    "Managed command settlement reason",
  );
  await mutateTerminal.prepare(tx);
  const [updatedRow] = await tx
    .update(schema.sessionBackgroundCommands)
    .set({
      state: input.outcome,
      exitCode: input.outcome === "exited" ? input.exitCode : null,
      settlementReason: reason,
      settledAt: new Date(),
      reconcileClaimId: null,
      reconcileClaimedAt: null,
      lastReconcileOutcome: `settled_${input.outcome}`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
        eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
        eq(schema.sessionBackgroundCommands.retainedProcessId, input.retainedProcessId),
        inArray(schema.sessionBackgroundCommands.state, ["running", "stopping"]),
      ),
    )
    .returning();
  let row = updatedRow;
  if (!row) {
    const [current] = await tx
      .select()
      .from(schema.sessionBackgroundCommands)
      .where(
        and(
          eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
          eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
          eq(schema.sessionBackgroundCommands.retainedProcessId, input.retainedProcessId),
        ),
      )
      .for("update")
      .limit(1);
    if (!current) return null;
    if (
      current.state !== input.outcome ||
      current.exitCode !== (input.outcome === "exited" ? input.exitCode : null)
    ) {
      throw new Error("Managed background command terminal state conflicts with process proof");
    }
    const [existingEvent] = await tx
      .select({ id: schema.sessionEvents.id })
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, input.workspaceId),
          eq(schema.sessionEvents.sessionId, input.sessionId),
          eq(schema.sessionEvents.type, "session.command.finished"),
          sql`${schema.sessionEvents.payload} ->> 'commandId' = ${current.id}`,
        ),
      )
      .limit(1);
    if (existingEvent) return mapCommand(current);
    row = current;
  }
  const command = mapCommand(row);
  await mutateTerminal.commit(tx, command);
  return command;
}

export async function settleConnectedMachineSessionBackgroundCommandWithMutation(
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
    outcome: "exited" | "lost";
    exitCode: number | null;
    reason: string;
    failure?: SessionCommandFailure | undefined;
    backgroundChildrenStopped?: boolean | undefined;
  },
  mutateTerminal: SessionBackgroundCommandTerminalMutation,
): Promise<SessionBackgroundCommand | null> {
  const failure = input.failure ? SessionCommandFailure.parse(input.failure) : null;
  const reason = boundedSessionBackgroundCommandReason(
    input.reason,
    "Connected command settlement reason",
  );
  if (failure && reason !== `op_failure_${failure.code}`)
    throw new Error("Connected command failure code conflicts with settlement reason");
  if (input.outcome === "exited" && input.exitCode === null) {
    throw new Error("Connected command exit settlement requires an exit code");
  }
  if (input.outcome === "lost" && input.exitCode !== null) {
    throw new Error("Connected command loss settlement cannot carry an exit code");
  }
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      await mutateTerminal.prepare(tx);
      const settledAt = new Date();
      const [row] = await tx
        .update(schema.sessionBackgroundCommands)
        .set({
          state: input.outcome,
          exitCode: input.outcome === "exited" ? input.exitCode : null,
          settlementReason: reason,
          runnerFailure: failure,
          backgroundChildrenStopped: sql`${schema.sessionBackgroundCommands.backgroundChildrenStopped} OR ${input.backgroundChildrenStopped === true}`,
          settledAt,
          reconcileClaimId: null,
          reconcileClaimedAt: null,
          reconcileProofOutcome: input.outcome,
          reconcileProofExitCode: input.outcome === "exited" ? input.exitCode : null,
          reconcileProofReason: reason,
          reconcileProofObservedAt: settledAt,
          lastReconcileOutcome: `settled_${input.outcome}`,
          reconcileAfter: settledAt,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
            eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
            eq(schema.sessionBackgroundCommands.id, input.commandId),
            eq(schema.sessionBackgroundCommands.provider, "connected_machine"),
            eq(schema.sessionBackgroundCommands.controlWorkspaceId, input.controlWorkspaceId),
            eq(schema.sessionBackgroundCommands.enrollmentId, input.enrollmentId),
            eq(schema.sessionBackgroundCommands.connectionInstanceId, input.connectionInstanceId),
            eq(schema.sessionBackgroundCommands.opId, input.opId),
            // A fast owner settlement cannot erase or replace metadata already
            // checkpointed by the reconciler under the exact command identity.
            sql`(${schema.sessionBackgroundCommands.runnerFailure} is null or
              ${schema.sessionBackgroundCommands.runnerFailure} = ${failure ? JSON.stringify(failure) : null}::jsonb)`,
            inArray(schema.sessionBackgroundCommands.state, ["running", "stopping"]),
          ),
        )
        .returning();
      if (!row) return null;
      const command = mapCommand(row);
      await mutateTerminal.commit(tx, command);
      return command;
    },
  );
}
