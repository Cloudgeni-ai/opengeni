import { useEffect, useMemo, useRef, useState } from "react";
import type {
  TimelineReading,
  TimelineReadingPlace,
  TimelineReadingPlaceControl,
} from "../../components/message-timeline/reading-place";

/**
 * Leaving Settings reopens the chat the person came from where they were
 * reading. The chat page offers its place while it is open; the page that
 * opens Settings keeps it, and the chat takes it once when the way back
 * (`restoredSessionId`) reopens it. Held in memory only: after a reload a chat
 * opens at its newest message, as always.
 */
let open: { sessionId: string; read: () => TimelineReading | null } | null = null;
let kept: { sessionId: string; reading: TimelineReading } | null = null;

/** Keep where `sessionId`'s reader is now; with null, forget what was kept. */
export function keepReadingPlace(sessionId: string | null): void {
  const reading = sessionId !== null && open?.sessionId === sessionId ? open.read() : null;
  kept = sessionId !== null && reading ? { sessionId, reading } : null;
}

/** The loaded window and what leads to other parts of the history. */
type HistoryWindow = {
  events: readonly { sequence: number }[];
  hasOlder: boolean;
  hasNewer: boolean;
};

/**
 * The chat page's side: offers its reading place, and reopens at a kept one.
 * `reading` is what was kept for this opening (`latest` too), or null.
 */
export function useSessionReadingPlace(input: {
  sessionId: string;
  restoredSessionId: string | undefined;
  enabled: boolean;
}): { reading: TimelineReading | null; reader: TimelineReadingPlaceControl["reader"] } {
  const { sessionId, enabled } = input;
  const reader = useRef<(() => TimelineReading | null) | null>(null);
  const [taken, setTaken] = useState(() => takeFor(input));
  let current = taken;
  if (taken.sessionId !== sessionId) {
    current = takeFor(input);
    setTaken(current);
  }
  useEffect(() => {
    if (!enabled) return;
    if (kept?.sessionId === sessionId) kept = null;
    const offered = { sessionId, read: () => reader.current?.() ?? null };
    open = offered;
    return () => {
      if (open === offered) open = null;
    };
  }, [enabled, sessionId]);
  return { reading: current.reading, reader };
}

function takeFor(input: {
  sessionId: string;
  restoredSessionId: string | undefined;
  enabled: boolean;
}): { sessionId: string; reading: TimelineReading | null } {
  const { sessionId, restoredSessionId, enabled } = input;
  const mine = enabled && restoredSessionId === sessionId && kept?.sessionId === sessionId;
  return { sessionId, reading: mine ? kept!.reading : null };
}

/**
 * Loads the history around a kept place that is older than the newest
 * messages. Until it is here, the window that did hold the place (the view the
 * chat left behind) stays up, so the reader never sees another part of the
 * chat on the way.
 */
export function useRestoredHistory<T extends HistoryWindow>(input: {
  place: TimelineReadingPlace | null;
  current: T;
  ready: boolean;
  jumpToSequence: (sequence: number) => Promise<boolean>;
}): { window: T; restoring: boolean } {
  const { place, current, ready, jumpToSequence } = input;
  const [settled, setSettled] = useState<TimelineReadingPlace | null>(null);
  const requested = useRef<TimelineReadingPlace | null>(null);
  const held = useRef<{ place: TimelineReadingPlace; window: T } | null>(null);
  const first = current.events[0]?.sequence;
  const holds = place !== null && first !== undefined && first <= place.sequence;
  const restoring = place !== null && settled !== place;
  useEffect(() => {
    if (restoring && holds) held.current = { place, window: current };
    if (!restoring) held.current = null;
  });
  useEffect(() => {
    if (!place || !ready || requested.current === place) return;
    requested.current = place;
    if (holds) {
      setSettled(place);
      return;
    }
    void jumpToSequence(place.sequence)
      .catch(() => false)
      .then(() => setSettled(place));
  }, [place, ready, holds, jumpToSequence]);
  const window =
    restoring && !holds && held.current?.place === place ? held.current.window : current;
  return useMemo(() => ({ window, restoring }), [window, restoring]);
}
