import type { InboxEntry } from "@opengeni/sdk";

/**
 * One tap on one delivered notification. A schedule's alerts share their
 * identifier on Android (its thread is the notification's tag, so each run's
 * alert replaces the last in the tray), so the delivery time tells a later
 * run's alert from a replay of an earlier tap.
 */
export function notificationTapKey(tap: {
  identifier: string;
  date: number;
  action: string;
}): string {
  return `${tap.identifier}:${tap.date}:${tap.action}`;
}

/** What a delivered notification says about where it came from. */
export type DeliveredNotification = {
  identifier: string;
  /** When the phone got it, in ms since the epoch (see `deliveredAtMs`). */
  date: number;
  data: { sessionId?: string; subjectId?: string; rule?: string; thread?: string } | undefined;
};

/**
 * A delivered notification's time in milliseconds. expo-notifications before
 * 58.1.11 reports it in seconds on iOS and in milliseconds on Android, so a
 * value too small for milliseconds (before 1973) is seconds.
 */
export function deliveredAtMs(date: number): number {
  return date < 1e11 ? date * 1000 : date;
}

/**
 * The delivered notifications of the active account whose item is no longer
 * open: answered, decided or withdrawn here or anywhere else. Another signed-in
 * account's notifications stay; its inbox isn't the one that was read. A
 * schedule's alert stays while its thread has an open note: a repeat that
 * replaced its note sends no push of its own. Only a notification the phone
 * got before the inbox read was sent can be judged by it: a later one may be
 * for a note the read doesn't list yet, so it waits for the next read.
 */
export function closedNotifications(
  delivered: readonly DeliveredNotification[],
  items: readonly InboxEntry[],
  activeSubjectId: string | null,
  readStartedAt: number,
): string[] {
  const closed: string[] = [];
  for (const { identifier, date, data } of delivered) {
    if (!(date < readStartedAt)) continue;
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
      (item) =>
        kinds.includes(item.kind) &&
        (item.sessionId === data.sessionId ||
          (data.thread !== undefined && item.thread?.key === data.thread) ||
          // A push sent before it carried its thread: its note is listed.
          (item.thread?.earlier.some((earlier) => earlier.sessionId === data.sessionId) ?? false)),
    );
    if (!stillOpen) closed.push(identifier);
  }
  return closed;
}
