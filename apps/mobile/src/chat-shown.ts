import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

type Measured = { sessionId: string; sequence: number };

/**
 * How far a chat screen has shown its history: the newest event of a layout
 * the timeline measured with its newest messages in view (`onNewestInView`),
 * counted only while the person can see it, with the screen focused and the
 * app in front. A reply laid out while the phone is in the background or the
 * screen is covered counts once the person is back, if it is still in view.
 */
export function useChatShown(
  sessionId: string,
  focused: boolean,
): {
  shownThrough: number;
  onNewestInView: (inView: boolean, sequence: number | null) => void;
} {
  const [active, setActive] = useState(AppState.currentState === "active");
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) =>
      setActive(next === "active"),
    );
    setActive(AppState.currentState === "active");
    return () => subscription.remove();
  }, []);
  const [shown, setShown] = useState<Measured>({ sessionId, sequence: 0 });
  // The timeline's latest report, kept while nobody can see the screen.
  const latest = useRef<Measured | null>(null);
  const record = useCallback((measured: Measured) => {
    setShown((current) =>
      current.sessionId !== measured.sessionId || measured.sequence > current.sequence
        ? measured
        : current,
    );
  }, []);
  const onNewestInView = useCallback(
    (inView: boolean, sequence: number | null) => {
      latest.current = inView && sequence !== null && sequence > 0 ? { sessionId, sequence } : null;
      // The app's state is read now: a layout right after the phone locks
      // comes before the re-render that would say so.
      if (latest.current && focused && AppState.currentState === "active") record(latest.current);
    },
    [focused, record, sessionId],
  );
  useEffect(() => {
    if (focused && active && latest.current?.sessionId === sessionId) record(latest.current);
  }, [active, focused, record, sessionId]);
  return { shownThrough: shown.sessionId === sessionId ? shown.sequence : 0, onNewestInView };
}
