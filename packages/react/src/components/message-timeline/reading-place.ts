import { type RefObject, createContext } from "react";
import type { TimelineGroup, TimelineItem } from "../../timeline";
import { timelineGroupSequences } from "../../timeline/focus-sequence";
import { timelineGroupKey } from "./group-identity";

/**
 * Where a reader was in a conversation: the row at the top of the view, how
 * far it was from the top, and a durable event it holds, to load the history
 * around it again.
 */
export type TimelineReadingPlace = { key: string; offset: number; sequence: number };

/** `latest`: following the newest message, wherever that is by then. */
export type TimelineReading = TimelineReadingPlace | "latest";

/**
 * Reads where the timeline's reader is, and opens a timeline where a reader
 * was. `restoring` holds the first paint back until the place is loaded;
 * `givenUp` says it can't be, so the timeline goes to its newest message.
 */
export type TimelineReadingPlaceControl = {
  reader: RefObject<(() => TimelineReading | null) | null>;
  restore: TimelineReadingPlace | null;
  restoring: boolean;
  givenUp?: boolean;
};

export const TimelineReadingPlaceContext = createContext<TimelineReadingPlaceControl | null>(null);

function nestedGroupKeys(group: TimelineGroup): string[] {
  if (group.kind === "item") return [];
  const nested = group.kind === "turn" ? group.groups : (group.work?.details ?? []);
  return nested.flatMap((each) => [timelineGroupKey(each), ...nestedGroupKeys(each)]);
}

function itemSequence(items: readonly TimelineItem[], key: string): number | undefined {
  const item = items.find((each) => each.id === key);
  return (
    item?.sourceEvents?.[0] ??
    (item && "annotationSource" in item ? item.annotationSource : undefined)
  )?.sequence;
}

/** The innermost row at the top of the view, or null when nothing is laid out. */
export function readTimelinePlace(
  node: HTMLElement,
  groups: readonly TimelineGroup[],
  items: readonly TimelineItem[],
): TimelineReadingPlace | null {
  const view = node.getBoundingClientRect();
  if (view.height <= 0) return null;
  const visible = [...node.querySelectorAll<HTMLElement>("[data-og-group-key]")].flatMap(
    (element) => {
      const box = element.getBoundingClientRect();
      return box.height > 0 && box.bottom > view.top && box.top < view.bottom
        ? [{ element, top: box.top }]
        : [];
    },
  );
  for (const { element, top } of visible) {
    if (visible.some((other) => other.element !== element && element.contains(other.element)))
      continue;
    const key = element.dataset.ogGroupKey;
    if (!key) continue;
    const group = groups.find(
      (each) => timelineGroupKey(each) === key || nestedGroupKeys(each).includes(key),
    );
    const sequences = group ? timelineGroupSequences(group) : [];
    const sequence =
      itemSequence(items, key) ?? (sequences.length > 0 ? Math.min(...sequences) : undefined);
    if (sequence !== undefined) return { key, offset: Math.round(top - view.top), sequence };
  }
  return null;
}
