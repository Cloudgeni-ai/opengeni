import type { SessionBackgroundCommand } from "@opengeni/contracts";
import { eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { mapCommand } from "./commands";
import { commandPreview } from "./connected-output";

/** @internal Caller must already hold the canonical session/control fence. */
export async function insertManagedSessionBackgroundCommandInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    commandId: string;
    retainedProcessId: string;
    command: string;
    turnId?: string;
    attemptId?: string;
    executionGeneration?: number;
    /** Turn shell marker path of an unsupervised command; see migration 1560. */
    processGroupMarker?: string | undefined;
  },
): Promise<SessionBackgroundCommand> {
  // A malformed marker never fails adoption: the command is kept without one
  // (observable, not signalable by the reconciler). The worker validates the
  // exact turn shell form again before using it.
  const candidateMarker = input.processGroupMarker ?? null;
  const processGroupMarker =
    candidateMarker !== null &&
    candidateMarker.length <= 1024 &&
    candidateMarker.startsWith("/") &&
    !/[\0\n\r']/u.test(candidateMarker)
      ? candidateMarker
      : null;
  const [process] = await db
    .select({
      accountId: schema.sandboxRetainedProcesses.accountId,
      workspaceId: schema.sandboxRetainedProcesses.workspaceId,
      sessionId: schema.sandboxRetainedProcesses.sessionId,
      state: schema.sandboxRetainedProcesses.state,
      ownerActorKind: schema.sandboxRetainedProcesses.ownerActorKind,
      ownerActorId: schema.sandboxRetainedProcesses.ownerActorId,
      ownerTurnId: schema.sandboxRetainedProcesses.ownerTurnId,
      ownerAttemptId: schema.sandboxRetainedProcesses.ownerAttemptId,
      ownerExecutionGeneration: schema.sandboxRetainedProcesses.ownerExecutionGeneration,
    })
    .from(schema.sandboxRetainedProcesses)
    .where(eq(schema.sandboxRetainedProcesses.id, input.retainedProcessId))
    .for("update")
    .limit(1);
  if (
    !process ||
    process.accountId !== input.accountId ||
    process.workspaceId !== input.workspaceId ||
    process.sessionId !== input.sessionId ||
    process.state !== "active"
  ) {
    throw new Error("Managed background command requires its exact active retained process");
  }
  const [row] = await db
    .insert(schema.sessionBackgroundCommands)
    .values({
      id: input.commandId,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      provider: "managed",
      state: "running",
      retainedProcessId: input.retainedProcessId,
      commandPreview: commandPreview(input.command),
      commandText: input.command,
      processGroupMarker,
      launchTurnId: input.turnId ?? null,
      launchAttemptId: input.attemptId ?? null,
      launchExecutionGeneration: input.executionGeneration ?? null,
    })
    .onConflictDoUpdate({
      target: schema.sessionBackgroundCommands.retainedProcessId,
      targetWhere: sql`${schema.sessionBackgroundCommands.retainedProcessId} is not null`,
      set: { updatedAt: new Date() },
    })
    .returning();
  if (!row) throw new Error("Managed background command adoption returned no row");
  const legacyReplayMatches =
    row.launchTurnId === null &&
    row.launchAttemptId === null &&
    row.launchExecutionGeneration === null &&
    process.ownerActorKind === "turn" &&
    process.ownerActorId === input.attemptId &&
    process.ownerTurnId === input.turnId &&
    process.ownerAttemptId === input.attemptId &&
    process.ownerExecutionGeneration === input.executionGeneration;
  if (
    row.accountId !== input.accountId ||
    row.workspaceId !== input.workspaceId ||
    row.sessionId !== input.sessionId ||
    (!legacyReplayMatches &&
      (row.launchTurnId !== (input.turnId ?? null) ||
        row.launchAttemptId !== (input.attemptId ?? null) ||
        row.launchExecutionGeneration !== (input.executionGeneration ?? null))) ||
    row.provider !== "managed" ||
    row.retainedProcessId !== input.retainedProcessId
  ) {
    throw new Error("Managed background command adoption conflicted with another identity");
  }
  return mapCommand(row);
}

/** Stop requester recorded for an operation abandoned on an unreachable machine. */
export const UNREACHABLE_MACHINE_STOP_REQUESTER = "system:connected-machine-unreachable";

/** @internal Caller must already hold the canonical exact-attempt fence, or for
 * an abandoned operation, proof that the exact attempt launched it. */
export async function insertConnectedMachineSessionBackgroundCommandInTransaction(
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
    turnId?: string;
    attemptId?: string;
    executionGeneration?: number;
    /** The turn already reported this operation as failed because its machine
     * stopped answering. The row starts with a stop request, so the reconciler
     * stops it when the machine returns; its settlement adds no model input. */
    abandoned?: boolean;
    /** An internal operation the platform owns (see
     * {@link visibleBackgroundCommand}): never visible, never model input. */
    purpose?: "workspace_transfer";
  },
): Promise<SessionBackgroundCommand> {
  const now = new Date();
  const [row] = await db
    .insert(schema.sessionBackgroundCommands)
    .values({
      id: input.commandId,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      provider: "connected_machine",
      state: input.abandoned ? "stopping" : "running",
      ...(input.abandoned
        ? {
            cancelRequestedAt: now,
            cancelRequestedBy: UNREACHABLE_MACHINE_STOP_REQUESTER,
            reconcileAfter: now,
          }
        : {}),
      controlWorkspaceId: input.controlWorkspaceId,
      enrollmentId: input.enrollmentId,
      connectionInstanceId: input.connectionInstanceId,
      opId: input.opId,
      commandPreview: commandPreview(input.command),
      commandText: input.command,
      purpose: input.purpose ?? null,
      launchTurnId: input.turnId ?? null,
      launchAttemptId: input.attemptId ?? null,
      launchExecutionGeneration: input.executionGeneration ?? null,
    })
    .onConflictDoUpdate({
      target: [
        schema.sessionBackgroundCommands.controlWorkspaceId,
        schema.sessionBackgroundCommands.enrollmentId,
        schema.sessionBackgroundCommands.connectionInstanceId,
        schema.sessionBackgroundCommands.opId,
      ],
      targetWhere: sql`${schema.sessionBackgroundCommands.provider} = 'connected_machine'`,
      set: { updatedAt: new Date() },
    })
    .returning();
  if (!row) throw new Error("Connected Machine background command adoption returned no row");
  if (
    row.accountId !== input.accountId ||
    row.workspaceId !== input.workspaceId ||
    row.sessionId !== input.sessionId ||
    row.launchTurnId !== (input.turnId ?? null) ||
    row.launchAttemptId !== (input.attemptId ?? null) ||
    row.launchExecutionGeneration !== (input.executionGeneration ?? null) ||
    row.provider !== "connected_machine" ||
    row.controlWorkspaceId !== input.controlWorkspaceId ||
    row.enrollmentId !== input.enrollmentId ||
    row.connectionInstanceId !== input.connectionInstanceId ||
    row.opId !== input.opId ||
    row.purpose !== (input.purpose ?? null)
  ) {
    throw new Error(
      "Connected Machine background command adoption conflicted with another identity",
    );
  }
  return mapCommand(row);
}
