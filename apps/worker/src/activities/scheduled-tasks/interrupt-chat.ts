import {
  type Database,
  decideScheduledTaskRunSteerOutcomeInTransaction,
  settleScheduledTaskRunInTransaction,
} from "@opengeni/db";
import type { ScheduledTaskRunSteerOutcome } from "@opengeni/contracts";
import type { EventBus } from "@opengeni/events";
import { handOverCurrentWaitToSteer } from "../agent-turn/waiting-steer";

/**
 * Settles a run as delivered into a chat it continues, and decides in the same
 * transaction whether it interrupts the chat (`steersAnyTurn`). A running turn
 * reads that decision before its next model step.
 */
export async function settleDeliveredRunInTransaction(
  tx: Database,
  input: {
    accountId: string;
    workspaceId: string;
    runId: string;
    sessionId: string;
    triggerEventId: string;
  },
): Promise<ScheduledTaskRunSteerOutcome | null> {
  await settleScheduledTaskRunInTransaction(tx, {
    workspaceId: input.workspaceId,
    runId: input.runId,
    sessionId: input.sessionId,
    triggerEventId: input.triggerEventId,
    status: "dispatched",
  });
  return await decideScheduledTaskRunSteerOutcomeInTransaction(tx, input);
}

/**
 * A turn that already waits for a person or for capacity has no next model
 * step, so a run that interrupts the chat replaces the wait now. Returns the
 * wake that starts the run, or null when nothing was waiting. Repeating it
 * after a lost answer finds nothing left to replace.
 */
export async function interruptWaitingChat(
  db: Database,
  bus: EventBus | null,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    outcome: ScheduledTaskRunSteerOutcome | null | undefined;
  },
): Promise<number | null> {
  if (input.outcome !== "interrupts") return null;
  const { accountId, workspaceId, sessionId } = input;
  return await handOverCurrentWaitToSteer(db, bus, { accountId, workspaceId, sessionId });
}
