export const HEARTBEAT_INTERVAL_MS = 10_000;

export const OUTBOUND_SYNC_INTERVAL_MS = 1_000;

export const CODEX_REALTIME_NEGOTIATION_TIMEOUT_MS = 20_000;

/**
 * The id of the pre-negotiated events data channel (WARP), as in OpenAI's
 * example. Any id from 0 to 65534 works; the offer and request carry it.
 */
export const REALTIME_EVENTS_DATA_CHANNEL_ID = 4;

// How long a start waits for a connection still being prepared in advance
// before negotiating anew. It was requested earlier, so it usually finishes
// sooner than a new negotiation would.
export const CONNECTION_TICKET_WAIT_MS = 1_500;

// Opengeni policy: rotate conservatively without asserting an upstream lifetime.
// The shortest documented session lifetime is 30 minutes, for GPT-Live in a
// Microsoft Foundry voice agent (OpenAI and Azure allow 60 for Realtime, and
// document an "expired" close for GPT-Live itself without publishing a figure),
// so rotation is due at 15 minutes and is forced at the latest 5 minutes later,
// still 10 minutes inside that limit.
export const DEFAULT_CONNECTION_ROTATION_INTERVAL_MS = 15 * 60_000;

export const DEFAULT_CONNECTION_ROTATION_MAX_DEFERRAL_MS = 5 * 60_000;

// A due rotation waits for this much silence in both directions, so it never
// cuts the voice off mid-sentence or lands between a question and its answer.
export const ROTATION_QUIET_SETTLE_MS = 3_000;

export const ROTATION_QUIET_POLL_MS = 500;

// A replacement that was accepted while the old session is still in use waits at
// most this long for a quiet moment to take over, then it is dropped. It gets no
// sound meanwhile, and GPT-Live has been seen to end a session that never got
// any after 30 seconds.
export const REPLACEMENT_STANDBY_MS = 15_000;

// How long after a planned replacement failed (without a wait from the service),
// or found no quiet moment, the next one is tried. Every try uses one of the few
// call starts a minute that all callers share.
export const REPLACEMENT_RETRY_MS = 60_000;

export const DEFAULT_RECONNECT_BACKOFF_MS = [250, 1_000, 2_000, 5_000] as const;

// A call refused because the voice service is busy (`rate_limited`) waits longer
// than after any other failure: the provider counts call starts per minute, so
// quick attempts can only be refused again. These waits apply when the server
// doesn't say how long to wait; the last one repeats.
export const BUSY_RETRY_WAITS_MS = [10_000, 20_000, 30_000] as const;

// How long a busy call keeps trying before it ends and asks the person to try
// again. Without a wait from the server: one whole per-minute window, and time
// for one more try after it. With one, the person sees the time left and every
// try has a real chance, so the call may wait for a few windows when others
// take the free places first.
export const BUSY_RETRY_LIMIT_MS = 90_000;
export const BUSY_RETRY_SERVER_WAIT_LIMIT_MS = 180_000;

// People who wait for the same place would all try in the same instant, so each
// adds a random part of this to the server's wait.
export const BUSY_RETRY_SPREAD_MS = 3_000;

/**
 * How long to wait before a busy call's next try, or null to give up. A server
 * wait is kept in full (the caller adds the spread), so one that ends after its
 * limit gives up at once instead of trying early. Without one, the last try
 * lands on the limit.
 */
export function busyRetryDelayMs(input: {
  /** How many times in a row the call has been refused, from 1. */
  refusals: number;
  /** Time since the first of those refusals. */
  elapsedMs: number;
  /** The wait the server asked for, when it did. */
  retryAfterMs: number | null;
}): number | null {
  if (input.retryAfterMs !== null) {
    const ends = input.elapsedMs + input.retryAfterMs;
    return ends <= BUSY_RETRY_SERVER_WAIT_LIMIT_MS ? input.retryAfterMs : null;
  }
  const remaining = BUSY_RETRY_LIMIT_MS - input.elapsedMs;
  if (remaining <= 0) return null;
  const wait = BUSY_RETRY_WAITS_MS[Math.min(input.refusals, BUSY_RETRY_WAITS_MS.length) - 1]!;
  return Math.min(wait, remaining);
}

// A session that dies before it has lasted this long is one of a row of failures:
// each accepted start uses one of the few a minute that all callers share. The
// first reconnect is immediate, later ones wait as for a busy service, and the
// waits start over once a session has lasted.
export const SESSION_LASTED_MS = 60_000;

// How long a call goes on without a session that works before it ends and says so.
export const NO_SESSION_LIMIT_MS = 180_000;

// Time in which a session worked for at least this long doesn't count towards
// that limit. One that dies sooner was no use to anybody, and must not keep a
// call that gets nothing else going.
export const SESSION_WORKED_MS = 15_000;

/** How long to wait before replacing the latest of `deaths` such sessions, or undefined for no extra wait. */
export function diedSessionDelayMs(deaths: number): number | undefined {
  if (deaths < 2) return undefined;
  return BUSY_RETRY_WAITS_MS[Math.min(deaths - 1, BUSY_RETRY_WAITS_MS.length) - 1];
}

// A call the person has hung up is over for them at once; this is how its end
// reaches the server while the network is gone. The server ends the call by
// itself when its 30-second lease runs out, so there is no use in going on much
// longer than that.
export const HUNG_UP_TRY_MS = 8_000;
export const HUNG_UP_RETRY_MS = 1_000;
export const HUNG_UP_GIVE_UP_MS = 40_000;

export const MAX_BROWSER_TIMEOUT_MS = 2_147_483_647;

export function positiveDuration(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error(`Codex realtime ${name} is invalid`);
  return value;
}

export function validateReconnectBackoff(values: readonly number[]): readonly number[] {
  if (
    values.length === 0 ||
    values.some((value) => !Number.isSafeInteger(value) || value < 0 || value > 60_000)
  ) {
    throw new Error("Codex realtime reconnect backoff is invalid");
  }
  return [...values];
}
