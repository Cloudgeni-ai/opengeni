import type { SessionEvent } from "@opengeni/sdk";
import { EMPTY_EVENTS } from "./limits";

const encoder = new TextEncoder();

// Durable history remains on the server and is available through bounded
// navigation. Keep the live browser working set small across multiple tabs;
// serialized payloads also expand into objects and timeline projections.
export const SESSION_EVENT_BROWSER_MAX_BYTES = 16 * 1024 * 1024;

export const SESSION_EVENT_BROWSER_MAX_COUNT = 20_000;

export const SESSION_EVENT_BROWSER_PENDING_MAX_BYTES = 1024 * 1024;

export const SESSION_EVENT_BROWSER_PENDING_MAX_COUNT = 256;

export type BrowserSessionEventWindow = {
  events: SessionEvent[];
  bytes: number;
  truncated: boolean;
};

export const EMPTY_EVENT_WINDOW: BrowserSessionEventWindow = {
  events: EMPTY_EVENTS,
  bytes: 2,
  truncated: false,
};

/**
 * Keep one direction-aware count+byte-bounded browser window. Live/default
 * accumulation retains the newest suffix; backward paging retains the oldest
 * prefix so newly fetched history cannot be immediately evicted. This is
 * deliberately separate from durable history and transport paging: when a
 * backward page evicts the live tail, the hook enters bounded history mode and
 * preserves the highest-ever-observed sequence separately for forward paging.
 * The source event remains durable in PostgreSQL throughout. An event larger
 * than the byte target is retained alone, never replaced by a lossy preview.
 */
export function boundBrowserSessionEventWindow(
  events: readonly SessionEvent[],
  options: {
    maxBytes?: number;
    maxCount?: number;
    direction?: "newest" | "oldest";
  } = {},
): BrowserSessionEventWindow {
  const maxBytes = Math.max(1024, options.maxBytes ?? SESSION_EVENT_BROWSER_MAX_BYTES);
  const maxCount = Math.max(1, Math.floor(options.maxCount ?? SESSION_EVENT_BROWSER_MAX_COUNT));
  const safe = events;
  const selected: SessionEvent[] = [];
  let bytes = 2; // []
  const direction = options.direction ?? "newest";
  const start = direction === "newest" ? safe.length - 1 : 0;
  const end = direction === "newest" ? Math.max(-1, safe.length - maxCount - 1) : safe.length;
  const step = direction === "newest" ? -1 : 1;
  for (let index = start; index !== end && selected.length < maxCount; index += step) {
    const event = safe[index]!;
    const eventBytes = browserJsonBytes(event);
    const separator = selected.length === 0 ? 0 : 1;
    if (selected.length > 0 && bytes + separator + eventBytes > maxBytes) break;
    selected.push(event);
    bytes += separator + eventBytes;
  }
  if (direction === "newest") selected.reverse();
  return {
    events: selected,
    bytes,
    truncated: selected.length < safe.length,
  };
}

/** @internal Append immutable events without serializing the retained history again. */
export function appendBrowserSessionEventWindow(
  current: BrowserSessionEventWindow,
  batch: readonly SessionEvent[],
  options: { maxBytes?: number; maxCount?: number } = {},
): BrowserSessionEventWindow {
  const maxBytes = Math.max(1024, options.maxBytes ?? SESSION_EVENT_BROWSER_MAX_BYTES);
  const maxCount = Math.max(1, Math.floor(options.maxCount ?? SESSION_EVENT_BROWSER_MAX_COUNT));
  const events = [...current.events, ...batch];
  let bytes = current.bytes;
  for (let index = 0; index < batch.length; index += 1) {
    bytes += browserJsonBytes(batch[index]) + (current.events.length + index > 0 ? 1 : 0);
  }
  let start = 0;
  // Preserve the newest event even when it alone exceeds the byte target,
  // matching the full-window reducer and retaining exact cursor progress.
  while (events.length - start > 1 && (bytes > maxBytes || events.length - start > maxCount)) {
    bytes -= browserJsonBytes(events[start]) + 1;
    start += 1;
  }
  return {
    events: start === 0 ? events : events.slice(start),
    bytes,
    truncated: current.truncated || start > 0,
  };
}

export function browserJsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}
