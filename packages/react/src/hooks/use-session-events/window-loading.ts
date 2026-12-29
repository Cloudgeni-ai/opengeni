import type { ChatClient, SessionEvent } from "@opengeni/sdk";
import type { EmbeddedSessionClientLike } from "../../client";
import type { OpenGeniText } from "../../messages/runtime";
import { buildTimeline } from "../../timeline/projection";
import { groupTimeline } from "../../timeline/projection/grouping";
import {
  CONVERSATION_FILTER,
  type ConversationReadOptions,
  type PreviousPage,
  historyPage,
  readConversationPage,
} from "./conversation-read";
import {
  BOUNDARY_PAGE_CAP,
  CATCHUP_MAX_PAGES,
  INITIAL_FETCH_CAP,
  SESSION_FIRST_WINDOW_BOUNDARY_PAGE_SIZE,
  SESSION_FIRST_WINDOW_PAGE_SIZE,
  SESSION_HISTORY_PAGE_SIZE,
} from "./limits";
import {
  abortError,
  assertAscending,
  eventResumeSequence,
  isLogStart,
  maxResumeSequence,
} from "./sequences";
import type { HistoryFilter } from "./step-stores";

/**
 * The conversation events after `cursor` through `head`, or null when they
 * span more than the catch-up cap (the caller then reloads the latest window).
 * Steps are not replayed: a turn's steps load when a reader opens it.
 */
export async function loadConversationCatchup(
  client: EmbeddedSessionClientLike<ChatClient>,
  workspaceId: string,
  sessionId: string,
  cursor: number,
  head: number,
  options: { signal?: AbortSignal; isCurrent: () => boolean; progress?: () => void },
): Promise<SessionEvent[] | null> {
  const events: SessionEvent[] = [];
  let after = cursor;
  for (let fetch = 0; fetch < CATCHUP_MAX_PAGES; fetch += 1) {
    if (options.signal?.aborted) throw abortError();
    const page = await readConversationPage(client, workspaceId, sessionId, {
      after,
      before: head + 1,
      direction: "after",
      limit: SESSION_HISTORY_PAGE_SIZE,
      compact: true,
      payloadMode: "full",
    });
    if (!options.isCurrent()) throw abortError();
    options.progress?.();
    const fresh = page.filter((event) => eventResumeSequence(event) > after);
    assertAscending(fresh);
    events.push(...fresh);
    // Rows the reader dropped (an older server's tool calls) still advance.
    if (page.raw.newest === null || page.raw.newest <= after) return events;
    after = page.raw.newest;
    if (after >= head || page.hasMore === false) return events;
  }
  return null;
}

export type LoadedEventWindow = {
  events: SessionEvent[];
  oldestSequence: number | null;
  newestSequence: number;
  hasOlder: boolean;
  /** The next older read starts below this (the oldest row read, kept or not). */
  scanCursor: number;
};

type LoadedForwardEventWindow = {
  events: SessionEvent[];
  oldestSequence: number | null;
  newestSequence: number;
  hasNewer: boolean;
  /** The next newer read starts above this (the newest row read, kept or not). */
  scanCursor: number;
};

