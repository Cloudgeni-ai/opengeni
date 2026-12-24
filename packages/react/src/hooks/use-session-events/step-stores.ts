import { type ChatClient, type SessionEvent, isPresentedSessionToolCall } from "@opengeni/sdk";
import type { EmbeddedSessionClientLike } from "../../client";
import type { TurnStepsItem } from "../../timeline/types";
import { boundBrowserSessionEventWindow, browserJsonBytes } from "./browser-window";
import { CONTENT_STEP_TYPES } from "./conversation-read";
import { readEventPage } from "./event-page";
import { eventResumeSequence } from "./sequences";
import {
  EMPTY_PRESENTED_OUTPUTS,
  PRESENTED_OUTPUT_MAX_PAGES,
  PRESENTED_OUTPUT_PAGE_SIZE,
  SESSION_STEP_BROWSER_MAX_BYTES,
  type TurnBounds,
  windowTurns,
} from "./turn-bounds";

// One opened page of a turn's steps, newest first. Inside the server's
// single-query interactive page so opening a turn is one indexed read.
export const SESSION_TURN_STEP_PAGE_SIZE = 200;

// A collapsed live turn only shows its latest step; keep a short tail.
export const SESSION_TURN_LIVE_STEP_TAIL = 200;

const SESSION_TURN_LIVE_STEP_TAIL_BYTES = 2 * 1024 * 1024;

// Live turnless output kept for the sandbox terminal between its renders.
// It reads its own history; a burst past this tail makes it re-read.
const TURNLESS_STEP_TAIL = 1000;

const TURNLESS_STEP_TAIL_BYTES = 4 * 1024 * 1024;

export type HistoryFilter = "conversation";

export type TurnStepStore = {
  /** This turn's loaded steps, ascending, one per event id. */
  events: SessionEvent[];
  bytes: number;
  /** Earlier steps of this turn exist before `events[0]`. */
  hasOlder: boolean;
  /** Exclusive upper bound of the next earlier page (else `events[0]`). */
  cursor: number | null;
  /**
   * The lower bound a read reached without the turn's start in the window.
   * Steps below it were not read: when a later window gives the turn a lower
   * bound (its start, or an earlier other turn), the store has older steps.
   */
  floor: number | null;
  /** The upper bound of a pinned read not yet answered; a retry stays pinned. */
  pinned: number | null;
  loading: boolean;
  error: boolean;
  /** Recency for eviction of turns nobody is viewing. */
  touched: number;
  /** The read this store answers; a newer read or a dropped store retires it. */
  requestId: number;
};

export type TurnStepStores = ReadonlyMap<string, TurnStepStore>;

export const EMPTY_STEP_STORES: TurnStepStores = new Map();

export type TurnlessSteps = {
  /** The newest live turnless steps, ascending. */
  events: SessionEvent[];
  bytes: number;
  /** Inclusive sequence runs of every live turnless step seen, ascending. */
  ranges: ReadonlyArray<readonly [number, number]>;
  /** How many live turnless rows were ever appended. */
  appended: number;
};

export const EMPTY_TURNLESS_STEPS: TurnlessSteps = {
  events: [],
  bytes: 2,
  ranges: [],
  appended: 0,
};

// Runs of turnless sequences kept for turn extents; terminal output comes in
// bursts, so a run usually spans many rows.
const TURNLESS_STEP_MAX_RANGES = 4096;

/** Add live turnless steps, keeping a bounded tail for the sandbox terminal. */
export function appendTurnlessSteps(
  current: TurnlessSteps,
  incoming: readonly SessionEvent[],
): TurnlessSteps {
  const ranges = current.ranges.map((range): [number, number] => [range[0], range[1]]);
  for (const event of incoming) {
    const sequence = event.sequence;
    const last = ranges.at(-1);
    if (last && sequence >= last[0] && sequence <= last[1]) continue;
    if (last && sequence === last[1] + 1) last[1] = sequence;
    else if (!last || sequence > last[1]) ranges.push([sequence, sequence]);
    else if (!ranges.some(([first, end]) => sequence >= first && sequence <= end)) {
      ranges.push([sequence, sequence]);
      ranges.sort((left, right) => left[0] - right[0]);
    }
  }
  if (ranges.length > TURNLESS_STEP_MAX_RANGES) {
    ranges.splice(0, ranges.length - TURNLESS_STEP_MAX_RANGES);
  }
  const next = appendStepEvents(current, incoming);
  const appended = current.appended + incoming.length;
  if (next.events.length <= TURNLESS_STEP_TAIL && next.bytes <= TURNLESS_STEP_TAIL_BYTES) {
    return { ...next, ranges, appended };
  }
  const kept = boundBrowserSessionEventWindow(next.events, {
    maxCount: TURNLESS_STEP_TAIL,
    maxBytes: TURNLESS_STEP_TAIL_BYTES,
  });
  return { events: kept.events, bytes: kept.bytes, ranges, appended };
}

