import { SENSITIVE_FIELD_REASON_SOURCE } from "../page-protection";

// The node's parent in the flat tree (its slot when slotted, else its parent,
// a shadow root's host in place of the root), read through the DOM's own
// getters. Component libraries that emulate slots without a shadow root
// (Stencil's scoped components, for one) define a `parentNode` property on
// each relocated child that answers with the component's host, skipping the
// elements the child is really rendered in, such as the button a tab's
// label sits in; a walk through that property would find the label outside
// its own button. A page script cannot reach these getters through the node.
// Node types rather than instanceof keep it working for a node of another
// frame's realm; a fragment that is not a shadow root has no parent here.
export const FLAT_PARENT_SOURCE = `(() => {
  const getter = (prototype, key) => Object.getOwnPropertyDescriptor(prototype, key).get;
  const parentNode = getter(Node.prototype, "parentNode");
  const elementSlot = getter(Element.prototype, "assignedSlot");
  const textSlot = getter(Text.prototype, "assignedSlot");
  const shadowHost = getter(ShadowRoot.prototype, "host");
  return (node) => {
    const slot =
      node.nodeType === 1 ? elementSlot.call(node) : node.nodeType === 3 ? textSlot.call(node) : null;
    const next = slot ?? parentNode.call(node) ?? null;
    if (next === null || next.nodeType !== 11) return next;
    try {
      return shadowHost.call(next);
    } catch {
      return null;
    }
  };
})()`;

// The positions around one document's node. A child frame's scroll can also
// move the documents holding it, which scrollPositions reads around each
// frame's <iframe> element in turn.
export const SCROLL_POSITIONS_FUNCTION = `function() {
  const start = this instanceof Element ? this : this.parentElement;
  if (!(start instanceof Element)) return null;
  const flatParent = ${FLAT_PARENT_SOURCE};
  const viewport = window.visualViewport;
  const positions = [window.scrollX, window.scrollY, viewport ? viewport.offsetLeft : 0, viewport ? viewport.offsetTop : 0];
  for (let node = start; node; ) {
    if (node instanceof Element) positions.push(node.scrollLeft, node.scrollTop);
    const parent = flatParent(node);
    node = parent !== null && parent.nodeType === 1 ? parent : null;
  }
  const root = document.scrollingElement;
  if (root) positions.push(root.scrollLeft, root.scrollTop);
  return positions.join(",");
}`;

// Page-side helpers shared by the hit tests below. topHit is the element on
// top at a point in the target's own tree scope. It uses elementsFromPoint:
// for a shadow-DOM control whose label is text slotted in from the light DOM
// (a web-component button), the single-element query answers with the host,
// while elementsFromPoint answers with the control itself. owns follows the
// flat tree (slot assignment, then parents, then shadow hosts), the tree that
// pointer events travel, so slotted content counts as inside its slot's
// element and shadow content as inside its host. drawnOver is whether the hit
// is a container of the target that is on top there only through a layer it
// draws itself (its ::before or ::after, such as a shop swatch's selection
// ring over its image), with the target showing under that layer: a press
// there reaches that container, which holds the target, as a person's does.
// A layer fixed over the window (a loading mask) is not the container's own,
// and a target clipped or hidden at the point is missing from the stack.
export const HIT_HELPERS = `
  const flatParent = ${FLAT_PARENT_SOURCE};
  const topHit = (target, x, y) => {
    const root = target.getRootNode();
    const scope = root && typeof root.elementsFromPoint === "function" ? root : document;
    return scope.elementsFromPoint(x, y)[0] ?? null;
  };
  const owns = (ancestor, node) => {
    for (let current = node; current; current = flatParent(current)) {
      if (current === ancestor) return true;
    }
    return false;
  };
  const drawnOver = (target, hit, x, y) => {
    if (!(hit instanceof Element) || hit === target || !owns(hit, target)) return false;
    const view = hit.ownerDocument.defaultView;
    if (!view) return false;
    const layers = ["::before", "::after"]
      .map((pseudo) => view.getComputedStyle(hit, pseudo))
      .filter((style) => style.content !== "none" && style.content !== "normal");
    if (layers.length === 0 || layers.some((style) => style.position === "fixed")) return false;
    const root = target.getRootNode();
    const scope = root && typeof root.elementsFromPoint === "function" ? root : document;
    const stack = scope.elementsFromPoint(x, y);
    return stack[0] === hit && stack.slice(1).some((node) => owns(target, node));
  };`;

