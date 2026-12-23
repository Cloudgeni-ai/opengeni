import { TURN_OPERATIONAL_NOTICE_PREFIX } from "@opengeni/runtime";

/**
 * How changes made with app actions run in a chat: at once (`full_access`),
 * after the person confirms each one (`approvals`), or, where nobody can
 * confirm one (an embed that may not, an unattended or continued turn, an
 * organization that turned it off), not at all (`nobody_confirms`).
 */
export type PermissionMode = "full_access" | "approvals" | "nobody_confirms";

export const APPROVALS_ON_LINE =
  "[Opengeni permissions] Approvals are on: each change you make with app actions waits for the person's yes in this chat. Reads run at once. This holds until a later [Opengeni permissions] line.";
export const FULL_ACCESS_ON_LINE =
  "[Opengeni permissions] Full access is on: in turns started by the person who gave it, changes you make with app actions run at once, without asking. Connected apps keep their own approval settings. This holds until a later [Opengeni permissions] line.";
export const FULL_ACCESS_OFF_LINE =
  "[Opengeni permissions] Full access is off. This holds until a later [Opengeni permissions] line.";

const LINES: ReadonlySet<string> = new Set([
  APPROVALS_ON_LINE,
  FULL_ACCESS_ON_LINE,
  FULL_ACCESS_OFF_LINE,
]);

type HistoryRow = {
  turnId: string | null;
  item: { type?: unknown; role?: unknown; content?: unknown };
};

/** The newest permission line of the live history, and whether this turn sent it. */
export function lastPermissionLine(
  rows: readonly HistoryRow[],
  turnId: string | undefined,
): { line: string; ownTurn: boolean } | undefined {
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
    const line = item.content.split("\n").find((text) => LINES.has(text));
    if (line) return { line, ownTurn: turnId !== undefined && owner === turnId };
  }
  return undefined;
}

/**
 * The permission line this turn's operational notice adds, or undefined. It is
 * decided from the live history alone: sent when the history has none (a new
 * chat, or after a compaction) and when the mode changed, never repeated, and
 * never a change of an earlier item. Approvals are not mentioned in a chat
 * without the app action tools or in a turn where nobody can confirm. That full
 * access ended is always said, wherever the history still says it is on.
 */
export async function permissionModeLine(input: {
  rows: readonly HistoryRow[];
  turnId: string | undefined;
  /** The chat lists the app action tools without full access, which always does. */
  offersAppActions: boolean;
  /** Read live; undefined when it can't be read. */
  mode: () => Promise<PermissionMode | undefined>;
  /** Whether this turn's notice says anything else. */
  besideOtherNotes: boolean;
}): Promise<string | undefined> {
  const last = lastPermissionLine(input.rows, input.turnId);
  const mode = await input.mode();
  if (mode === undefined) return undefined;
  const line =
    mode === "full_access"
      ? FULL_ACCESS_ON_LINE
      : mode === "approvals" && input.offersAppActions
        ? APPROVALS_ON_LINE
        : last?.line === FULL_ACCESS_ON_LINE || last?.line === FULL_ACCESS_OFF_LINE
          ? FULL_ACCESS_OFF_LINE
          : undefined;
  if (line === undefined) return undefined;
  if (last?.line !== line) return line;
  // A retry of the turn that sent it repeats its other notes with the same
  // line, so the notice is the one already in history and is not added again.
  return last.ownTurn && input.besideOtherNotes ? line : undefined;
}
