import { TURN_OPERATIONAL_NOTICE_PREFIX } from "@opengeni/runtime";

/**
 * A line of a turn's operational notice that holds until a later line of its
 * kind: how changes run (`permission-mode.ts`), and which cards wait for the
 * person (`waiting-cards-line.ts`). It is decided from the live history alone:
 * sent when the history has none (a new chat, or after a compaction) and when it
 * changed, never repeated, and never a change of an earlier item.
 */
export type HistoryRow = {
  turnId: string | null;
  item: { type?: unknown; role?: unknown; content?: unknown };
};

type StandingLine = { line: string; ownTurn: boolean };

/** The newest line of this kind in the live history, and whether this turn sent it. */
export function lastStandingLine(
  rows: readonly HistoryRow[],
  turnId: string | undefined,
  ofThisKind: (line: string) => boolean,
): StandingLine | undefined {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const { turnId: owner, item } = rows[index]!;
    if (
      item.type !== "message" ||
      item.role !== "system" ||
      typeof item.content !== "string" ||
      !item.content.startsWith(TURN_OPERATIONAL_NOTICE_PREFIX)
    ) {
      continue;
    }
    const line = item.content.split("\n").find(ofThisKind);
    if (line) return { line, ownTurn: turnId !== undefined && owner === turnId };
  }
  return undefined;
}

/** `line` when this turn's notice must say it; undefined when nothing is to be said. */
export function sendStandingLine(
  last: StandingLine | undefined,
  line: string | undefined,
  besideOtherNotes: boolean,
): string | undefined {
  if (line === undefined) return undefined;
  if (last?.line !== line) return line;
  // A retry of the turn that sent it repeats its other notes with the same
  // line, so the notice is the one already in history and is not added again.
  return last.ownTurn && besideOtherNotes ? line : undefined;
}
