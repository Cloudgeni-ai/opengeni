import { COMPUTER_LOCATOR_WAIT_MS, type InteractionSemanticNodeValue } from "@opengeni/contracts";
import type {
  ComputerBackendActionCommand,
  ComputerBackendObservation,
} from "../../computer-backend";
import { TOGGLE_ROLES } from "../projection";
import { unsupported } from "./reading";
import type { Operation } from "./types";

export const RECENT_OBSERVATIONS = 4;

/** How long a failed read of a window still on screen waits before it is
 * tried once more. */
export const READ_RETRY_DELAY_MS = 500;

/** The most steps CUA runs in one run_steps call. */
export const MAX_RUN_STEPS = 64;

/** Roles chosen by pressing them: a radio button or a tab. */
const PRESS_TO_SELECT_ROLES = new Set(["radio", "radio button", "tab", "page tab", "TabItem"]);

/** What a later action of a batch may do to an element its observation does
 * not show yet: an action whose meaning does not depend on the element's kind. */
export const ACTIONS_ON_UNSEEN: ReadonlySet<string> = new Set([
  "invoke",
  "show_menu",
  "set_value",
  "focus",
]);

/** How long a batch step that names its element waits for it to appear and
 * enable: CUA's longest wait for one step. Action request deadlines are
 * derived from the same bound. */
const NAMED_STEP_WAIT_MS = COMPUTER_LOCATOR_WAIT_MS;

/** How long its lookup then waits, once the check found the element. */
const NAMED_STEP_FIND_MS = 1_000;

/** Roles pressed alike: CUA's step that names one may use the one element
 * of the other with that name, once the window has settled. */
const PRESSED_ALIKE_ROLES: ReadonlySet<string> = new Set(["button", "link"]);

/** Whether two readings of a window show the same elements in the same
 * order, with the same roles, names, values, states and actions, wherever
 * each sits and whichever refs they carry. */
export function sameTree(a: ComputerBackendObservation, b: ComputerBackendObservation): boolean {
  const content = (node: InteractionSemanticNodeValue) =>
    JSON.stringify(node, (key, value: unknown) =>
      key === "bounds" || key === "ref" ? undefined : value,
    );
  return (
    a.roots.length === b.roots.length &&
    a.roots.every((node, index) => content(node) === content(b.roots[index]!))
  );
}

/** CUA's ambiguity message, worded for an action here: CUA's lookup can take
 * an `nth`, while an action here names one element of several by its ref.
 * CUA's `nth` and element numbers are left out of each candidate the message
 * lists; names and window titles are kept as they are. */
export function ambiguityForRefs(message: string): string {
  const reworded = message.replace(
    "; add `nth` or a more exact name: ",
    "; give a more exact name, or observe the window and act on the one meant by its ref: ",
  );
  for (const lead of ["act on the one meant by its ref: ", "name the role of the one meant: "]) {
    const at = reworded.lastIndexOf(lead);
    if (at < 0) continue;
    const listStart = at + lead.length;
    const candidates = reworded
      .slice(listStart)
      .split("; ")
      .map((candidate) => candidate.replace(/^(?:nth \d+: )?(?:\[\d+\] )?/, ""));
    return reworded.slice(0, listStart) + candidates.join("; ");
  }
  return reworded;
}

/** Whether the first action of a batch, naming a button or link its
 * observation does not show, may mean an element shown with that name under
 * the other role: its step then goes to CUA by role and name, which uses that
 * element only when the window's complete reading settles with exactly one
 * such element and no element of the role named. Otherwise the action fails
 * at once, as before. */
export function mayStandIn(
  roots: readonly InteractionSemanticNodeValue[],
  action: SemanticAction,
): boolean {
  const { locator } = action;
  if (
    locator.kind !== "role" ||
    locator.name === undefined ||
    !PRESSED_ALIKE_ROLES.has(locator.role) ||
    !["invoke", "show_menu", "focus"].includes(action.action)
  )
    return false;
  const wanted = locator.name.trim().toLowerCase();
  return roots.some(
    (node) =>
      node.role !== locator.role &&
      PRESSED_ALIKE_ROLES.has(node.role) &&
      node.name?.trim().toLowerCase() === wanted,
  );
}

/** The roles macOS and Windows observations show, as CUA's lookup names
 * them where they differ ("text" there is a text field; here it is static
 * text). Linux observations show AT-SPI roles, which CUA reads as they are. */
const CUA_LOOKUP_ROLES: Readonly<Record<string, string>> = {
  textbox: "textfield",
  text: "statictext",
  radio: "radiobutton",
  combobox: "popupbutton",
  spinbutton: "incrementor",
};

