import { isRecord } from "@opengeni/contracts/values";
import { HIT_HELPERS } from "./hit-testing";
import { DESCRIBE_HELPER } from "./shown-parts";

// Guards one pointer click on the target. Hit-testing happens before input is
// sent, and the page can still move something over the target in between: a
// popover following its anchor after a scroll, or a card the pointer's arrival
// opens. Capture listeners on the target's window see each press first; one
// that would reach anything other than the target (or its descendants) is
// cancelled and stopped there, as are the release and clicks that follow it,
// and the guard records what was in the way. Releases and clicks are not
// judged by their own target: pointer capture can retarget a release, and a
// label forwards its click to its control.
// Returns the guard object; its settle() removes the listeners and
// reports what was held back. A guard that is never settled (a JavaScript
// dialog interrupted the click) disarms itself a few seconds after the page
// has handled the pointer's move, or after the press. However long the page
// takes to handle that move (a page busy on the pointer's arrival) the guard
// stays armed through it, and a press without a move waits up to a limit; one
// that runs out before its press settles as "lapsed", and one that saw no
// press at all (the browser dropped it, or it went to another document) as
// "unpressed", so neither click is counted as delivered. A press the page
// stopped before the guard saw it (a window listener added before the guard)
// still counts as seen, and as reaching the target, once the click it makes
// lands on the target.
export const HIT_TARGET_GUARD_WORLD = "opengeni-hit-target-guard";

/** How long a click's guard waits for its press: longer than the input
 * commands of one click can take (each is bounded at 30 s). */
const HIT_TARGET_GUARD_UNPRESSED_LIMIT_MS = 60_000;

/** How long a click's guard stays armed once the page has handled the
 * pointer's move, or the press. */
const HIT_TARGET_GUARD_ARMED_MS = 5_000;

export const HIT_TARGET_VERDICT_BINDING = "__opengeniHitTargetVerdict";

/** One click's guard: its object in the page, and the verdicts it reported
 * for each press as it happened (null: the press reached the target; else
 * what it landed on instead, and whether it fell outside the target's own
 * box). `reported` is false when the guard runs where it cannot report (no
 * isolated world), so only its readback counts. */
export interface HitTargetGuard {
  objectId: string;
  reported: boolean;
  verdicts: Array<HitTargetVerdict | null>;
  stopReports: () => void;
}

/** A press the guard held back: what took it, and whether the target had
 * moved away from the press point (rather than being covered there). */
export interface HitTargetVerdict {
  name: string;
  moved: boolean;
}

export function hitTargetVerdict(value: unknown): HitTargetVerdict | null {
  if (!isRecord(value) || typeof value.name !== "string") return null;
  return { name: value.name, moved: value.moved === true };
}

