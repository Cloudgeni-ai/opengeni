import type { SessionEvent } from "@opengeni/sdk";

// Opening at the tip only needs the newest exchange and some scrollback.
// The server can return 255 rows in one query, but that can give React many
// screens of formatted answers to lay out before it can show the bottom.
export const SESSION_FIRST_WINDOW_PAGE_SIZE = 32;

// If those rows all belong to one dense turn, look further back in one
// server query for the prompt that owns them, rather than dropping the turn.
export const SESSION_FIRST_WINDOW_BOUNDARY_PAGE_SIZE = 255;

// Pages the reader asks for by scrolling or catching up are larger and may
// span a few database batches; they never block the first paint.
export const SESSION_HISTORY_PAGE_SIZE = 1000;

export const INITIAL_FETCH_CAP = 1;

export const OLDER_GROUP_TARGET = 32;

export const OLDER_FETCH_CAP = 2;

export const NEWER_GROUP_TARGET = 32;

export const NEWER_FETCH_CAP = 2;

export const OLDEST_GROUP_TARGET = 32;

export const OLDEST_FETCH_CAP = 2;

// A tail page may land inside one unusually dense turn. Permit exactly one
// additional bounded page to find its user/session boundary without turning a
// fresh open into an unbounded history walk.
export const BOUNDARY_PAGE_CAP = 1;

// When the reader asks for older or newer history, pages a fallback
// conversation read keeps nothing of (an older server's tool calls only) do
// not use up the caps above; at most this many more are read per load. Any
// load that stops on an empty window stays pageable from where it stopped.
// The first window keeps the plain caps, so opening a chat stays one read.
export const FILTERED_PAGE_CAP = 32;

// Rejoining the live tip (first open of a working turn, a return to a hidden
// tab or from a sleep, any stream reconnect, catching up from history)
// replays a tiny raw gap over SSE. A larger gap catches up the conversation
// only and reads the working turn's latest steps, instead of replaying every
// step since the last conversation event. Only a gap of more than this many
// pages of conversation reloads the latest window.
export const DIRECT_REPLAY_MAX_SEQUENCES = 16;

export const CATCHUP_MAX_PAGES = 2;

// Rejoining the tip after a reconnect or a wake is bounded: an attempt that
// completes no read for REJOIN_STALL_TIMEOUT_MS is abandoned (a slow but
// progressing catch-up is never cut short), a transient failure retries (with
// backoff) only this many times in a row, and after that the stream replays
// exactly from where the view stands rather than staying stuck "reconnecting".
export const STRICT_REJOIN_ATTEMPTS = 5;

export const REJOIN_STALL_TIMEOUT_MS = 30_000;

export const FOREGROUND_REJOIN_RETRY_MS = 500;

export const FOREGROUND_REJOIN_RETRY_MAX_MS = 8_000;

export const EMPTY_EVENTS: SessionEvent[] = [];