/**
 * The window with a placeholder over each run of live turnless steps inside
 * its range, so the sequences they fill do not read as a turn's hidden steps.
 * Only for turn extents: placeholders are never shown.
 */
export function withTurnlessSteps(
  window: readonly SessionEvent[],
  turnless: TurnlessSteps,
): readonly SessionEvent[] {
  const first = window[0]?.sequence;
  if (first === undefined || turnless.ranges.length === 0) return window;
  const placeholders: SessionEvent[] = [];
  for (const [start, end] of turnless.ranges) {
    // Runs past the window's newest event still fill a live turn's span.
    if (end < first) continue;
    placeholders.push({
      id: `turnless-steps-${start}`,
      workspaceId: window[0]!.workspaceId,
      sessionId: window[0]!.sessionId,
      sequence: start,
      coveredThrough: end,
      type: "terminal.pty.output.delta",
      payload: null,
      occurredAt: window[0]!.occurredAt,
      turnId: null,
    });
  }
  if (placeholders.length === 0) return window;
  return [...window, ...placeholders].sort((left, right) => left.sequence - right.sequence);
}

/** The exclusive lower bound of a turn's step reads in the current window. */
export function turnStepLowerBound(bounds: TurnBounds): number {
  return bounds.started !== null ? bounds.started - 1 : bounds.previous;
}

/** Whether earlier steps of a turn remain to read, for the current window. */
export function stepStoreHasOlder(store: TurnStepStore, bounds: TurnBounds): boolean {
  return store.hasOlder || (store.floor !== null && turnStepLowerBound(bounds) < store.floor);
}

/**
 * @internal Whether an event belongs in the conversation window. With
 * `startupTurns` (the turns whose model has not responded yet), a turn's
 * bookkeeping is a step except its model request rows up to that response.
 */
export function isConversationHistoryEvent(
  event: SessionEvent,
  presentedCallIds: ReadonlySet<string>,
  startupTurns?: ReadonlySet<string>,
): boolean {
  if (event.turnId) {
    if (event.type === "agent.model.usage") return startupTurns === undefined;
    if (event.type === "agent.model.request") {
      return startupTurns === undefined || startupTurns.has(event.turnId);
    }
  }
  if (!CONTENT_STEP_TYPES.has(event.type)) return true;
  const payload = event.payload as Record<string, unknown> | null;
  // Presented results stay, with or without a turn (the server keeps them too).
  if (event.type === "agent.toolCall.created") return isPresentedSessionToolCall(payload);
  if (event.type === "agent.toolCall.output") {
    return typeof payload?.id === "string" && presentedCallIds.has(payload.id);
  }
  // Other steps, including turnless PTY and background command output, which
  // the sandbox terminal reads itself so they never crowd the conversation.
  return false;
}

export const RETAINED_VIEW_STEPS: Pick<TurnStepsItem, "load" | "retain"> = {
  load: () => {},
  retain: () => () => {},
};

/**
 * The conversation window with loaded steps and presented results of its
 * turns merged in.
 */
export function mergeLoadedEvents(
  conversation: SessionEvent[],
  stores: TurnStepStores,
  presented: ReadonlyMap<string, SessionEvent>,
  turnless: readonly SessionEvent[],
  exactOutputs: ReadonlyMap<string, SessionEvent> = EMPTY_PRESENTED_OUTPUTS,
): SessionEvent[] {
  if (
    stores.size === 0 &&
    presented.size === 0 &&
    turnless.length === 0 &&
    exactOutputs.size === 0
  ) {
    return conversation;
  }
  const turns = windowTurns(conversation);
  const ids = new Set(conversation.map((event) => event.id));
  const extra: SessionEvent[] = [];
  const add = (event: SessionEvent) => {
    if (ids.has(event.id) || !event.turnId || !turns.has(event.turnId)) return;
    ids.add(event.id);
    extra.push(event);
  };
  // Exact outputs first: they replace the previews a step page delivered.
  presented.forEach(add);
  // `add` keeps only events of the window's turns.
  exactOutputs.forEach(add);
  for (const [turnId, store] of stores) if (turns.has(turnId)) store.events.forEach(add);
  for (const event of turnless) {
    if (ids.has(event.id)) continue;
    ids.add(event.id);
    extra.push(event);
  }
  if (extra.length === 0) return conversation;
  return [...conversation, ...extra].sort((left, right) => left.sequence - right.sequence);
}

export function groupByTurn(events: readonly SessionEvent[]): Map<string, SessionEvent[]> {
  const turns = new Map<string, SessionEvent[]>();
  for (const event of events) {
    if (!event.turnId) continue;
    const list = turns.get(event.turnId);
    if (list) list.push(event);
    else turns.set(event.turnId, [event]);
  }
  return turns;
}