export const HIT_TARGET_GUARD_FUNCTION = `function(token) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return null;
  const view = element.ownerDocument && element.ownerDocument.defaultView;
  if (!view) return null;
  ${HIT_HELPERS}
  ${DESCRIBE_HELPER}
  const report = globalThis.${HIT_TARGET_VERDICT_BINDING};
  // The target's own markup and its parent's text, as found: a copy must
  // match both, so a re-render that shifted other data into the target's
  // place (the next item's button, a row now showing another invoice) does
  // not pass for it.
  const markup = (node) => String(node.outerHTML || "");
  const text = (node) => String(node.textContent || "");
  const original = markup(element);
  const parent = element.parentElement;
  const parentText = parent ? text(parent) : "";
  const position = parent ? Array.prototype.indexOf.call(parent.children, element) : -1;
  const reaches = (hit, event) => {
    if (hit instanceof Node && owns(element, hit)) return true;
    // A container of the target drawing its own layer over it there.
    if (element.isConnected && drawnOver(element, hit, event.clientX, event.clientY)) return true;
    // Seen from outside a closed shadow root, a press on the target is
    // retargeted to that root's host.
    if (
      hit instanceof Element &&
      hit.shadowRoot === null &&
      owns(hit, element) &&
      element.getRootNode() !== hit.getRootNode()
    )
      return true;
    // The page re-rendered the target since it was found, replacing it with
    // a copy in the same place of the same parent: the press reaches the
    // copy, as it would a person's. A lookalike elsewhere (the next row's
    // identical button once this row is removed) is not the target.
    if (!element.isConnected && parent && parent.isConnected && text(parent) === parentText) {
      const copy = parent.children[position];
      if (copy && markup(copy) === original && hit instanceof Node && owns(copy, hit)) return true;
    }
    return false;
  };
  const presses = ["pointerdown", "mousedown"];
  const followers = ["pointerup", "mouseup", "click", "dblclick", "auxclick", "contextmenu"];
  // Whether a press at the event's point fell outside every box of the
  // target as laid out now. A target that is gone (re-rendered, removed or
  // hidden) has no box to judge by, so it does not count as moved.
  const movedAway = (event) => {
    if (!element.isConnected) return false;
    const rects = element.getClientRects();
    if (rects.length === 0) return false;
    const x = event.clientX;
    const y = event.clientY;
    for (const rect of rects) {
      if (x >= rect.left - 1 && x <= rect.right + 1 && y >= rect.top - 1 && y <= rect.bottom + 1) return false;
    }
    return true;
  };
  const types = [...presses, ...followers];
  const guard = { blocked: null, lapsed: false };
  let pressed = false;
  let expiresAt = Date.now() + ${HIT_TARGET_GUARD_UNPRESSED_LIMIT_MS};
  let pointerDowns = 0;
  let landedClicks = 0;
  // Once the page has handled the pointer's move (its listeners for the
  // move, and the tasks they queued right away), the press is due: from
  // then on the guard waits only the usual few seconds, so a click a
  // JavaScript dialog interrupted before its press does not hold back the
  // person's own presses for long.
  const moves = ["pointermove", "mousemove"];
  let moveSeen = false;
  const moveListener = (event) => {
    if (!event.isTrusted || moveSeen || pressed) return;
    moveSeen = true;
    setTimeout(() => setTimeout(() => {
      if (!pressed) expiresAt = Math.min(expiresAt, Date.now() + ${HIT_TARGET_GUARD_ARMED_MS});
    }, 0), 0);
  };
  const press = () => {
    if (pressed) return;
    pressed = true;
    expiresAt = Date.now() + ${HIT_TARGET_GUARD_ARMED_MS};
  };
  const listener = (event) => {
    if (Date.now() > expiresAt) {
      if (!pressed) guard.lapsed = true;
      guard.settle();
      return;
    }
    if (!event.isTrusted) return;
    if (presses.includes(event.type)) {
      press();
      if (event.type === "pointerdown") pointerDowns += 1;
      const hit = event.composedPath()[0];
      // Only a click's first press is judged: a double-click's second press
      // lands where the first one's effect left the page (a row the first
      // click turned into an editor), as a person's does.
      const onTarget = pointerDowns > 1 || reaches(hit, event);
      // A press outside the target's own box means the target moved away
      // from the point it was aimed at; inside it, something covers it.
      const verdict = onTarget ? null : { name: describe(hit), moved: movedAway(event) };
      // One report per physical press, before any page listener after this
      // one can replace the document.
      if (event.type === "pointerdown" && typeof report === "function") {
        report(JSON.stringify({ token, blocked: verdict }));
      }
      if (onTarget && guard.blocked === null) return;
      if (guard.blocked === null) guard.blocked = verdict;
    } else if (guard.blocked === null) {
      // A click on the target shows that its press landed there, even when
      // the page stopped that press before this guard could see it.
      if (
        (event.type === "click" || event.type === "auxclick") &&
        reaches(event.composedPath()[0], event)
      ) {
        landedClicks += 1;
        if (pointerDowns < landedClicks) {
          press();
          pointerDowns = landedClicks;
          if (typeof report === "function") report(JSON.stringify({ token, blocked: null }));
        }
      }
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const type of types) view.addEventListener(type, listener, true);
  for (const type of moves) view.addEventListener(type, moveListener, true);
  guard.settle = () => {
    for (const type of types) view.removeEventListener(type, listener, true);
    for (const type of moves) view.removeEventListener(type, moveListener, true);
    if (guard.blocked !== null) return guard.blocked;
    if (guard.lapsed) return "lapsed";
    return pressed ? null : "unpressed";
  };
  return guard;
}`;

// Chromium's replies when a remote object's execution context is gone: the
// document that held the click guard was replaced or detached.
/** A fill's read-back found its field's document gone: the input navigated
 * the page or replaced the document. */
export const FILLED_DOCUMENT_GONE =
  /Cannot find context with specified id|Could not find object with given id|Execution context was destroyed|Inspected target navigated or closed|Node with given id does not belong to the document|No node with given id found/i;

export const GUARD_DOCUMENT_GONE =
  /Cannot find context with specified id|Could not find object with given id|Execution context was destroyed|Inspected target navigated or closed/i;
