import type { RailSession as Session } from "./session-list-entry";
import { scheduledRunRowKey, type SessionTreeNode } from "./sessions-group";

/** Display disclosure is independent of API page size and retained page caches. */
export const SESSION_GROUP_VISIBLE_STEP = 4;

/**
 * Page size once a disclosure read is still short of rows. Repeat runs of one
 * automation fold into a single row, so a busy automation can fill many pages
 * before the next row appears.
 */
export const SESSION_GROUP_FOLDED_PAGE_SIZE = 50;

/** Sessions one disclosure reads at most before showing what it found. */
export const SESSION_GROUP_DISCLOSURE_SCAN_LIMIT = 1000;

/**
 * Counts the rail rows that received root sessions add to those already
 * loaded. Runs of one automation fold into one row (`groupScheduledRuns`), and
 * pinned sessions show in Pinned, so neither adds a row to a group.
 */
export function sessionGroupRowCounter(
  loaded: Iterable<Session>,
): (received: Iterable<Session>) => number {
  const loadedIds = new Set<string>();
  const loadedRows = new Set<string>();
  for (const session of loaded) {
    loadedIds.add(session.id);
    if (!session.parentSessionId && !session.pinned) loadedRows.add(scheduledRunRowKey(session));
  }
  return (received) => {
    const added = new Set<string>();
    for (const session of received) {
      if (loadedIds.has(session.id) || session.pinned) continue;
      const row = scheduledRunRowKey(session);
      if (!loadedRows.has(row)) added.add(row);
    }
    return added.size;
  };
}

/** Rail rows the received root sessions add to those already loaded. */
export function newSessionGroupRows(
  received: Iterable<Session>,
  loaded: Iterable<Session>,
): number {
  return sessionGroupRowCounter(loaded)(received);
}

/** One rendered, expanded session group that can use spare rail height. */
export type SessionGroupFillCandidate = {
  key: string;
  /** Root rows already loaded for the group. */
  loaded: number;
  /** Rows shown without automatic fill: the initial step or a manual disclosure. */
  base: number;
  /** The server can return more rows for this group. */
  hasMore: boolean;
  /** Most fill rows this group takes, for example after Show less; the rest moves on. */
  maxFill?: number | undefined;
};

/**
 * Rows of a group a quiet refresh rereads after one more read settled.
 *
 * A page after a cursor extends the window. A read without a cursor starts at
 * the top, so it covers the rows it returned instead of adding to them: a
 * group's first page can be read twice before its cursor is committed.
 */
export function sessionGroupWindowRows(
  previousRows: number | undefined,
  received: number,
  pageSize: number,
  continued: boolean,
): number {
  if (previousRows === undefined) return Math.max(pageSize, received);
  return continued ? previousRows + received : Math.max(previousRows, received);
}

/**
 * Plan the extra rows each group shows to use spare rail height.
 *
 * Spare rows go top-down to groups that still hide rows. Rows already planned
 * or restored but not loaded yet count against the spare space, so slow pages
 * never cause over-allocation. Rows are taken back bottom-up only when `shrink` is set
 * (the rail viewport itself got shorter); content growth from manual
 * disclosure or new sessions never retracts rows the reader can already see.
 * Groups absent from `candidates` (collapsed or no longer rendered) drop
 * their fill.
 */
export function planSessionGroupFill(
  candidates: readonly SessionGroupFillCandidate[],
  current: ReadonlyMap<string, number>,
  freeRows: number,
  shrink: boolean,
): Map<string, number> {
  const next = new Map<string, number>();
  const shown = new Map<string, number>();
  let pending = 0;
  for (const candidate of candidates) {
    const fill = Math.max(
      0,
      Math.min(current.get(candidate.key) ?? 0, candidate.maxFill ?? Number.POSITIVE_INFINITY),
    );
    const rendered = Math.max(0, Math.min(fill, candidate.loaded - candidate.base));
    shown.set(candidate.key, rendered);
    // An exhausted group can never render rows it does not have.
    next.set(candidate.key, candidate.hasMore ? fill : rendered);
    // Unloaded rows of the manual window will appear without new fill.
    if (candidate.hasMore) pending += Math.max(0, candidate.base + fill - candidate.loaded);
  }
  if (freeRows >= pending) {
    let available = freeRows - pending;
    for (const candidate of candidates) {
      const fill = next.get(candidate.key)!;
      const room =
        candidate.maxFill === undefined
          ? Number.POSITIVE_INFINITY
          : Math.max(0, candidate.maxFill - fill);
      if (candidate.hasMore) {
        const given = Math.min(available, room);
        next.set(candidate.key, fill + given);
        available -= given;
        continue;
      }
      const hidden = Math.max(0, candidate.loaded - candidate.base - fill);
      if (hidden === 0) continue;
      if (room < hidden) {
        const given = Math.min(available, room);
        next.set(candidate.key, fill + given);
        available -= given;
      } else if (hidden <= available + 1) {
        // Showing a group's last hidden rows also removes its "Show more"
        // control, which takes about one row of height.
        next.set(candidate.key, fill + hidden);
        available -= hidden - 1;
      } else {
        next.set(candidate.key, fill + available);
        available = 0;
      }
    }
  } else if (shrink && freeRows < 0) {
    // Unloaded rows cannot cause the overflow; drop them, then visible fill.
    let excess = -freeRows;
    for (const candidate of [...candidates].reverse()) {
      const fill = shown.get(candidate.key)!;
      const removed = Math.min(fill, excess);
      next.set(candidate.key, fill - removed);
      excess -= removed;
    }
  }
  for (const [key, fill] of next) if (fill === 0) next.delete(key);
  return next;
}

/** True when two fill plans show the same rows. */
export function sameSessionGroupFill(
  left: ReadonlyMap<string, number>,
  right: ReadonlyMap<string, number>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, fill] of left) if (right.get(key) !== fill) return false;
  return true;
}

/** Fill a display step even when it straddles the retained server page. */
export function sessionGroupDisclosurePlan(
  visibleCount: number,
  loadedCount: number,
  hasMore: boolean,
  failed: boolean,
): { nextCount: number; needsPage: boolean } {
  const nextCount = failed
    ? visibleCount
    : Math.max(
        SESSION_GROUP_VISIBLE_STEP,
        Math.min(visibleCount, loadedCount) + SESSION_GROUP_VISIBLE_STEP,
      );
  return {
    nextCount,
    needsPage: failed || loadedCount <= visibleCount || (hasMore && loadedCount < nextCount),
  };
}

function containsSession(node: SessionTreeNode, sessionId: string): boolean {
  return (
    node.session.id === sessionId ||
    node.children.some((child) => containsSession(child, sessionId))
  );
}

/** Keep the selected workstream visible without exceeding the group's window. */
export function sessionGroupWindowNodes(
  nodes: readonly SessionTreeNode[],
  visibleCount: number,
  selectedSessionId: string | null,
  minimum = SESSION_GROUP_VISIBLE_STEP,
): SessionTreeNode[] {
  const limit = Math.max(minimum, visibleCount);
  const visible = nodes.slice(0, limit);
  if (!selectedSessionId || visible.some((node) => containsSession(node, selectedSessionId))) {
    return visible;
  }
  const selected = nodes.slice(limit).find((node) => containsSession(node, selectedSessionId));
  if (selected && visible.length > 0) visible[visible.length - 1] = selected;
  return visible;
}
