import type { TimelineItem } from "../../timeline/types";

/**
 * The reply that keeps its actions row (copy, feedback, time) on touch: the
 * last agent message that isn't a progress note of a turn still running.
 * Notes arriving mid-turn would otherwise each take the row from the reply
 * above and move what the reader is looking at; once the turn ends, a note it
 * ends on is its reply. Live is read from the turn's own end, so it holds
 * whichever way the timeline groups its work.
 */
export function latestReplyId(items: readonly TimelineItem[]): string | null {
  const ended = new Set<string>();
  for (const item of items) {
    if (item.kind === "turn-end" && item.turnId) ended.add(item.turnId);
  }
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind !== "agent-message") continue;
    const live = item.phase === "commentary" && item.turnId !== null && !ended.has(item.turnId);
    if (!live) return item.id;
  }
  return null;
}
