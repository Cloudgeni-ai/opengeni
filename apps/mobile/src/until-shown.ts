import { useCallback, useEffect, useState } from "react";

/** Longer than an iPhone takes to slide a sheet up and report it. */
const SHOWN_WITHIN_MS = 1_000;

/**
 * Keep presenting a `Modal` until the phone has really shown it. iOS refuses one
 * while another sheet is still open or closing, and React Native neither says so
 * nor tries again, so the modal would stay unseen. Give the modal this `key` and
 * `onShow`: a modal not shown in time is mounted again, one shown never is.
 */
export function useUntilShown(open: boolean): { key: number; onShow: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!open) {
      setShown(false);
      return;
    }
    if (shown) return;
    const timer = setTimeout(() => setAttempt((last) => last + 1), SHOWN_WITHIN_MS);
    return () => clearTimeout(timer);
  }, [attempt, open, shown]);
  return { key: attempt, onShow: useCallback(() => setShown(true), []) };
}