export type SemanticAction = Extract<ComputerBackendActionCommand["action"], { type: "semantic" }>;

/** The step for a later action of a batch that names its element by role
 * and name instead of carrying a token: CUA finds the element when the step
 * runs, after waiting for it to appear and enable. `node` is the element as
 * the batch's observation shows it, when it shows it; a ref or identifier
 * locator then names it by its role and exact name. Null when the element
 * cannot be named: a ref or identifier the observation does not show, or an
 * element without a role and name. */
export function namedOperation(
  platform: "macos" | "windows" | "linux",
  args: Record<string, unknown>,
  action: SemanticAction,
  node: InteractionSemanticNodeValue | null,
): Operation | null {
  if (action.action === "set_value" && action.value === undefined) return null;
  const { locator } = action;
  const byLocator = locator.kind === "role" || locator.kind === "label" || locator.kind === "text";
  if (!byLocator && !node) return null;
  const role = locator.kind === "role" ? locator.role : byLocator ? undefined : node!.role;
  const name = byLocator ? (locator.kind === "role" ? locator.name : locator.text) : node!.name;
  const exact = byLocator ? locator.exact === true : true;
  const selector = {
    ...(role !== undefined
      ? { role: platform === "linux" ? role : (CUA_LOOKUP_ROLES[role] ?? role) }
      : {}),
    ...(name !== undefined && name !== "" ? { name, ...(exact ? { exact: true } : {}) } : {}),
  };
  if (!("name" in selector) && (byLocator ? !("role" in selector) : true)) return null;
  // A checkbox or switch set to a state is pressed only when CUA reads it
  // in the other one as the step runs. An element named by label or text
  // alone is taken as one when the value is true or false.
  const toggleTo =
    role !== undefined
      ? toggleWanted(role, action)
      : action.action === "set_value" && typeof action.value === "boolean"
        ? action.value
        : null;
  // The check waits for the element; the lookup after it finds it at once.
  const stepOptions = {
    timeout_ms: NAMED_STEP_FIND_MS,
    wait_for: {
      ...selector,
      pid: args.pid,
      window_id: args.window_id,
      enabled: true,
      timeout_ms: NAMED_STEP_WAIT_MS,
    },
    ...(toggleTo !== null ? { toggle_to: toggleTo } : {}),
  };
  if (action.action === "set_value" && toggleTo === null)
    return {
      name: "set_value",
      args: { ...args, ...selector, value: String(action.value) },
      stepOptions,
    };
  return {
    name: "click",
    args: {
      ...args,
      ...selector,
      button: action.action === "show_menu" ? "right" : "left",
      ...(action.action === "focus" ? { action: "focus" } : {}),
      delivery_mode: "background",
    },
    stepOptions,
  };
}

/** `select` is the natural verb for a radio button or tab, which the platform
 * offers only as a press, so it presses one rather than being refused. */
export function selectsByPressing(
  node: { readonly role: string; readonly actions: readonly string[] },
  action: string,
): boolean {
  return (
    action === "select" && node.actions.includes("invoke") && PRESS_TO_SELECT_ROLES.has(node.role)
  );
}

const CHECKED_WORDS: Readonly<Record<string, boolean>> = {
  true: true,
  on: true,
  checked: true,
  yes: true,
  "1": true,
  false: false,
  off: false,
  unchecked: false,
  no: false,
  "0": false,
};

/** The checked state an action asks of a checkbox or switch: set_value true
 * or false (or on, off, checked, 1, 0...), select or deselect. Null when the
 * element is no checkbox or switch, or the action asks no state. */
export function toggleWanted(role: string, action: SemanticAction): boolean | null {
  if (!TOGGLE_ROLES.has(role)) return null;
  if (action.action === "select") return true;
  if (action.action === "deselect") return false;
  if (action.action !== "set_value" || action.value === undefined) return null;
  const wanted =
    typeof action.value === "boolean"
      ? action.value
      : CHECKED_WORDS[String(action.value).trim().toLowerCase()];
  if (wanted === undefined)
    throw unsupported("A checkbox or switch takes set_value true (checked) or false (not checked)");
  return wanted;
}

/** Whether an observed checkbox or switch reads checked, when its value says,
 * or "mixed". */
export function checkedState(node: InteractionSemanticNodeValue): boolean | "mixed" | undefined {
  if (typeof node.value !== "string") return undefined;
  const value = node.value.trim().toLowerCase();
  // Neither state (indeterminate; "2" on macOS): never already as asked.
  return value === "2" || value === "mixed" ? "mixed" : CHECKED_WORDS[value];
}
