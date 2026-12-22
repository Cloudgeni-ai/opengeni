import { HIT_HELPERS } from "./hit-testing";

// Resolves true once the target's box has stayed the same for quietMs over
// at least two drawn frames, and false while it still moves at limitMs. The
// quiet time counts from the first frame, which is when the page's scroll
// listeners run, and the wait sees at least two frames (the listeners' own,
// and the next, for what they deferred to it) unless maxMs passes first, so
// a busy browser's slow frames do not count as quiet. A hidden page, which
// draws no frames, resolves true at once.
export const STEADY_BOX_FUNCTION = `function(quietMs, limitMs, maxMs) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return true;
  if (document.visibilityState === "hidden") return true;
  const box = () => {
    const rect = element.getBoundingClientRect();
    return [rect.left, rect.top, rect.width, rect.height].map((value) => Math.round(value * 4)).join();
  };
  return new Promise((resolve) => {
    const start = performance.now();
    let last = box();
    let changedAt = null;
    let frames = 0;
    setTimeout(() => frames >= 2 && resolve(false), limitMs);
    setTimeout(() => resolve(false), maxMs);
    const next = () =>
      requestAnimationFrame(() => {
        const now = performance.now();
        const current = box();
        if (changedAt === null || current !== last) changedAt = now;
        last = current;
        frames += 1;
        if (frames >= 2 && now - changedAt >= quietMs) resolve(true);
        else if ((frames >= 2 && now - start >= limitMs) || now - start >= maxMs) resolve(false);
        else next();
      });
    next();
  });
}`;

// Whether pointer input at the target's centre falls through it to one of its
// own ancestors: the target (or a wrapper) is pointer-transparent there, as a
// hover-revealed control is before the pointer arrives, rather than covered.
export const POINTER_TRANSPARENT_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  ${HIT_HELPERS}
  const hit = topHit(element, rect.left + rect.width / 2, rect.top + rect.height / 2);
  return Boolean(hit && !owns(element, hit) && owns(hit, element));
}`;

// Whether the element at the target's centre belongs to a sticky element, or
// to a fixed one smaller than the viewport, i.e. a bar that scrolling can
// move the target out from under.
export const STICKY_COVER_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  ${HIT_HELPERS}
  let node = topHit(element, rect.left + rect.width / 2, rect.top + rect.height / 2);
  if (!node || owns(element, node)) return false;
  while (node instanceof Element) {
    const position = getComputedStyle(node).position;
    if (position === "sticky") return true;
    if (position === "fixed") {
      const box = node.getBoundingClientRect();
      // The layout viewport excludes visible scrollbars, which a fixed layer
      // over the whole page does not cover.
      const viewport = document.scrollingElement || document.documentElement;
      const width = viewport.clientWidth || innerWidth;
      const height = viewport.clientHeight || innerHeight;
      return !(box.left <= 0 && box.top <= 0 && box.right >= width && box.bottom >= height);
    }
    const parentRoot = node.getRootNode();
    node = node.parentElement ?? (parentRoot instanceof ShadowRoot ? parentRoot.host : null);
  }
  return false;
}`;

// Resolves true once nothing covers the target's centre, waiting only while
// what covers it (or a box around that) is still animating: a dialog fading
// out after its close button was pressed, a toast or menu sliding away. A
// cover with no running animation is not waited for. Polled on timers, not
// frames, since a hidden tab may not render frames.
export const ANIMATING_COVER_CLEARS_FUNCTION = `function(limitMs) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return false;
  ${HIT_HELPERS}
  const animating = (node) => {
    if (typeof document.getAnimations !== "function") return false;
    const targets = new Set();
    for (const animation of document.getAnimations()) {
      if (animation.playState !== "running" && !animation.pending) continue;
      const target = animation.effect && animation.effect.target;
      if (target) targets.add(target);
    }
    for (let current = node; current instanceof Element; ) {
      if (targets.has(current)) return true;
      const parentRoot = current.getRootNode();
      current = current.parentElement ?? (parentRoot instanceof ShadowRoot ? parentRoot.host : null);
    }
    return false;
  };
  const start = performance.now();
  return new Promise((resolve) => {
    const check = () => {
      if (!element.isConnected) return resolve(false);
      const rect = element.getBoundingClientRect();
      const hit = topHit(element, rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (hit && owns(element, hit)) return resolve(true);
      if (!hit || !animating(hit) || performance.now() - start >= limitMs) return resolve(false);
      setTimeout(check, 50);
    };
    check();
  });
}`;

/** How long a click waits for a cover that is animating away. */
export const ANIMATING_COVER_WAIT_MS = 1_500;

export const SCROLL_INTO_VIEW_FUNCTION = `function(alignment) {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element)) return false;
  element.scrollIntoView({ block: alignment, inline: alignment, behavior: "instant" });
  return true;
}`;

export const VISIBLE_FUNCTION = `function() {
  const element = this instanceof Element ? this : this.parentElement;
  if (!(element instanceof Element) || !element.isConnected) return false;
  const style = getComputedStyle(element);
  const rect = element.getBoundingClientRect();
  return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
}`;
