export type ServiceHold = {
  since: number;
  attempts: number;
  retryAt: number;
  offline: boolean;
  /** The last try was answered with the maintenance marker. */
  maintenance: boolean;
};

/** What the held sends wait on: nothing, a plain reconnect, or an update. */
export function serviceWaitingState(
  holds: ReadonlyMap<string, ServiceHold>,
): false | "waiting" | "updating" {
  let state: false | "waiting" = false;
  for (const held of holds.values()) {
    if (held.maintenance) return "updating";
    state = "waiting";
  }
  return state;
}

/** Longest pause between automatic retries of a send held by an update. */
export const SERVICE_SEND_RETRY_MAX_DELAY_MS = 8_000;

/**
 * How long the offline queue waits for its check of an unconfirmed send. The
 * check holds every message behind it, and a read caught by a connection
 * change can otherwise wait for good; a check that misses this waits for the
 * connection like one that failed. Writes already have the SDK's limit.
 */
export const OFFLINE_QUEUE_CHECK_DEADLINE_MS = 15_000;

/**
 * How long the box must stay empty before a message taken back to edit stops
 * holding the ones behind it (clearing the box to retype it keeps its place).
 */
export const EDIT_RELEASE_AFTER_EMPTY_MS = 60_000;
