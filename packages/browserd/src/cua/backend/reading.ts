import type { InteractionSemanticNodeValue } from "@opengeni/contracts";
import { ComputerBackendError, type ComputerBackendObservation } from "../../computer-backend";
import type { UnindexedRow } from "../projection";

/** The part of a CUA action result naming the windows it saw the action
 * open, as `App ("Title", …); Other` (an untitled window by its app only).
 * A window the previous action opened late is reported separately and is
 * not this action's. */
/** An AX action error whose action may still have happened: "cannot
 * complete" (kAXErrorCannotComplete, -25204), which an app returns when it
 * did not answer in time, and -25205, which file dialogs return for an
 * AXOpen that opened its item (and some windows for a press that closed
 * them), although it stands for an unsupported attribute. */
export function cannotComplete(error: unknown): boolean {
  return (
    error instanceof ComputerBackendError && /-2520[45]\b|cannot complete/i.test(error.message)
  );
}

/** Whether a reading after an action shows the same window, elements and
 * values as the one before it. */
export function sameReading(
  after: ComputerBackendObservation,
  before: ComputerBackendObservation | undefined,
): boolean {
  if (!before || after.target.id !== before.target.id) return false;
  const shape = (nodes: readonly InteractionSemanticNodeValue[]): string =>
    JSON.stringify(nodes, (key, value) => (key === "ref" ? undefined : value));
  return shape(after.roots) === shape(before.roots);
}

/** Roles whose text describes the page rather than being something to choose
 * or type: their "Saving..." means the page is working. A menu item's
 * "Print…" or a field's typed value does not. */
const DESCRIPTIVE_ROLE =
  /^(?:AX)?(?:static ?text|text|label|status|alert|heading|web ?area|document|group|cell)$/iu;

const IN_PROGRESS_ROLE = /busy|progress/iu;

const TRAILING_ELLIPSIS = /(?:\.\.\.|…)\s*$/u;

/** A message of work in progress is short ("Saving...", "Loading your
 * accounts…"); a longer text ending in an ellipsis is content cut short, such
 * as a preview or a snippet, which stays on the page. */
const MAX_PROGRESS_WORDS = 6;

/** Whether one text reads as work in progress: a short text ending in an
 * ellipsis. */
function inProgressText(text: string): boolean {
  if (!TRAILING_ELLIPSIS.test(text)) return false;
  const words = text.replace(TRAILING_ELLIPSIS, "").trim().split(/\s+/u).filter(Boolean);
  return words.length > 0 && words.length <= MAX_PROGRESS_WORDS;
}

/** The title of the document a reading shows: its window element's own
 * label, which the reading itself carries, or else the window's listed title
 * (never the page text an unlabeled window element is named by). A window's
 * listed title is the one it had when the windows were last listed, so after
 * an action that opened another page it still names the page before. */
export function documentTitle(shown: string | undefined, listed: string): string {
  return shown !== undefined ? `window\u0000${shown}` : listed;
}

/** A button among the rows CUA leaves unindexed: on macOS a disabled button
 * (one reading "Saving...") is such a row, folded into the page's web area. */
const BUTTON_ROW = /^(?:AX)?(?:push ?)?button$/iu;

/** What a reading shows of work in progress. */
export type ProgressSigns = {
  /** A busy element or a spinner (a progress element without a value; a bar
   * showing a value can be a static meter), one string per element. */
  busy: string[];
  /** The short texts ending in an ellipsis ("Saving...", "Loading…") of its
   * descriptive elements and rows, its disabled elements and its folded
   * buttons. None from a menu, whose "Move to…" is a choice, or a field,
   * whose typed value is the person's. */
  texts: string[];
  /** Every text the reading shows, so that a sign counts only when the
   * window did not show its text before: a control that becomes disabled
   * as it was ("Options…") is not work in progress. */
  shown: Set<string>;
};

export function progressSigns(
  nodes: readonly InteractionSemanticNodeValue[],
  rows: readonly UnindexedRow[],
): ProgressSigns {
  const signs: ProgressSigns = { busy: [], texts: [], shown: new Set() };
  const visit = (node: InteractionSemanticNodeValue, inMenu: boolean): void => {
    const menu = inMenu || /menu/iu.test(node.role);
    const value = typeof node.value === "string" ? node.value.trim() : undefined;
    const name = node.name?.trim();
    for (const text of [name, value]) if (text) signs.shown.add(text);
    if (!menu) {
      if (
        node.states.includes("busy") ||
        (IN_PROGRESS_ROLE.test(node.role) && node.value === undefined)
      ) {
        signs.busy.push(`${node.role}\u0000${name ?? ""}`);
      } else if (
        (DESCRIPTIVE_ROLE.test(node.role) && !node.actions.includes("set_value")) ||
        node.states.includes("disabled")
      ) {
        for (const text of [name, value]) if (text && inProgressText(text)) signs.texts.push(text);
      }
    }
    for (const child of node.children ?? []) visit(child, menu);
  };
  for (const node of nodes) visit(node, false);
  for (const row of rows) {
    const text = row.text.trim();
    signs.shown.add(text);
    if (
      !row.inMenu &&
      (DESCRIPTIVE_ROLE.test(row.role) || BUTTON_ROW.test(row.role)) &&
      inProgressText(text)
    )
      signs.texts.push(text);
  }
  return signs;
}

export function unsupported(message: string): ComputerBackendError {
  return new ComputerBackendError("unsupported", message, false, false);
}
