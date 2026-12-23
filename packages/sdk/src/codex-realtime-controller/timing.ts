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
// The shortest documented provider session lifetime is Azure OpenAI Realtime's
// 30 minutes (OpenAI Realtime allows 60; GPT-Live documents an "expired" close
// without publishing a figure), so rotation is due at 15 minutes and is forced
// at the latest 5 minutes later, still 10 minutes inside that limit.
export const DEFAULT_CONNECTION_ROTATION_INTERVAL_MS = 15 * 60_000;

export const DEFAULT_CONNECTION_ROTATION_MAX_DEFERRAL_MS = 5 * 60_000;

// A due rotation waits for this much silence in both directions, so it never
// cuts the voice off mid-sentence or lands between a question and its answer.
export const ROTATION_QUIET_SETTLE_MS = 3_000;

export const ROTATION_QUIET_POLL_MS = 500;

export const DEFAULT_RECONNECT_BACKOFF_MS = [250, 1_000, 2_000, 5_000] as const;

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
