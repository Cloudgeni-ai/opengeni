import {
  type Database,
  getScheduledTask,
  getSessionEvent,
  getSlackInteractionForSession,
  reopenSlackInteractionDeliveryAfter,
} from "@opengeni/db";

/**
 * Reopen the Slack thread delivery of a chat a one-time event automation just
 * woke, from just before the wake's message, so only the woken run's answer
 * posts there. Recurring automations into the chat leave the thread alone.
 */
export async function reopenSlackThreadForOneTimeWake(
  db: Database,
  wake: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    triggerEventId: string;
    taskId: string;
  },
): Promise<"reopened" | "marked" | null> {
  const task = await getScheduledTask(db, wake.workspaceId, wake.taskId);
  if (!task?.events?.once) return null;
  const interaction = await getSlackInteractionForSession(db, {
    accountId: wake.accountId,
    workspaceId: wake.workspaceId,
    sessionId: wake.sessionId,
  });
  if (!interaction) return null;
  const trigger = await getSessionEvent(db, wake.workspaceId, wake.triggerEventId);
  if (!trigger || trigger.sessionId !== wake.sessionId) return null;
  return await reopenSlackInteractionDeliveryAfter(db, {
    id: interaction.id,
    accountId: interaction.accountId,
    workspaceId: interaction.workspaceId,
    afterSequence: trigger.sequence - 1,
  });
}
