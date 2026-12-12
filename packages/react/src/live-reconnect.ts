/** The reconnect re-read is spread over this long: a deploy drops every stream at once. */
export const LIVE_RECONNECT_REREAD_JITTER_MS = 5_000;

/**
 * Tracks a live stream's connection state and reports when it becomes live
 * again after a drop. The server sends no inbox hint to a new stream (the
 * client has just read), so a client whose stream reconnected re-reads once
 * to pick up changes made while it was away.
 */
export function createLiveReconnectTracker(): (state: string) => boolean {
  let wasLive = false;
  let lost = false;
  return (state) => {
    if (state === "live") {
      const reconnected = wasLive && lost;
      wasLive = true;
      lost = false;
      return reconnected;
    }
    if (wasLive) lost = true;
    return false;
  };
}
