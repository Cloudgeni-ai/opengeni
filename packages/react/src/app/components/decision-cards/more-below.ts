import { useEffect, useState } from "react";

/** Whether this scrolling part has more below its fold. */
export function useMoreBelow(find: () => Element | null): boolean {
  const [more, setMore] = useState(false);
  useEffect(() => {
    const node = find();
    if (!node) return;
    const measure = () => setMore(node.scrollTop + node.clientHeight < node.scrollHeight - 4);
    measure();
    node.addEventListener("scroll", measure, { passive: true });
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    watch?.observe(node);
    for (const child of node.children) watch?.observe(child);
    return () => {
      watch?.disconnect();
      node.removeEventListener("scroll", measure);
    };
  }, [find]);
  return more;
}