export const HIT_TEST_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  ${HIT_HELPERS}
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const hit = topHit(element, x, y);
  return Boolean(hit && (owns(element, hit) || drawnOver(element, hit, x, y)));
}`;

const PRIVATE_SELECTOR = "[data-private], [data-sensitive], [data-opengeni-private]";

/** Bounds on reading a protected field's label for an action's target. */
export const LABEL_SUBTREE_READS = 16;

export const LABEL_SUBTREE_NODES = 256;

/** Every element SENSITIVE_REASON_FUNCTION can find a reason for: one with an
 * attribute sensitiveFieldReason reads, a form field, or a private element. */
export const SENSITIVE_CANDIDATE_SELECTOR = `[autocomplete], input, ${PRIVATE_SELECTOR}`;

/** Why one element is a password, one-time code, payment, hidden or
 * explicitly private field, or null: the shared rule (sensitiveFieldReason in
 * page-protection.ts) that observations, captures and fill verification use,
 * applied to one element in the page. */
export const SENSITIVE_REASON_FUNCTION = `function(node) {
  return (${SENSITIVE_FIELD_REASON_SOURCE})(String(node.tagName || "").toLowerCase(), Object.fromEntries(Array.from(node.attributes || [], (attr) => [attr.name, attr.value])), node.isContentEditable === true);
}`;

/** Why an element's text or value must not leave the page: it is, sits in, or
 * (as a container) holds a password, one-time code, payment, hidden or
 * explicitly private field. With a range, only the descendants that range
 * touches count, for a copy of selected text. Shared by DOM reads and
 * clipboard copies, so neither can return what the other withholds. */
export const PROTECTED_CONTENT_FUNCTION = `function(element, range) {
  const sensitiveReason = ${SENSITIVE_REASON_FUNCTION};
  let reason = sensitiveReason(element);
  // Shadow hosts count as ancestors: a field inside a protected component's
  // shadow root is protected too.
  const parentOf = (node) => node.parentElement || node.getRootNode()?.host || null;
  for (let ancestor = parentOf(element); !reason && ancestor; ancestor = parentOf(ancestor)) {
    reason = sensitiveReason(ancestor);
  }
  if (reason) return reason;
  // A container's text includes its sensitive descendants. Refuse the whole
  // container rather than returning their protected text through an ancestor.
  for (const node of element.querySelectorAll(${JSON.stringify(SENSITIVE_CANDIDATE_SELECTOR)})) {
    if (range && !range.intersectsNode(node)) continue;
    const found = sensitiveReason(node);
    if (found) return found;
  }
  return null;
}`;

/** The hit test after a hover's move (see revealByHover): "hit" as soon as
 * the target's centre reaches it; "unpointed" once the frame has drawn two
 * frames with nothing in it under the pointer, so the move has not reached
 * the frame (a move the frame received has applied its hover by then, even
 * where it waits for the next frame); "missed" once `windowMs` has passed
 * as well without a hit. A frame that does not draw (a hidden tab, or an
 * engine without animation frames) is tested every 50 ms. Runs in an
 * isolated world, so the page's own timers cannot hold it. */
export const HOVER_HIT_TEST_FUNCTION = `async function(windowMs) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element)) return "missed";
  ${HIT_HELPERS}
  const hits = () => {
    if (!element.isConnected) return false;
    const rect = element.getBoundingClientRect();
    const hit = topHit(element, rect.left + rect.width / 2, rect.top + rect.height / 2);
    return Boolean(hit && owns(element, hit));
  };
  const deadline = performance.now() + windowMs;
  const draws = typeof requestAnimationFrame === "function" && document.visibilityState !== "hidden";
  for (let frames = 0; ; frames += 1) {
    if (hits()) return "hit";
    if (!element.isConnected) return "missed";
    if (frames >= 2 && document.querySelector(":hover") === null) return "unpointed";
    if ((frames >= 2 || !draws) && performance.now() >= deadline) return "missed";
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
      if (draws) requestAnimationFrame(() => setTimeout(resolve, 0));
    });
  }
}`;
