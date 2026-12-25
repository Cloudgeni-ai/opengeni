import { useCallback, useRef, useState } from "react";

import { useOpenGeniText } from "../messages/runtime";

/** Shortest time the busy state stays up, so an instant failure still shows the click worked. */
const MIN_BUSY_MS = 400;

/** One retry at a time: busy until the read settles, then "failed" while it is still on screen. */
export function useRetry(onRetry: () => unknown) {
  const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
  const running = useRef(false);
  const retry = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    setState("busy");
    const shown = new Promise((resolve) => setTimeout(resolve, MIN_BUSY_MS));
    // The caller shows what went wrong; this only needs to know it ended.
    await Promise.allSettled([Promise.resolve().then(onRetry), shown]);
    running.current = false;
    setState("failed");
  }, [onRetry]);
  return { busy: state === "busy", failed: state === "failed", retry };
}

export function RetryResult({ failed }: { failed: boolean }) {
  const t = useOpenGeniText();
  return (
    <span role="status" className="sr-only">
      {failed ? t("retryButton.failedAgain") : ""}
    </span>
  );
}