export async function loadEventWindow(
  t: OpenGeniText,
  client: EmbeddedSessionClientLike<ChatClient>,
  workspaceId: string,
  sessionId: string,
  options: {
    before: number;
    pageSize: number;
    targetGroups: number;
    maxFetches: number;
    boundaryPageCap?: number;
    /** Read further to find an owning prompt when the first page is mid-turn. */
    boundaryPageSize?: number;
    /** Pages kept nothing of that do not count against the caps. */
    filteredPageCap?: number;
    signal?: AbortSignal;
    isCurrent?: () => boolean;
    /** Called after each completed page read. */
    progress?: () => void;
    filter?: HistoryFilter | undefined;
  },
): Promise<LoadedEventWindow> {
  let cursor = options.before;
  let buffer: SessionEvent[] = [];
  let reachedStart = false;
  let fetches = 0;
  let filteredPages = 0;
  // The newest sequence read, kept or not: what the window has covered.
  let rawNewest = 0;
  // A page the reader kept nothing of does not count, up to filteredPageCap.
  const counts = (page: PreviousPage): boolean => {
    rawNewest = Math.max(rawNewest, page.raw.newest ?? 0);
    return page.length > 0 || (filteredPages += 1) > (options.filteredPageCap ?? 0);
  };

  while (fetches < options.maxFetches) {
    if (buffer.length > 0 && groupCount(t, buffer) >= options.targetGroups) {
      break;
    }
    const page = await loadPreviousPage(client, workspaceId, sessionId, cursor, {
      pageSize: options.pageSize,
      filter: options.filter,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (options.isCurrent?.() === false) throw abortError();
    options.progress?.();
    if (page.raw.oldest === null) {
      reachedStart = true;
      break;
    }
    if (counts(page)) fetches += 1;
    assertAscending(page);
    buffer = [...page, ...buffer];
    // Below the oldest row read, even one the reader dropped.
    cursor = page.raw.oldest;
    if (page.raw.oldest <= 1 || (page[0] !== undefined && isLogStart(page[0]))) {
      reachedStart = true;
      break;
    }
  }

  // Boundary snap: a window that starts mid-turn TRIMS its head to the oldest
  // turn boundary already in the buffer — the dropped fragment is refetched by
  // the next loadOlder (everything below the new oldest sequence), whose own
  // window snaps the same way, so every seam lands on a turn start. Extra
  // page is fetched only when the buffer holds no boundary at all (one dense
  // turn); past the cap the existing truncation/hasOlder signal remains true.
  let snapPages = 0;
  while (
    !reachedStart &&
    findBoundaryIndex(buffer) === -1 &&
    snapPages < (options.boundaryPageCap ?? 0)
  ) {
    const page = await loadPreviousPage(client, workspaceId, sessionId, cursor, {
      pageSize: options.boundaryPageSize ?? options.pageSize,
      filter: options.filter,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (options.isCurrent?.() === false) throw abortError();
    options.progress?.();
    if (page.raw.oldest === null) {
      reachedStart = true;
      break;
    }
    if (counts(page)) {
      fetches += 1;
      snapPages += 1;
    }
    assertAscending(page);
    buffer = [...page, ...buffer];
    cursor = page.raw.oldest;
    if (page.raw.oldest <= 1 || (page[0] !== undefined && isLogStart(page[0]))) {
      reachedStart = true;
      break;
    }
  }
  if (!reachedStart) {
    const boundary = findBoundaryIndex(buffer);
    if (boundary > 0) {
      buffer = buffer.slice(boundary);
    }
  }
  const densityWindow = trimBackwardToGroupTarget(t, buffer, options.targetGroups);
  buffer = densityWindow.events;

  const oldest = buffer[0] ?? null;
  const newest = buffer[buffer.length - 1] ?? null;
  return {
    events: buffer,
    oldestSequence: oldest?.sequence ?? null,
    // A window that kept nothing resumes a live stream above the rows it read,
    // not at the start of history. Otherwise rows dropped above its newest
    // kept row are replayed (or caught up) into their turn's steps, so a
    // working turn's latest tool calls still show.
    newestSequence: newest ? maxResumeSequence(buffer) : rawNewest,
    // An empty window that stopped before the start is still pageable.
    hasOlder:
      buffer.length > 0
        ? densityWindow.trimmed || (!reachedStart && oldest?.type !== "session.created")
        : !reachedStart,
    scanCursor: cursor,
  };
}

/** Index of the oldest clean turn start in the buffer, or -1. */
function findBoundaryIndex(events: SessionEvent[]): number {
  for (let index = 0; index < events.length; index += 1) {
    if (isTurnBoundary(events[index]!)) {
      return index;
    }
  }
  return -1;
}

function isTurnBoundary(event: SessionEvent): boolean {
  return event.type === "session.created" || event.type === "user.message";
}

/**
 * Forward (oldest→newer) density-bounded window. Used for jump-to-start and
 * loadNewer so the browser never walks the whole middle gap.
 */
export async function loadForwardEventWindow(
  t: OpenGeniText,
  client: EmbeddedSessionClientLike<ChatClient>,
  workspaceId: string,
  sessionId: string,
  options: {
    after: number;
    pageSize: number;
    targetGroups: number;
    maxFetches: number;
    /** Pages kept nothing of that do not count against the caps. */
    filteredPageCap?: number;
    signal?: AbortSignal;
    isCurrent?: () => boolean;
    filter?: HistoryFilter | undefined;
  },
): Promise<LoadedForwardEventWindow> {
  let cursor = options.after;
  let buffer: SessionEvent[] = [];
  let fetches = 0;
  let reachedEnd = false;
  let filteredPages = 0;

  while (fetches < options.maxFetches) {
    if (buffer.length > 0 && groupCount(t, buffer) >= options.targetGroups) {
      break;
    }
    const page = await loadNextPage(client, workspaceId, sessionId, cursor, {
      pageSize: options.pageSize,
      filter: options.filter,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (options.isCurrent?.() === false) throw abortError();
    if (page.raw.newest === null) {
      reachedEnd = true;
      break;
    }
    // A page the reader kept nothing of does not count, up to filteredPageCap.
    if (page.length > 0 || (filteredPages += 1) > (options.filteredPageCap ?? 0)) fetches += 1;
    assertAscending(page);
    buffer = [...buffer, ...page];
    // Compact events retain their first raw sequence in `sequence` and expose
    // the covered high-water mark through `coalescedUntil`. Advancing by the
    // first sequence duplicates compacted text on the next page. A compact
    // response length is not an end-of-history signal either: thousands of raw
    // events may legitimately collapse into one returned event.
    cursor = page.raw.newest;
  }
  const densityWindow = trimForwardToGroupTarget(t, buffer, options.targetGroups);
  buffer = densityWindow.events;

  const oldest = buffer[0] ?? null;
  const newest = buffer[buffer.length - 1] ?? null;
  return {
    events: buffer,
    oldestSequence: oldest?.sequence ?? null,
    newestSequence: newest ? maxResumeSequence(buffer) : 0,
    // An empty window that stopped before the end is still pageable.
    hasNewer: buffer.length > 0 ? densityWindow.trimmed || !reachedEnd : !reachedEnd,
    scanCursor: cursor,
  };
}

type DensityWindow = {
  events: SessionEvent[];
  trimmed: boolean;
};

/** Keep the newest complete turn groups near an older-history seam. */
function trimBackwardToGroupTarget(
  t: OpenGeniText,
  events: SessionEvent[],
  targetGroups: number,
): DensityWindow {
  if (!Number.isFinite(targetGroups) || targetGroups <= 0 || events.length === 0) {
    return { events, trimmed: false };
  }
  for (let index = events.length - 1; index > 0; index -= 1) {
    if (!isTurnBoundary(events[index]!)) continue;
    const candidate = events.slice(index);
    if (groupCount(t, candidate) >= targetGroups) {
      return { events: candidate, trimmed: true };
    }
  }
  return { events, trimmed: false };
}

/** Keep the oldest complete turn groups near a forward-history seam. */
function trimForwardToGroupTarget(
  t: OpenGeniText,
  events: SessionEvent[],
  targetGroups: number,
): DensityWindow {
  if (!Number.isFinite(targetGroups) || targetGroups <= 0 || events.length === 0) {
    return { events, trimmed: false };
  }
  for (let index = 1; index < events.length; index += 1) {
    if (!isTurnBoundary(events[index]!)) continue;
    const candidate = events.slice(0, index);
    if (groupCount(t, candidate) >= targetGroups) {
      return { events: candidate, trimmed: true };
    }
  }
  return { events, trimmed: false };
}

export async function loadPreviousPage(
  client: EmbeddedSessionClientLike<ChatClient>,
  workspaceId: string,
  sessionId: string,
  before: number,
  options: {
    pageSize: number;
    signal?: AbortSignal;
    filter?: HistoryFilter | undefined;
  },
): Promise<PreviousPage> {
  if (options.signal?.aborted) {
    throw abortError();
  }
  const requested = options.pageSize;
  if (requested === 0) {
    return historyPage([], requested);
  }
  const read: ConversationReadOptions = {
    before,
    limit: requested,
    compact: true,
    // Monitoring summaries omit correlation fields once a bounded durable
    // payload exceeds their preview threshold. The browser timeline needs the
    // exact stored payload so persisted tool outputs still match their
    // calls and expose truthful truncation telemetry after a reload.
    payloadMode: "full",
  };
  const page = options.filter
    ? await readConversationPage(client, workspaceId, sessionId, read)
    : historyPage(await client.listEvents(workspaceId, sessionId, read), requested);
  if (options.signal?.aborted) {
    throw abortError();
  }
  return Object.assign(page, { requested });
}

export async function loadNextPage(
  client: EmbeddedSessionClientLike<ChatClient>,
  workspaceId: string,
  sessionId: string,
  after: number,
  options: {
    pageSize: number;
    signal?: AbortSignal;
    filter?: HistoryFilter | undefined;
    before?: number | undefined;
  },
): Promise<PreviousPage> {
  if (options.signal?.aborted) {
    throw abortError();
  }
  const requested = options.pageSize;
  if (requested === 0) {
    return historyPage([], requested);
  }
  const read: ConversationReadOptions = {
    ...(options.before !== undefined ? { before: options.before } : {}),
    after,
    limit: requested,
    compact: true,
    direction: "after",
    payloadMode: "full",
  };
  const page = options.filter
    ? await readConversationPage(client, workspaceId, sessionId, read)
    : historyPage(await client.listEvents(workspaceId, sessionId, read), requested);
  if (options.signal?.aborted) {
    throw abortError();
  }
  return Object.assign(page, { requested });
}

function groupCount(t: OpenGeniText, events: SessionEvent[]): number {
  if (events.length === 0) {
    return 0;
  }
  return groupTimeline(t, buildTimeline(t, events)).length;
}

/** The newest conversation window an open reads first. */
export const LATEST_WINDOW_OPTIONS = {
  before: Number.MAX_SAFE_INTEGER,
  pageSize: SESSION_FIRST_WINDOW_PAGE_SIZE,
  targetGroups: Number.POSITIVE_INFINITY,
  maxFetches: INITIAL_FETCH_CAP,
  boundaryPageCap: BOUNDARY_PAGE_CAP,
  boundaryPageSize: SESSION_FIRST_WINDOW_BOUNDARY_PAGE_SIZE,
  filter: CONVERSATION_FILTER,
} as const;
