import { FLAT_PARENT_SOURCE } from "./hit-testing";

// Resolves after the page has rendered two more frames, so layout that reacts
// to a scroll (scroll listeners, anchored popovers) has caught up. Bounded,
// because a hidden tab may not render frames at all.
export const SETTLE_FRAMES_FUNCTION = `function() {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 100);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve(true);
    }));
  });
}`;

/** After the driver's own scroll, a pointer action's target counts as
 * settled once its box has not changed for this long: the page's scroll
 * listeners, the frame callbacks and short timers they schedule (a header
 * that shrinks once the page scrolls, often debounced), have run. */
export const SCROLL_QUIET_MS = 150;

/** The longest that wait lasts while the page draws frames and the target
 * keeps moving (an endless animation). */
export const SCROLL_SETTLE_LIMIT_MS = 600;

/** The longest it lasts in all: a busy browser can take this long to draw
 * the two frames after the scroll in which the page reacts to it. Both are
 * within the action's dispatch allowance. */
export const SCROLL_SETTLE_MAX_MS = 1_500;

/** How much longer the driver waits for the page's own answer at that limit
 * before it goes on regardless. */
export const SCROLL_SETTLE_SLACK_MS = 100;

/** Scroll from a starting element the way a wheel over it would, crossing
 * shadow roots and slots. Only boxes a user can scroll count: overflow auto,
 * scroll or overlay, or the viewport unless it hides overflow. Each axis tries,
 * in order: the element itself (or the viewport for a page scroll), the
 * scrolling panels inside it under its centre when it cannot scroll at all on
 * that axis (the wheel's order), its own ancestors, and then, only when none
 * of those can scroll at all on that axis, the largest visible scrolling panel
 * inside it. A box at its end is not a fallback case: the scroll is refused, so
 * a scroll-until-it-stops loop stops. Panels inside count because fixed
 * layouts (side sheets, drawers, dialogs, split views) put the content that
 * moves in an inner box the agent may not have targeted. Form fields are not
 * panels: their content is their value. Returns whether anything moved. */
const SCROLL_FROM_FUNCTION = `function(start, page, deltaX, deltaY) {
  const doc = start.ownerDocument;
  const view = doc.defaultView;
  const root = doc.scrollingElement || doc.documentElement;
  const flatParent = ${FLAT_PARENT_SOURCE};
  const parentOf = (element) => {
    const parent = flatParent(element);
    return parent !== null && parent.nodeType === 1 ? parent : null;
  };
  const overflow = (element, axis) =>
    view.getComputedStyle(element)[axis === "x" ? "overflowX" : "overflowY"];
  const scrollable = (element, axis) => {
    if (element !== root) return ["auto", "scroll", "overlay"].includes(overflow(element, axis));
    const html = overflow(doc.documentElement, axis);
    const viewport = html === "visible" && doc.body ? overflow(doc.body, axis) : html;
    return viewport !== "hidden" && viewport !== "clip";
  };
  const range = (element, axis) =>
    axis === "x"
      ? element.scrollWidth - element.clientWidth
      : element.scrollHeight - element.clientHeight;
  // Whether a box can scroll on an axis at all, wherever it is now.
  const canScroll = (element, axis) => scrollable(element, axis) && range(element, axis) > 1;
  const fields = new Set(["INPUT", "TEXTAREA", "SELECT"]);
  const panel = (element, axis) =>
    element !== root &&
    !fields.has(element.tagName) &&
    canScroll(element, axis);
  const visibleArea = (element) => {
    const box = element.getBoundingClientRect();
    const width = Math.min(box.right, view.innerWidth) - Math.max(box.left, 0);
    const height = Math.min(box.bottom, view.innerHeight) - Math.max(box.top, 0);
    return width > 0 && height > 0 ? width * height : 0;
  };
  // Panels under the centre of the start's visible box, innermost first.
  const underCentre = () => {
    const box = page
      ? { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight }
      : start.getBoundingClientRect();
    const left = Math.max(box.left, 0);
    const right = Math.min(box.right, view.innerWidth);
    const top = Math.max(box.top, 0);
    const bottom = Math.min(box.bottom, view.innerHeight);
    if (right <= left || bottom <= top) return [];
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    let hit = doc.elementFromPoint(x, y);
    for (let depth = 0; depth < 32 && hit && hit.shadowRoot; depth++) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    const chain = [];
    let element = hit;
    for (; element && element !== start; element = parentOf(element)) chain.push(element);
    return element === start ? chain : [];
  };
  let inside = null;
  const insidePanels = () => {
    if (inside) return inside;
    inside = [];
    let visited = 0;
    const walk = (scope) => {
      const walker = doc.createTreeWalker(scope, 1);
      for (let element = walker.nextNode(); element && visited < 20000; element = walker.nextNode()) {
        visited++;
        if (element.shadowRoot) walk(element.shadowRoot);
        inside.push(element);
      }
    };
    walk(start);
    return inside;
  };
  const scrollAxis = (axis, delta) => {
    if (!delta) return false;
    const read = (element) => (axis === "x" ? element.scrollLeft : element.scrollTop);
    const tried = new Set();
    const tryScroll = (element) => {
      if (tried.has(element)) return false;
      tried.add(element);
      const before = read(element);
      element.scrollBy(
        axis === "x" ? { left: delta, behavior: "instant" } : { top: delta, behavior: "instant" },
      );
      return read(element) !== before;
    };
    const first = page ? root : start;
    if (scrollable(first, axis) && tryScroll(first)) return true;
    let chainCanScroll = canScroll(first, axis);
    // Panels are a fallback for boxes that cannot scroll at all on this axis,
    // never for one that is at its end: that refusal is how an agent knows
    // it reached the end. A panel under the centre that is at its end counts
    // the same way, so it is not skipped for another panel elsewhere.
    if (!chainCanScroll)
      for (const element of underCentre()) {
        if (!panel(element, axis)) continue;
        chainCanScroll = true;
        if (tryScroll(element)) return true;
      }
    if (!page) {
      for (let element = parentOf(start); element; element = element === root ? null : parentOf(element)) {
        if (!scrollable(element, axis)) continue;
        chainCanScroll ||= canScroll(element, axis);
        if (tryScroll(element)) return true;
      }
      chainCanScroll ||= canScroll(root, axis);
      if (scrollable(root, axis) && tryScroll(root)) return true;
    }
    if (chainCanScroll) return false;
    const panels = insidePanels()
      .filter((element) => panel(element, axis))
      .map((element) => [visibleArea(element), element])
      .filter((entry) => entry[0] > 0)
      .sort((a, b) => b[0] - a[0]);
    for (const [, element] of panels) if (tryScroll(element)) return true;
    return false;
  };
  const movedX = scrollAxis("x", deltaX);
  const movedY = scrollAxis("y", deltaY);
  return movedX || movedY;
}`;

