import { useCallback, useEffect, useState } from "react";

/** Well over the half second an iPhone takes to slide a sheet up and report it. */
const SHOWN_WITHIN_MS = 2_000;

/**
 * Keep presenting a `Modal` until the phone has really shown it. iOS refuses one
 * while another sheet is still open or closing, and React Native neither says so
 * nor tries again, so the modal would stay unseen. Give the modal this `key` and
 * `onShow`: a modal not shown in time is mounted again, one shown never is.
 */
export function useUntilShown(open: boolean): { key: number; onShow: () => void } {
  // One value, so a report and a timer handled in the same update can't both count.
  const [{ attempt, shown }, setState] = useState({ attempt: 0, shown: false });
  useEffect(() => {
    if (!open) {
      setState((last) => (last.shown ? { ...last, shown: false } : last));
      return;
    }
    if (shown) return;
    const timer = setTimeout(
      () =>
        setState((last) =>
          last.attempt === attempt && !last.shown ? { attempt: attempt + 1, shown: false } : last,
        ),
      SHOWN_WITHIN_MS,
    );
    return () => clearTimeout(timer);
  }, [attempt, open, shown]);
  const onShow = useCallback(
    () => setState((last) => (last.attempt === attempt ? { attempt, shown: true } : last)),
    [attempt],
  );
  return { key: attempt, onShow };
}
