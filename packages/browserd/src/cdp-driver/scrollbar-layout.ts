/** What a full-page capture changed to keep its scrollbar gutters, and how to undo it. */
export type ScrollbarLayout = {
  viewportWidth: number | null;
  /** The viewport hides content past its right edge, so the page cannot be
   * scrolled sideways to it. */
  clipsSideways: boolean;
  /** The most content, in CSS px, that one of the page's own scrolling areas
   * holds below what it shows; a full-page capture does not include it. */
  hiddenScrolledHeight: number;
  inexact: boolean;
  restore: () => Promise<void>;
};

/** Most scrollers whose gutter a full-page capture keeps by selector. */
const MAX_PINNED_SCROLLERS = 256;

/**
 * Finds the classic (space-taking) scrollbars a full-page capture would hide.
 * Vertical ones in the document tree are `pinned`: a selector keeps their
 * gutter. Those whose gutter the page keeps stable itself need no rule; `own`
 * holds the rule that re-evaluates their scrollbars afterwards. The rest (horizontal ones, those inside shadow trees, any past the
 * limit) cannot be kept, which makes the capture inexact; `refresh` names the
 * elements, or shadow hosts, whose style must change afterwards to bring
 * them back. Overlay scrollbars take no space and are never found.
 */
export const SCROLLBAR_LAYOUT_EXPRESSION = `(() => {
  const root = document.documentElement;
  if (!root) return null;
  const limit = ${MAX_PINNED_SCROLLERS};
  const pinned = [];
  // A gutter the page keeps stable itself already holds its space, so it
  // gets no rule. Its scrollbar, if it shows one, is brought back afterwards
  // by flipping overflow-y between scroll and auto, which lays out an
  // overflowing scroller the same way and keeps any custom scrollbar style.
  const own = [];
  const pin = (selector, element, style) => {
    if (!String(style.scrollbarGutter).startsWith("stable")) return pinned.push(selector);
    const scroll = style.overflowY === "scroll";
    if (!scroll && element.scrollHeight <= element.clientHeight) return;
    own.push(selector + "{overflow-y:" + (scroll ? "auto" : "scroll") + "!important}");
  };
  const refresh = new Set();
  let overflow = false;
  // Content scrolled inside an element is not part of the document's size,
  // so a capture beyond the viewport leaves it out.
  let hidden = 0;
  const scrolls = (value) => value === "auto" || value === "scroll" || value === "overlay";
  // The viewport takes the root's overflow, or the body's when the root's is
  // visible; hidden or clip there means the page never scrolls sideways.
  const rootStyle = getComputedStyle(root);
  const body = document.body;
  // The body's own overflow then belongs to the viewport, so it scrolls the
  // document itself (the capture includes it) and the body never scrolls.
  const propagated = rootStyle.overflowX === "visible" && rootStyle.overflowY === "visible" && body;
  const sideways = propagated ? getComputedStyle(body).overflowX : rootStyle.overflowX;
  const clipsSideways = sideways === "hidden" || sideways === "clip";
  // On the captured page: not an off-canvas drawer or a box moved out of it.
  const captured = (element) => {
    const box = element.getBoundingClientRect();
    return box.right > -scrollX && box.left < innerWidth - scrollX &&
      box.bottom > -scrollY && box.top < root.scrollHeight - scrollY;
  };
  if (innerWidth - root.clientWidth >= 1) pin(":root", root, getComputedStyle(root));
  if (innerHeight - root.clientHeight >= 1) refresh.add(":root");
  // Changing a rule restyles every element its last compound could match, so
  // that compound names the element's tag, id and first class as well.
  const path = (element) => {
    const parts = [];
    for (let node = element; node && node !== root; node = node.parentElement) {
      let index = 1;
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) index += 1;
      let part = ":nth-child(" + index + ")";
      if (node === element) {
        const name = CSS.escape(element.localName);
        const id = element.id ? "#" + CSS.escape(element.id) : "";
        const first = element.classList[0];
        part = name + id + (first ? "." + CSS.escape(first) : "") + part;
      }
      parts.unshift(part);
    }
    return ":root>" + parts.join(">");
  };
  const visit = (scope, host) => {
    for (const element of scope.querySelectorAll("*")) {
      if (element.shadowRoot) visit(element.shadowRoot, host ?? element);
      if (element === root || !(element instanceof HTMLElement)) continue;
      const width = element.clientWidth;
      const height = element.clientHeight;
      // Inline boxes report no client size; a scroller always has one.
      if (width === 0 && height === 0) continue;
      const wide = element.offsetWidth - width;
      const tall = element.offsetHeight - height;
      // Equal borders and no overflow: skip the costly style read. (A
      // "stable both-edges" scroller's gutters look like equal borders.)
      if (
        Math.abs(wide - 2 * element.clientLeft) < 1 &&
        Math.abs(tall - 2 * element.clientTop) < 1 &&
        element.scrollHeight <= height &&
        element.scrollWidth <= width
      ) continue;
      const style = getComputedStyle(element);
      if (
        scrolls(style.overflowY) &&
        !(propagated && element === body) &&
        element.scrollHeight - height > hidden &&
        style.visibility === "visible" &&
        captured(element)
      ) hidden = element.scrollHeight - height;
      const vertical = wide - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth) >= 1;
      const horizontal = tall - parseFloat(style.borderTopWidth) - parseFloat(style.borderBottomWidth) >= 1;
      if (!vertical && !horizontal) continue;
      const kept = vertical && !host && pinned.length + own.length < limit;
      if (kept) pin(path(element), element, style);
      if (horizontal || !kept) {
        if (refresh.size < limit) refresh.add(path(host ?? element));
        else overflow = true;
      }
    }
  };
  visit(document, null);
  return {
    viewportWidth: innerWidth,
    clipsSideways,
    // Less than a row of text is no content left out.
    hiddenScrolledHeight: hidden >= 16 ? Math.floor(hidden) : 0,
    pinned,
    own,
    refresh: overflow ? [":root"] : [...refresh],
  };
})()`;

/** Lays the page out, which re-evaluates the scrollbars of restyled scrollers. */
export const LAYOUT_READ_EXPRESSION =
  "document.documentElement ? document.documentElement.getBoundingClientRect().width : null";
