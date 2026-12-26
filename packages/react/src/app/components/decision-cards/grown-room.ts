import { useLayoutEffect, useState, type RefObject } from "react";

import { moreLineHeight } from "./more-below";

/** What the cards get beside the list, as long as what they say fits in it. */
export const CARD_ROOM = 640;

/**
 * How much of the room is more than the usual, for what sizes itself by it. That
 * leaves this out, or it would grow with the room and never fit.
 */
export const EXTRA_ROOM = "--og-decision-extra-room";

/** What scrolls in the card on top: its own text, a question's form or an approval's review. */
const SCROLLS = [
  "[data-decision-card-scroller]",
  "[data-human-input-request]",
  "[data-og-tool-review]",
]
  .map((each) => `[data-decision-card][data-mode="current"] ${each}`)
  .join(",");

/**
 * How much room the card on top needs so that nothing of it is cut off; null
 * where the usual is enough. The window sets the limit, not this. It never gets
 * less again for the same card, so its buttons stay where they are.
 */
export function useGrownRoom(
  room: RefObject<HTMLElement | null>,
  /** The card and its version; null while its room should stay as it is. */
  card: string | null,
  onGrow: () => void,
): number | null {
  const [grown, setGrown] = useState<{ card: string; px: number } | null>(null);
  const px = grown && (card === null || grown.card === card) ? grown.px : null;
  useLayoutEffect(() => {
    const node = room.current;
    if (!node || card === null) return;
    let scroller: Element | null = null;
    const measure = () => {
      node.style.setProperty(EXTRA_ROOM, `${Math.max(0, node.clientHeight - CARD_ROOM)}px`);
      if (!scroller) return;
      const missing = scroller.scrollHeight - scroller.clientHeight - moreLineHeight(scroller);
      // Already as tall as the window lets it be.
      if (missing <= 1 || node.clientHeight < (px ?? CARD_ROOM) - 1) return;
      setGrown({ card, px: node.clientHeight + missing });
      // What they type may need more room too; there nothing moves under their finger.
      if (!node.contains(document.activeElement?.closest("textarea,input") ?? null)) onGrow();
    };
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    const look = () => {
      scroller = node.querySelector(SCROLLS);
      sizes?.disconnect();
      sizes?.observe(node);
      if (scroller) for (const each of [scroller, ...scroller.children]) sizes?.observe(each);
      measure();
    };
    look();
    // The form and the review are drawn once they are read.
    const parts = typeof MutationObserver === "undefined" ? null : new MutationObserver(look);
    parts?.observe(node, { childList: true, subtree: true });
    return () => {
      parts?.disconnect();
      sizes?.disconnect();
    };
  }, [card, onGrow, px, room]);
  return px;
}
