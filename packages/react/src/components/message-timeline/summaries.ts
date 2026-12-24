import type { FoldRestingState } from "../../timeline";
import { timelineGroupKey } from "./group-identity";
import type { KeyedTimelineGroup } from "./group-keys";

/** The reader opened this row by hand, or their keyboard focus or selection is in it. */
export function summaryInUse(
  entry: KeyedTimelineGroup,
  foldMemory: ReadonlyMap<string, FoldRestingState>,
): boolean {
  if (entry.group.kind !== "item" && foldMemory.get(entry.group.id) === "open") return true;
  if (typeof document === "undefined") return false;
  const selection = document.getSelection();
  const nodes = [
    keyboardFocus(document.activeElement),
    selection && !selection.isCollapsed ? selection.anchorNode : null,
    selection && !selection.isCollapsed ? selection.focusNode : null,
  ];
  return nodes.some((node) => {
    const element = node instanceof Element ? node : node?.parentElement;
    return element?.closest("[data-og-group-key]")?.getAttribute("data-og-group-key") === entry.key;
  });
}

/** Focus a keyboard reader placed; a mouse click on a header is not a place to keep. */
function keyboardFocus(element: Element | null): Element | null {
  try {
    return element?.matches(":focus-visible") ? element : null;
  } catch {
    return element;
  }
}

/**
 * When a turn settles, its work row moves from after the turn's prose to
 * before its answer. If the row kept its key, React would keep the row where
 * it is and move every answer group past it instead: a moved iframe reloads
 * with a new window, media pauses, and focus and selection are lost. A summary
 * row (activity or turn) that changes place relative to the messages already
 * on screen is therefore mounted afresh at its new place, and the messages
 * never move. Its open/closed state lives in fold memory, keyed by group id.
 * Only a row the reader is using keeps its node.
 */
export function remountRelocatedSummaries(
  keyed: KeyedTimelineGroup[],
  previous: KeyedTimelineGroup[],
  inUse: (entry: KeyedTimelineGroup) => boolean,
): KeyedTimelineGroup[] {
  // Streaming appends or updates rows in place: nothing changed place.
  if (previous.every((entry, index) => keyed[index]?.key === entry.key)) return keyed;
  const previousIndex = new Map(previous.map((entry, index) => [entry.key, index]));
  // Previous positions of the messages that stay on screen, as running bounds:
  // the latest one above each row and the earliest one below it.
  const from = keyed.map((entry) => previousIndex.get(entry.key));
  const isMessage = (index: number) => keyed[index]!.group.kind === "item";
  const latestAbove: number[] = [];
  let latest = -1;
  for (let index = 0; index < keyed.length; index++) {
    latestAbove.push(latest);
    if (isMessage(index) && from[index] !== undefined) latest = Math.max(latest, from[index]!);
  }
  const earliestBelow: number[] = Array.from({ length: keyed.length });
  let earliest = Number.POSITIVE_INFINITY;
  for (let index = keyed.length - 1; index >= 0; index--) {
    earliestBelow[index] = earliest;
    if (isMessage(index) && from[index] !== undefined) earliest = Math.min(earliest, from[index]!);
  }
  let taken: Set<string> | undefined;
  return keyed.map((entry, index) => {
    const at = from[index];
    if (
      at === undefined ||
      isMessage(index) ||
      (latestAbove[index]! < at && earliestBelow[index]! > at) ||
      inUse(entry)
    ) {
      return entry;
    }
    taken ??= new Set([...previous, ...keyed].map((other) => other.key));
    const base = timelineGroupKey(entry.group);
    let key = `${base}:moved`;
    for (let generation = 1; taken.has(key); generation++) key = `${base}:moved:${generation}`;
    taken.add(key);
    // Not new content: no entrance animation where it already was on screen.
    return { ...entry, key, previousKey: entry.key, entranceEnabled: false };
  });
}