export const SCROLL_FUNCTION = `function(deltaX, deltaY) {
  const start = this && this.nodeType === 1 ? this : this?.parentElement;
  if (!start || !start.isConnected) return false;
  return (${SCROLL_FROM_FUNCTION})(start, false, deltaX, deltaY);
}`;

export const PAGE_SCROLL_FUNCTION = `function(deltaX, deltaY) {
  return (${SCROLL_FROM_FUNCTION})(document.documentElement, true, deltaX, deltaY);
}`;

/** Elements one outline reads looking for scrolling panels, and panels it marks. */
export const SCROLL_PANELS_MAX_ELEMENTS = 50_000;

const SCROLL_PANELS_MAX = 16;

/** The visible scrolling panels of a document and the directions each can
 * still scroll, for the outline. Returns ["dirs|dirs|…", element, …], largest
 * first. Only boxes that overflow and that a user can scroll are read, so a
 * page without inner scrolling adds nothing; form fields and the viewport are
 * left out. Open shadow roots are included. */
export const SCROLL_PANELS_EXPRESSION = `(() => {
  const view = window;
  const root = document.scrollingElement || document.documentElement;
  const fields = new Set(["INPUT", "TEXTAREA", "SELECT"]);
  const scrolls = (value) => value === "auto" || value === "scroll" || value === "overlay";
  const found = [];
  let visited = 0;
  const walk = (scope) => {
    const walker = document.createTreeWalker(scope, 1);
    for (let element = walker.nextNode(); element && visited < ${SCROLL_PANELS_MAX_ELEMENTS}; element = walker.nextNode()) {
      visited++;
      if (element.shadowRoot) walk(element.shadowRoot);
      if (element === root || fields.has(element.tagName)) continue;
      // Style first: it is cached, while each layout read costs more and
      // few elements on any page can scroll.
      const style = view.getComputedStyle(element);
      const styleY = scrolls(style.overflowY);
      const styleX = scrolls(style.overflowX);
      if (!styleY && !styleX) continue;
      const canY = styleY && element.scrollHeight - element.clientHeight > 1;
      const canX = styleX && element.scrollWidth - element.clientWidth > 1;
      if (!canY && !canX) continue;
      const box = element.getBoundingClientRect();
      const width = Math.min(box.right, view.innerWidth) - Math.max(box.left, 0);
      const height = Math.min(box.bottom, view.innerHeight) - Math.max(box.top, 0);
      if (width <= 0 || height <= 0) continue;
      const directions = [];
      if (canY) {
        const top = element.scrollTop;
        const max = element.scrollHeight - element.clientHeight;
        if (top > 1) directions.push("up");
        if (top < max - 1) directions.push("down");
      }
      if (canX) {
        // Right-to-left boxes count scrollLeft from 0 down to -max.
        const max = element.scrollWidth - element.clientWidth;
        const offset = Math.abs(element.scrollLeft);
        const rtl = style.direction === "rtl";
        if (rtl ? offset < max - 1 : offset > 1) directions.push("left");
        if (rtl ? offset > 1 : offset < max - 1) directions.push("right");
      }
      if (directions.length) found.push([width * height, element, directions.join(",")]);
    }
  };
  walk(document);
  found.sort((a, b) => b[0] - a[0]);
  const kept = found.slice(0, ${SCROLL_PANELS_MAX});
  return [kept.map((entry) => entry[2]).join("|"), ...kept.map((entry) => entry[1])];
})()`;
