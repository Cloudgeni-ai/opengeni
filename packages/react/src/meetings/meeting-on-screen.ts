/**
 * The meeting page on screen, as the app's ⌘K menu reaches it: which meeting
 * it shows and, when it takes questions, how to ask one ("Ask about this
 * meeting"). Kept per app request target (see `useUiEventTarget`), so two
 * embedded apps on one page never act on each other's meeting. A chat beside
 * the meeting page doesn't hide it from the app's ⌘K menu.
 */
import { useEffect, useSyncExternalStore } from "react";

import { createPaneScopedStore } from "../app/lib/pane-scoped-store";

export type MeetingOnScreen = {
  recordingId: string;
  /**
   * Asks a question about the meeting, as its Ask field does; with no question,
   * shows the Ask field with the cursor in it. Absent when the page takes no
   * questions (the host offers none, or the meeting is being recorded here).
   */
  ask: ((question: string | null) => void) | null;
};

const meetings = createPaneScopedStore<MeetingOnScreen>({ fallback: true });

/** The meeting page says it is on screen while mounted, and what it offers. */
export function useAnnounceMeetingOnScreen(
  target: EventTarget,
  recordingId: string,
  ask: MeetingOnScreen["ask"],
): void {
  const askable = ask !== null;
  useEffect(() => {
    const page: MeetingOnScreen = { recordingId, ask };
    meetings.publish(target, page);
    return () => meetings.withdraw(target, page);
    // `ask` is read through a ref by the page; only whether it exists matters here.
  }, [target, recordingId, askable]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** The meeting page on screen in this app, if any. */
export function useMeetingOnScreen(target: EventTarget): MeetingOnScreen | null {
  return useSyncExternalStore(
    (listener) => meetings.subscribe(target, listener),
    () => meetings.read(target),
    () => null,
  );
}
