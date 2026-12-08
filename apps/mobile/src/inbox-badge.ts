import type { InboxEntry } from "@opengeni/sdk";

/** What a delivered notification says about where it came from. */
export type DeliveredNotification = {
  identifier: string;
  data: { sessionId?: string; subjectId?: string; rule?: string } | undefined;
};

/**
 * The delivered notifications of the active account whose item is no longer
 * open: answered, decided or withdrawn here or anywhere else. Another signed-in
 * account's notifications stay; its inbox isn't the one that was read.
 */
export function closedNotifications(
  delivered: readonly DeliveredNotification[],
  items: readonly InboxEntry[],
  activeSubjectId: string | null,
): string[] {
  const closed: string[] = [];
  for (const { identifier, data } of delivered) {
    if (!data?.sessionId) continue;
    if (data.subjectId && activeSubjectId && data.subjectId !== activeSubjectId) continue;
    const kinds =
      data.rule === "needs_input"
        ? ["question", "approval", "goal_paused"]
        : data.rule === "agent"
          ? ["notification"]
          : null;
    if (!kinds) continue;
    const stillOpen = items.some(
      (item) => item.sessionId === data.sessionId && kinds.includes(item.kind),
    );
    if (!stillOpen) closed.push(identifier);
  }
  return closed;
}
