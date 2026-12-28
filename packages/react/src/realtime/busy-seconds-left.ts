import { useEffect, useState } from "react";
import type { SessionRealtimeControllerSnapshot } from "@opengeni/sdk/realtime";

/** The time left is approximate, so it moves in steps instead of every second. */
const STEP_SECONDS = 5;

function secondsLeft(retryAt: number | null): number | null {
  if (retryAt === null) return null;
  const left = Math.ceil((retryAt - Date.now()) / (STEP_SECONDS * 1_000)) * STEP_SECONDS;
  return left > 0 ? left : null;
}

/**
 * About how long until a busy voice service has room again (the snapshot's
 * `busyRetry`), in steps of five seconds. Null when it didn't say, and once the
 * time is up and the call tries again.
 */
export function useRealtimeBusySecondsLeft(
  busyRetry: SessionRealtimeControllerSnapshot["busyRetry"],
): number | null {
  const retryAt = busyRetry?.retryAt ?? null;
  const [, setTick] = useState(0);
  const left = secondsLeft(retryAt);
  useEffect(() => {
    if (retryAt === null || left === null) return;
    // Until the step after this one begins.
    const next = retryAt - (left - STEP_SECONDS) * 1_000 - Date.now();
    const timer = setTimeout(() => setTick((tick) => tick + 1), Math.max(next, 50));
    return () => clearTimeout(timer);
  });
  return left;
}