/** Add steps once each, ascending, counting only the added bytes. */
export function appendStepEvents(
  store: Pick<TurnStepStore, "events" | "bytes">,
  incoming: readonly SessionEvent[],
): Pick<TurnStepStore, "events" | "bytes"> {
  if (incoming.length === 0) return { events: store.events, bytes: store.bytes };
  const ids = new Set(store.events.map((event) => event.id));
  let bytes = store.bytes;
  const fresh: SessionEvent[] = [];
  for (const event of incoming) {
    if (ids.has(event.id)) continue;
    ids.add(event.id);
    fresh.push(event);
    bytes += browserJsonBytes(event) + (store.events.length + fresh.length > 1 ? 1 : 0);
  }
  if (fresh.length === 0) return { events: store.events, bytes: store.bytes };
  const last = store.events[store.events.length - 1];
  const events = [...store.events, ...fresh];
  if (last && fresh.some((event) => event.sequence < last.sequence)) {
    events.sort((left, right) => left.sequence - right.sequence);
  } else if (!last) {
    events.sort((left, right) => left.sequence - right.sequence);
  }
  return { events, bytes };
}

/**
 * Whether the window skips a sequence between a turn's first window event and
 * `before`: steps of that turn the browser has not read. A turn the window
 * does not know is assumed to have some.
 */
export function turnHasHiddenSequences(
  events: readonly SessionEvent[],
  turnId: string,
  before: number,
): boolean {
  const start = events.findIndex((event) => event.turnId === turnId);
  if (start < 0) return true;
  let expected = eventResumeSequence(events[start]!) + 1;
  for (let index = start + 1; index < events.length; index += 1) {
    const event = events[index]!;
    if (event.sequence >= before) break;
    if (event.sequence > expected) return true;
    expected = Math.max(expected, eventResumeSequence(event) + 1);
  }
  return expected < before;
}

/** Keep the newest steps of a collapsed live turn. */
export function trimLiveStepTail(store: TurnStepStore): TurnStepStore {
  if (
    store.events.length <= SESSION_TURN_LIVE_STEP_TAIL &&
    store.bytes <= SESSION_TURN_LIVE_STEP_TAIL_BYTES
  ) {
    return store;
  }
  const kept = boundBrowserSessionEventWindow(store.events, {
    maxCount: SESSION_TURN_LIVE_STEP_TAIL,
    maxBytes: SESSION_TURN_LIVE_STEP_TAIL_BYTES,
  });
  return { ...store, events: kept.events, bytes: kept.bytes, hasOlder: true, cursor: null };
}

/** Drop the least recently used steps of turns nobody is viewing. */
export function boundStepStores(
  stores: Map<string, TurnStepStore>,
  retained: ReadonlyMap<string, number>,
): Map<string, TurnStepStore> {
  let total = 0;
  for (const [turnId, store] of stores) {
    if (!retained.get(turnId)) total += store.bytes;
  }
  if (total <= SESSION_STEP_BROWSER_MAX_BYTES) return stores;
  const candidates = [...stores]
    .filter(([turnId, store]) => !retained.get(turnId) && !store.loading)
    .sort((left, right) => left[1].touched - right[1].touched);
  for (const [turnId, store] of candidates) {
    if (total <= SESSION_STEP_BROWSER_MAX_BYTES) break;
    stores.delete(turnId);
    total -= store.bytes;
  }
  return stores;
}

/**
 * A presented call's result: later outputs, a page at a time, up to the
 * call's turn settlement (parallel calls can put many outputs before it).
 */
export async function findPresentedOutput(
  client: EmbeddedSessionClientLike<ChatClient>,
  workspaceId: string,
  sessionId: string,
  callId: string,
  after: number,
  terminal: number | null,
): Promise<SessionEvent | null> {
  let cursor = after;
  for (let page = 0; page < PRESENTED_OUTPUT_MAX_PAGES; page += 1) {
    const read = await readEventPage(client, workspaceId, sessionId, {
      includeTypes: ["agent.toolCall.output"],
      after: cursor,
      ...(terminal !== null ? { before: terminal + 1 } : {}),
      direction: "after",
      limit: PRESENTED_OUTPUT_PAGE_SIZE,
      payloadMode: "full",
    });
    const output = read.events.find(
      (event) => (event.payload as Record<string, unknown> | null)?.id === callId,
    );
    if (output) return output;
    const last = read.events.at(-1);
    if (!last || !(read.hasMore ?? read.events.length >= PRESENTED_OUTPUT_PAGE_SIZE)) return null;
    cursor = last.sequence;
  }
  return null;
}
