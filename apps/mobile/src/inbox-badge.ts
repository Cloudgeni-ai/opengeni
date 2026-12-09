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
 * Orders the app's own dismissals with the deliveries it shows. While the app
 * is open, every push passes the notification handler before the phone shows
 * it, and a dismissal can only name an identifier, which a schedule's alerts
 * share. So an identifier the handler saw since a read began is left to the
 * next read, and a delivery arriving while its identifier is being dismissed
 * is shown only once that dismissal is done: a newer alert never goes with an
 * older one.
 */
export function deliveryGate(now: () => number = Date.now, maxWaitMs = 1_000) {
  const seenAt = new Map<string, number>();
  const dismissing = new Map<string, Promise<void>>();
  const seenSince = (identifier: string, since: number) =>
    (seenAt.get(identifier) ?? Number.NEGATIVE_INFINITY) >= since;
  return {
    /** Called by the notification handler before it lets a delivery show. */
    async received(identifier: string): Promise<void> {
      seenAt.delete(identifier);
      seenAt.set(identifier, now());
      if (seenAt.size > 200) seenAt.delete(seenAt.keys().next().value!);
      const pending = dismissing.get(identifier);
      if (!pending) return;
      // Bounded: the handler must answer within a few seconds.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, maxWaitMs);
        }),
      ]);
      clearTimeout(timer);
    },
    /**
     * Dismisses `identifier` unless a delivery under it was seen since `since`
     * or `stillClosed` (checked right before) says otherwise. True when it was.
     */
    async dismiss(
      identifier: string,
      since: number,
      stillClosed: () => Promise<boolean>,
      dismiss: (identifier: string) => Promise<void>,
    ): Promise<boolean> {
      if (seenSince(identifier, since)) return false;
      let done!: () => void;
      const gate = new Promise<void>((resolve) => {
        done = resolve;
      });
      dismissing.set(identifier, gate);
      try {
        if (!(await stillClosed()) || seenSince(identifier, since)) return false;
        await dismiss(identifier);
        return true;
      } finally {
        if (dismissing.get(identifier) === gate) dismissing.delete(identifier);
        done();
      }
    },
  };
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
