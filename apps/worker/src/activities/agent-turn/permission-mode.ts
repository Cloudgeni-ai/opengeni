import { lastStandingLine, sendStandingLine, type HistoryRow } from "./standing-line";

/**
 * How changes made with app actions run in a chat: at once (`full_access`),
 * at once in its own workspace only (`workspace_access`), after the person
 * confirms each one (`approvals`), or, where nobody can confirm one (an embed
 * that may not, an unattended or continued turn, an organization that turned
 * it off), not at all (`nobody_confirms`).
 */
export type PermissionMode = "full_access" | "workspace_access" | "approvals" | "nobody_confirms";

export const APPROVALS_ON_LINE =
  "[Opengeni permissions] Approvals are on: each change you make with app actions waits for the person's yes in this chat. Reads run at once. This holds until a later [Opengeni permissions] line.";
export const FULL_ACCESS_ON_LINE =
  "[Opengeni permissions] Full access is on: in turns started by the person who gave it, changes you make with app actions run at once, without asking. Connected apps keep their own approval settings. This holds until a later [Opengeni permissions] line.";
export const WORKSPACE_ACCESS_ON_LINE =
  "[Opengeni permissions] Full access in this workspace is on: in turns started by the person who gave it, changes you make here with app actions run at once, without asking. These wait for their yes in this chat: anything outside this workspace, and here, giving more access, handling secrets, spending credits and deleting the workspace. Connected apps keep their own approval settings. This holds until a later [Opengeni permissions] line.";
export const FULL_ACCESS_OFF_LINE =
  "[Opengeni permissions] Full access is off. This holds until a later [Opengeni permissions] line.";

const LINES: ReadonlySet<string> = new Set([
  APPROVALS_ON_LINE,
  FULL_ACCESS_ON_LINE,
  WORKSPACE_ACCESS_ON_LINE,
  FULL_ACCESS_OFF_LINE,
]);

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
  const last = lastStandingLine(input.rows, input.turnId, (line) => LINES.has(line));
  const mode = await input.mode();
  if (mode === undefined) return undefined;
  const line =
    mode === "full_access"
      ? FULL_ACCESS_ON_LINE
      : mode === "workspace_access"
        ? WORKSPACE_ACCESS_ON_LINE
        : mode === "approvals" && input.offersAppActions
          ? APPROVALS_ON_LINE
          : last?.line === FULL_ACCESS_ON_LINE ||
              last?.line === WORKSPACE_ACCESS_ON_LINE ||
              last?.line === FULL_ACCESS_OFF_LINE
            ? FULL_ACCESS_OFF_LINE
            : undefined;
  return sendStandingLine(last, line, input.besideOtherNotes);
}
