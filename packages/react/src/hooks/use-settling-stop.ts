import { useCallback, useEffect, useState } from "react";

/** The longest an accepted Stop waits to see the chat stop working before it is offered again. */
export const STOP_SETTLE_TIMEOUT_MS = 15_000;

/**
 * Stop that stays "stopping" from the moment it is accepted until the chat is
 * seen to stop working, so the Stop button does not come back looking as if
 * nothing happened while the news is on its way. A refused Stop (resolving
 * false) is offered again at once; a further Stop while settling does nothing.
 * `settle` gives any other stopping action (such as confirming a Stop that
 * would also end sub-chats) the same behaviour.
 */
export function useSettlingStop(
  stop: ((reason?: string) => Promise<boolean | void>) | undefined,
  stopping: boolean,
  working: boolean,
): {
  stop: ((reason?: string) => Promise<boolean>) | undefined;
  stopping: boolean;
  settle: (run: () => Promise<boolean | void>) => Promise<boolean>;
} {
  const [settling, setSettling] = useState(false);
  const settle = useCallback(
    async (run: () => Promise<boolean | void>): Promise<boolean> => {
      if (settling) return false;
      const accepted = (await run()) !== false;
      if (accepted) setSettling(true);
      return accepted;
    },
    [settling],
  );
  const settlingStop = useCallback(
    async (reason?: string): Promise<boolean> => {
      if (!stop) return false;
      return await settle(() => stop(reason));
    },
    [settle, stop],
  );
  useEffect(() => {
    if (!settling) return;
    if (!working) {
      setSettling(false);
      return;
    }
    const timer = setTimeout(() => setSettling(false), STOP_SETTLE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [settling, working]);
  return { stop: stop ? settlingStop : undefined, stopping: stopping || settling, settle };
}
