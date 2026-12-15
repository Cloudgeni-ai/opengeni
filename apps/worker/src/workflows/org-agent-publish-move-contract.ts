/** Deferred-chat retry pacing of the org agent publish move (Temporal workflow and Postgres job). */
/** First wait before scanning again for deferred chats, doubled up to the cap. */
export const DEFERRED_RETRY_INITIAL_MS = 30_000;
export const DEFERRED_RETRY_MAX_MS = 10 * 60_000;
/** After this, chats still deferred count as failed. */
export const DEFERRED_RETRY_LIMIT_MS = 6 * 60 * 60_000;
