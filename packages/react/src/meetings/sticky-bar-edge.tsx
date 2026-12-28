import type { ReactNode } from "react";

import { cn } from "../lib/cn";

/**
 * A sticky bar stops at its scroll container's padding. A host page that pads
 * its scroller (room for its own floating button, say) would show the page
 * scrolling past in the strip between the bar and the window's edge. These two
 * paint the page background over that strip, as if the bar reached the edge,
 * and over nothing else.
 *
 * What scrolls past a bar pinned at the bottom is the rest of the bar's own
 * column; whatever follows the column (a side column stacked under it on a
 * narrow page) must stay visible, however far the bar is from the window's
 * edge. So the cover reaches outward without limit and the column clips it.
 * The bar is the last thing in its column (the first, for `edge="top"`): in its
 * own place it touches the column's end and nothing is covered, and pinned, the
 * cover ends exactly where the column does. The browser lays this out along
 * with the scroll, so there is no pinned state to measure and to get out of
 * date when content changes size.
 */
export function StickyBarColumn({
  className,
  children,
}: {
  className?: string | undefined;
  children: ReactNode;
}) {
  // `clip`, not `hidden`: it makes no scroll container, so the bar still
  // sticks to the page's. Sideways nothing is clipped.
  return (
    <div data-og-sticky-column="" className={cn("min-w-0 overflow-y-clip", className)}>
      {children}
    </div>
  );
}

/**
 * The cover. Render it inside the sticky bar (which is positioned), with the
 * bar first or last in a {@link StickyBarColumn}; without the column it would
 * hide what comes after the bar. It is a clipped shadow, so it adds no scroll
 * length and catches no clicks.
 */
export function StickyBarEdge({ edge }: { edge: "top" | "bottom" }) {
  const down = edge === "bottom";
  return (
    <span
      aria-hidden
      data-og-sticky-edge={edge}
      className="pointer-events-none absolute inset-0"
      style={{
        boxShadow: `0 ${down ? "" : "-"}50vh 0 50vh var(--og-color-bg)`,
        clipPath: down ? "inset(0 0 -100vh 0)" : "inset(-100vh 0 0 0)",
      }}
    />
  );
}
