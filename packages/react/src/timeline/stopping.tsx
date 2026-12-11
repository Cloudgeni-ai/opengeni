import { createContext, useContext, useEffect, useState } from "react";

import { STOP_SETTLE_TIMEOUT_MS } from "../hooks/use-settling-stop";

/* ----------------------------------------------------------------------------
   Stop in progress

   The moment the person presses Stop (or Escape), the live "Working" row
   reads "Stopping" instead, so the tap shows at once while the server ends
   the run. It goes back to the events' own wording when the run ends.
   -------------------------------------------------------------------------- */

const TimelineStoppingContext = createContext(false);

export const TimelineStoppingProvider = TimelineStoppingContext.Provider;

export function useTimelineStopping(): boolean {
  return useContext(TimelineStoppingContext);
}

/**
 * True from the first `stopping` until the run is seen to end (`running`
 * false), or a safety timeout. A refused Stop (`failed` once `stopping` ends)
 * clears it at once.
 */
export function useStoppingLatch(stopping: boolean, running: boolean, failed: boolean): boolean {
  const [latched, setLatched] = useState(false);
  useEffect(() => {
    if (stopping && running) setLatched(true);
    else if (!stopping && failed) setLatched(false);
  }, [failed, running, stopping]);
  useEffect(() => {
    if (!latched) return;
    if (!running) {
      setLatched(false);
      return;
    }
    const timer = setTimeout(() => setLatched(false), STOP_SETTLE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [latched, running]);
  return running && (stopping || latched);
}
