import type { TimelineGroup, TimelineItem } from "./types";

/** Ids of progress notes still live in an unsettled turn. */
export function liveNoteIds(groups: readonly TimelineGroup[]): Set<string> {
  const live = new Set<string>();
  for (const group of groups) {
    if (group.kind === "activity") for (const id of group.work?.liveNoteIds ?? []) live.add(id);
  }
  return live;
}

/**
 * The reply that keeps its actions row (copy, feedback, time) on touch: the
 * last agent message that isn't a live progress note. Notes arriving mid-turn
 * would otherwise each take the row from the last one and move what the
 * reader is looking at; once the turn settles, a note it ends on is its reply.
 */
export function latestReplyId(
  items: readonly TimelineItem[],
  live: ReadonlySet<string>,
): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind === "agent-message" && !live.has(item.id)) return item.id;
  }
  return null;
}
