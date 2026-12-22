import { FLAT_PARENT_SOURCE } from "./hit-testing";

export const POINTER_EVENTS_NONE_REFUSAL =
  "browser element does not take pointer input (pointer-events: none), which often means it is disabled; use another control";

/** Elements a person presses as one control. Used to tell what a click on a
 * decoration reaches, and whether content hidden with aria-hidden holds
 * anything to press. */
const PRESSABLE_CONTROL_SELECTOR =
  'a[href], area[href], button, input:not([type="hidden"]), select, textarea, summary, [contenteditable]:not([contenteditable="false"]), [role=button], [role=link], [role=checkbox], [role=switch], [role=radio], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=tab], [role=option], [role=combobox], [role=textbox], [role=searchbox], [role=slider], [role=spinbutton], [role=treeitem]';

// takesNoPointer: an element that shows but sets pointer-events: none on
// itself and on all it holds, so a person's click there falls through to
// whatever is beneath. Set on itself, not inherited from a container (a
// modal library turning the pointer off behind its menu), which is shut out
// instead. A decoration is such an element that is not itself a control (a
// chevron icon drawn over a field): a control that takes no pointer input
// is usually disabled by a class, and stays a control.
// pointerOffRoot: the outermost of an element and its ancestors whose
// pointer is off, unbroken (the chevron an icon is drawn in), which is
// what takesNoPointer and pressedInstead judge. A control anywhere from
// the element up to it stays a control, never a decoration.
// pressedInstead: for a decoration, what a click at its middle reaches, when
// that is an enabled control that holds the decoration or sits beside it in
// the same small wrapper (its parent or grandparent); else null. Run with
// the element in view.
export const DECORATION_HELPER = `
  const pressableSelector = ${JSON.stringify(PRESSABLE_CONTROL_SELECTOR)};
  const flatParentOf = ${FLAT_PARENT_SOURCE};
  const holdsNode = (ancestor, node) => {
    for (let current = node; current; current = flatParentOf(current)) {
      if (current === ancestor) return true;
    }
    return false;
  };
  const disabledControl = (element) =>
    element.matches(":disabled") || element.closest('[aria-disabled="true"]') !== null;
  const shows = (element) =>
    typeof element.checkVisibility !== "function" ||
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const takesNoPointer = (element) => {
    const view = element.ownerDocument.defaultView || window;
    if (view.getComputedStyle(element).pointerEvents !== "none") return false;
    const parent = flatParentOf(element);
    if (parent instanceof Element && view.getComputedStyle(parent).pointerEvents === "none") return false;
    if (!shows(element)) return false;
    const inside = element.querySelectorAll("*");
    if (inside.length > 200) return false;
    for (const node of inside) if (view.getComputedStyle(node).pointerEvents !== "none") return false;
    return true;
  };
  const pointerOffRoot = (element) => {
    const view = element.ownerDocument.defaultView || window;
    let root = element;
    for (let depth = 0; depth < 16; depth += 1) {
      const parent = flatParentOf(root);
      if (!(parent instanceof Element) || view.getComputedStyle(parent).pointerEvents !== "none") break;
      root = parent;
    }
    return root;
  };
  const hitAt = (doc, x, y) => {
    let hit = doc.elementFromPoint(x, y);
    for (let depth = 0; depth < 32 && hit && hit.shadowRoot; depth += 1) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  // The middle of the part of an element inside the window, or null.
  const middleInView = (element) => {
    const view = element.ownerDocument.defaultView || window;
    const box = element.getBoundingClientRect();
    const left = Math.max(box.left, 0);
    const top = Math.max(box.top, 0);
    const right = Math.min(box.right, view.innerWidth);
    const bottom = Math.min(box.bottom, view.innerHeight);
    return right - left >= 1 && bottom - top >= 1 ? [(left + right) / 2, (top + bottom) / 2] : null;
  };
  const pressedInstead = (target) => {
    const element = pointerOffRoot(target);
    for (let node = target; node instanceof Element; node = flatParentOf(node)) {
      if (node.matches(pressableSelector)) return null;
      if (node === element) break;
    }
    // Where it is, first: a box is cheaper to read than styles.
    const middle = middleInView(element);
    if (!middle || !takesNoPointer(element)) return null;
    const hit = hitAt(element.ownerDocument, middle[0], middle[1]);
    if (!hit || holdsNode(element, hit)) return null;
    let control = null;
    for (let node = hit; node instanceof Element; node = flatParentOf(node)) {
      if (node.matches(pressableSelector)) {
        control = node;
        break;
      }
    }
    if (!control || holdsNode(element, control) || disabledControl(control)) return null;
    let related = holdsNode(control, element);
    for (let node = flatParentOf(element), depth = 0; !related && node instanceof Element && depth < 2; node = flatParentOf(node), depth += 1) {
      related = holdsNode(node, control);
    }
    return related ? control : null;
  };`;

/** Whether the target, with the pointer-off run it is drawn in, shows but
 * takes no pointer input, nor does anything inside it (see
 * DECORATION_HELPER). */
export const TAKES_NO_POINTER_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return false;
  ${DECORATION_HELPER}
  return takesNoPointer(pointerOffRoot(element));
}`;

/** The control a click on this decoration reaches, or null. */
export const DECORATION_PRESS_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return null;
  ${DECORATION_HELPER}
  return pressedInstead(element);
}`;

/** How long after the hover's move the page is watched for a reaction
 * before a refusal counts as definite: long enough for a menu or row that
 * waits for the pointer to rest (commonly 100 to 300 ms). */
export const PAGE_REACTION_WINDOW_MS = 500;

/** Most moves a hover sends while the target's frame shows nothing under
 * the pointer (see revealByHover). */
export const HOVER_MOVE_ATTEMPTS = 3;

/** Starts watching a frame's document for any change (see
 * watchPageReaction). Runs in an isolated world and returns the watch, which
 * stays there, out of the page's reach. */
export const PAGE_REACTION_WATCH_EXPRESSION = `(() => {
  const watch = { changed: false, started: performance.now(), wake: null };
  const observer = new MutationObserver(() => { watch.changed = true; watch.wake?.(); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const focus = document.activeElement;
  const address = document.location.href;
  watch.observer = observer;
  watch.unchanged = () => !watch.changed && observer.takeRecords().length === 0 && document.activeElement === focus && document.location.href === address;
  return watch;
})()`;

/** Whether nothing changed since the watch started: read once the page has
 * drawn two frames (at most 100 ms) and the watch has lasted `windowMs`, so
 * a page that acts on the hover a moment later (a menu that waits for the
 * pointer to rest) is seen acting; false as soon as anything changes. */
export const PAGE_REACTION_READ_FUNCTION = `async function(windowMs) {
  await new Promise((resolve) => {
    setTimeout(resolve, 100);
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  });
  const remaining = this.started + windowMs - performance.now();
  if (remaining > 0 && this.unchanged())
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, remaining);
      this.wake = () => { clearTimeout(timer); resolve(); };
    });
  return this.unchanged();
}`;

export const PAGE_REACTION_STOP_FUNCTION = `function() {
  this.observer.disconnect();
}`;
