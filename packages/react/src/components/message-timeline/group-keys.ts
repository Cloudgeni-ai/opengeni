import { dequal } from "dequal/lite";
import { useLayoutEffect, useMemo, useRef } from "react";
import type { FoldRestingState, TimelineGroup } from "../../timeline";
import { timelineGroupItemIds, timelineGroupKey } from "./group-identity";
import { remountRelocatedSummaries, summaryInUse } from "./summaries";

export type KeyedTimelineGroup = {
  group: TimelineGroup;
  key: string;
  entranceEnabled: boolean;
  /** The key this row was mounted under before it changed place this commit. */
  previousKey?: string;
};

function timelineGroupsRenderEqual(previous: TimelineGroup, next: TimelineGroup): boolean {
  try {
    return dequal(previous, next);
  } catch {
    // Consumer-owned `unknown` payloads may be proxies/getters. Equality is an
    // optimization only; a hostile comparator surface must fall back to the
    // authoritative new group rather than taking down the timeline render.
    return false;
  }
}

/**
 * Projection can legitimately change a group's content-derived key while
 * retaining its existing rows. The common pagination case is an older activity
 * item merging into the first activity group; live appends grow the same group
 * from the other side. Match the new authoritative groups to the previous
 * committed groups by their durable item IDs so both the React key and the
 * progressive-window anchor survive either change.
 */
export function useStableTimelineGroupKeys(
  allGroups: TimelineGroup[],
  entranceEnabled: boolean,
  foldMemory: ReadonlyMap<string, FoldRestingState>,
): KeyedTimelineGroup[] {
  const previousRef = useRef<KeyedTimelineGroup[]>([]);
  const keyedGroups = useMemo(() => {
    const previousByItemId = new Map<string, KeyedTimelineGroup>();
    for (const previous of previousRef.current) {
      for (const itemId of timelineGroupItemIds(previous.group)) {
        // A live progress note is both its own row and listed in its work
        // history. Its own row owns the id, so the note keeps its identity.
        if (previous.group.kind === "item" || !previousByItemId.has(itemId)) {
          previousByItemId.set(itemId, previous);
        }
      }
    }

    // A row with no items yet (a text-only turn's work row) can only be
    // matched by its group id, so a key it took when it moved stays put.
    const previousEmptyById = new Map<string, KeyedTimelineGroup>();
    for (const previous of previousRef.current) {
      if (previous.group.kind !== "item" && timelineGroupItemIds(previous.group).length === 0) {
        previousEmptyById.set(timelineGroupKey(previous.group), previous);
      }
    }

    const usedKeys = new Set<string>();
    const keyed = allGroups.map((group, index) => {
      const itemIds = timelineGroupItemIds(group);
      let retainedGroup: KeyedTimelineGroup | undefined;
      const sameRow =
        itemIds.length === 0 ? previousEmptyById.get(timelineGroupKey(group)) : undefined;
      if (sameRow?.group.kind === group.kind && !usedKeys.has(sameRow.key)) retainedGroup = sameRow;
      for (const itemId of itemIds) {
        const previous = previousByItemId.get(itemId);
        // Retain only same-kind matches. Activity → turn wrap must NOT keep the
        // activity chip's React key: that reused a collapsed TurnSummary and
        // skipped the settle beat (insta-collapse / content flash).
        const startupCompletion =
          previous?.group.kind === "activity" &&
          previous.group.items.every(
            (item) =>
              item.kind === "startup-phase" || (item.kind === "reasoning" && !item.text.trim()),
          ) &&
          group.kind === "turn" &&
          group.outcome === "complete" &&
          group.groups.every(
            (child) =>
              child.kind === "activity" &&
              child.items.every((item) => item.kind === "startup-phase"),
          );
        if (
          previous &&
          (previous.group.kind === group.kind || startupCompletion) &&
          !usedKeys.has(previous.key)
        ) {
          retainedGroup = previous;
          break;
        }
      }

      const canonicalKey = timelineGroupKey(group);
      let key = retainedGroup?.key ?? canonicalKey;
      let collision = 0;
      while (usedKeys.has(key)) {
        key = `${canonicalKey}:${index}:${collision}`;
        collision += 1;
      }
      usedKeys.add(key);
      return {
        group:
          retainedGroup && timelineGroupsRenderEqual(retainedGroup.group, group)
            ? retainedGroup.group
            : group,
        key,
        entranceEnabled: retainedGroup?.entranceEnabled ?? entranceEnabled,
      };
    });
    // foldMemory is one mutable map for the timeline's life; it and the
    // reader's focus and selection are read when the groups change, which is
    // the commit that can relocate a row.
    return remountRelocatedSummaries(keyed, previousRef.current, (entry) =>
      summaryInUse(entry, foldMemory),
    );
  }, [allGroups, entranceEnabled, foldMemory]);

  useLayoutEffect(() => {
    previousRef.current = keyedGroups;
  }, [keyedGroups]);

  return keyedGroups;
}
