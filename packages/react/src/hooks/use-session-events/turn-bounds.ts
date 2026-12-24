import { SESSION_EVENT_STEP_TYPES, type SessionEvent, type SessionEventType } from "@opengeni/sdk";
import { eventResumeSequence } from "./sequences";

// A turn's step reads skip PTY output: it never belongs to a turn's work rows,
// and a turn with only terminal output in its span finds nothing in one read.
export const TURN_STEP_READ_TYPES: readonly SessionEventType[] = SESSION_EVENT_STEP_TYPES.filter(
  (type) => type !== "terminal.pty.output.delta",
);

// Steps of turns nobody is viewing; least recently used turns are dropped
// first and reload when reopened. Opened turns are never evicted.
export const SESSION_STEP_BROWSER_MAX_BYTES = 16 * 1024 * 1024;

const TERMINAL_TURN_TYPES: ReadonlySet<string> = new Set([
  "turn.completed",
  "turn.failed",
  "turn.cancelled",
  "turn.superseded",
]);

export type TurnBounds = {
  /** The turn's first window event (normally `turn.started`). */
  first: number;
  /** The turn's `turn.started`, when the window holds it. */
  started: number | null;
  /**
   * The last sequence of another turn before this turn's first window event
   * (0 when none). Turnless rows (queue changes, PTY output) do not count:
   * the turn's steps can sit below them.
   */
  previous: number;
  /** The turn's settlement, when the window holds it. */
  terminal: number | null;
  /** Steps hidden between the turn's window events. */
  hidden: boolean;
};

/**
 * Each turn's extent in the conversation window and whether sequences inside
 * it are absent: those are steps (or other unread rows) a reader can load.
 * Compacted events cover `[sequence, coveredThrough]`.
 */
export function conversationTurnBounds(events: readonly SessionEvent[]): Map<string, TurnBounds> {
  const bounds = new Map<string, TurnBounds & { last: number }>();
  const gaps: number[] = []; // first missing sequence of each gap
  let expected: number | null = null;
  let previous = 0;
  for (const event of events) {
    if (expected !== null && event.sequence > expected) gaps.push(expected);
    const resume = eventResumeSequence(event);
    expected = Math.max(expected ?? 0, resume + 1);
    const turnId = event.turnId;
    if (!turnId) continue;
    const current = bounds.get(turnId);
    if (!current) {
      bounds.set(turnId, {
        first: event.sequence,
        started: event.type === "turn.started" ? event.sequence : null,
        previous,
        last: resume,
        terminal: TERMINAL_TURN_TYPES.has(event.type) ? event.sequence : null,
        hidden: false,
      });
    } else {
      current.last = Math.max(current.last, resume);
      if (event.type === "turn.started" && current.started === null) {
        current.started = event.sequence;
      }
      if (TERMINAL_TURN_TYPES.has(event.type)) current.terminal = event.sequence;
    }
    // A queued turn's rows can precede the working turn's later steps.
    if (!PRE_START_TURN_TYPES.has(event.type)) previous = resume;
  }
  for (const turn of bounds.values()) {
    // Any gap that starts after the turn's first event and before its last.
    let low = 0;
    let high = gaps.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (gaps[middle]! <= turn.first) low = middle + 1;
      else high = middle;
    }
    turn.hidden = low < gaps.length && gaps[low]! < turn.last;
  }
  return bounds;
}

/** The newest turn in the window that has started but not settled. */
export function activeConversationTurn(events: readonly SessionEvent[]): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (!event.turnId) continue;
    if (TERMINAL_TURN_TYPES.has(event.type)) return null;
    if (event.type === "turn.started") return event.turnId;
  }
  return null;
}

export function settledTurns(events: readonly SessionEvent[]): Set<string> {
  const settled = new Set<string>();
  for (const event of events) {
    if (event.turnId && TERMINAL_TURN_TYPES.has(event.type)) settled.add(event.turnId);
  }
  return settled;
}

export function windowTurns(events: readonly SessionEvent[]): Set<string> {
  const turns = new Set<string>();
  for (const event of events) if (event.turnId) turns.add(event.turnId);
  return turns;
}

export const EMPTY_PRESENTED_OUTPUTS: ReadonlyMap<string, SessionEvent> = new Map();

/** Rows a turn writes before it starts, while an earlier turn may still run. */
const PRE_START_TURN_TYPES: ReadonlySet<string> = new Set(["turn.queued", "turn.capacity_waiting"]);

/** A presented result read: its turn, and whether it is still in flight. */
export type PresentedRequest = { turnId: string | null; pending: boolean };

// Presented results read per pass; each scans later outputs a page at a time,
// bounded by its turn's settlement, up to a page cap.
export const PRESENTED_OUTPUT_READS_PER_PASS = 8;

export const PRESENTED_OUTPUT_PAGE_SIZE = 16;

export const PRESENTED_OUTPUT_MAX_PAGES = 16;

export const PRESENTED_OUTPUT_RETRIES = 3;

export const PRESENTED_OUTPUT_RETRY_MS = 2_000;
