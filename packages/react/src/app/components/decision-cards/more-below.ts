import { useEffect, useState, type RefObject } from "react";

/**
 * Whether this scrolling part has more below its fold, and whether it is
 * scrolled so that some of it is gone above. `within` holds a part
 * that is drawn anew as it loads, so the one on screen is the one measured.
 */
export function useMoreBelow(
  find: () => Element | null,
  within?: RefObject<Element | null>,
): { more: boolean; above: boolean } {
  const [more, setMore] = useState(false);
  const [above, setAbove] = useState(false);
  useEffect(() => {
    let node: Element | null = null;
    const measure = () => {
      setMore(node !== null && node.scrollTop + node.clientHeight < node.scrollHeight - 4);
      setAbove(node !== null && node.scrollTop > 1);
    };
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    const look = () => {
      const now = find();
      if (now !== node) {
        node?.removeEventListener("scroll", measure);
        node = now;
        node?.addEventListener("scroll", measure, { passive: true });
      }
      sizes?.disconnect();
      if (node) for (const each of [node, ...node.children]) sizes?.observe(each);
      measure();
    };
    look();
    const parts =
      within?.current && typeof MutationObserver !== "undefined"
        ? new MutationObserver(look)
        : null;
    parts?.observe(within!.current!, { childList: true, subtree: true });
    return () => {
      parts?.disconnect();
      sizes?.disconnect();
      node?.removeEventListener("scroll", measure);
    };
  }, [find, within]);
  return { more, above };
}
