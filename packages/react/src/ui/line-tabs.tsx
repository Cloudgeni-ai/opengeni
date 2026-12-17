import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  forwardRef,
  type ComponentRef,
  type ComponentPropsWithoutRef,
} from "react";
import { cva } from "class-variance-authority";
import { Slot, Tabs as TabsPrimitive } from "radix-ui";

import { cn } from "../lib/cn";
import { useMergedRefs } from "../lib/refs";

/**
 * Page tabs: the Capabilities tab row as a reusable primitive.
 *
 * - `underline` (default): 44px, 14/500, 24px apart, muted until active, and a
 *   2px bar sitting on the row's 1px rule. Reads as places on a page.
 * - `pill`: filled pills on a ruled row. Reads as filters.
 *
 * `LineTabs*` wrap Radix Tabs for in-page panels (arrow keys move between
 * tabs). `LineTabsNav` + `LineTabsLink` render the same row as links for tabs
 * that are routes or URL state (`aria-current="page"`).
 *
 * The row never wraps: on narrow widths the tabs scroll sideways with a soft
 * fade on the clipped edge, the active tab is scrolled into view, and the
 * trailing slot (for example "+ Add") stays pinned right.
 */

export type LineTabsVariant = "underline" | "pill";
export type LineTabsCountTone = "neutral" | "attention";

const VariantContext = createContext<LineTabsVariant>("underline");

const barVariants = cva("flex min-w-0 items-center gap-4 border-b border-og-border", {
  variants: {
    variant: {
      underline: "",
      pill: "pb-3",
    },
  },
});

const scrollerVariants = cva(
  // The 4px padding (cancelled by the negative margin) keeps the 2px focus
  // outline and its 2px offset inside the scroll box, which clips both axes.
  "-m-1 flex min-w-0 flex-1 items-center overflow-x-auto overscroll-x-contain p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
  {
    variants: {
      variant: {
        underline: "gap-6",
        pill: "gap-2",
      },
    },
  },
);

export const lineTabVariants = cva(
  "group/line-tab relative inline-flex shrink-0 items-center gap-1.5 text-sm font-medium whitespace-nowrap transition-colors duration-[120ms] outline-hidden select-none disabled:pointer-events-none aria-disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        underline: [
          "h-11 px-0.5 text-og-fg-muted hover:text-og-fg data-[state=active]:text-og-fg",
          "disabled:text-og-fg-subtle aria-disabled:text-og-fg-subtle",
          "after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:rounded-full after:bg-og-fg after:opacity-0 after:transition-opacity after:duration-[120ms] data-[state=active]:after:opacity-100",
          "pointer-coarse:px-1",
        ],
        pill: [
          "h-8 rounded-full border border-og-border bg-og-surface-1 px-3 text-og-fg-muted hover:border-og-border-strong hover:bg-og-surface-2 hover:text-og-fg",
          "data-[state=active]:border-og-border-strong data-[state=active]:bg-og-selection data-[state=active]:text-og-fg",
          "disabled:text-og-fg-subtle aria-disabled:text-og-fg-subtle pointer-coarse:h-11 pointer-coarse:px-4",
        ],
      },
    },
    defaultVariants: { variant: "underline" },
  },
);

const countVariants = cva(
  "inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full px-1.5 text-og-2xs font-medium tabular-nums",
  {
    variants: {
      variant: {
        underline: "",
        pill: "",
      },
      tone: {
        neutral: "",
        attention: "bg-og-status-waiting/12 text-og-status-waiting",
      },
    },
    compoundVariants: [
      {
        variant: "underline",
        tone: "neutral",
        className:
          "bg-og-surface-2 text-og-fg-muted group-data-[state=active]/line-tab:bg-og-surface-3 group-data-[state=active]/line-tab:text-og-fg",
      },
      {
        variant: "pill",
        tone: "neutral",
        className:
          "bg-og-surface-2 text-og-fg-muted group-data-[state=active]/line-tab:bg-og-bg/20 group-data-[state=active]/line-tab:text-og-bg",
      },
      {
        variant: "pill",
        tone: "attention",
        className:
          "group-data-[state=active]/line-tab:bg-og-bg/20 group-data-[state=active]/line-tab:text-og-bg",
      },
    ],
    defaultVariants: { variant: "underline", tone: "neutral" },
  },
);

/** The 11px count badge inside a tab: "Review 3". */
export function LineTabCount({
  count,
  tone = "neutral",
  label,
  className,
}: {
  count: ReactNode;
  tone?: LineTabsCountTone | undefined;
  /** Read instead of the bare number, for example "3 waiting for review". */
  label?: string | undefined;
  className?: string | undefined;
}) {
  const variant = useContext(VariantContext);
  return (
    <>
      <span
        data-slot="line-tab-count"
        aria-hidden={label ? true : undefined}
        className={cn(countVariants({ variant, tone }), className)}
      >
        {count}
      </span>
      {label ? <span className="sr-only">, {label}</span> : null}
    </>
  );
}

/* ----------------------------------------------------------------------------
   Horizontal overflow: fade the clipped edge, keep the active tab in view.
   -------------------------------------------------------------------------- */

const FADE = "24px";

function useScrollEdges() {
  const ref = useRef<HTMLDivElement | null>(null);
  const [edges, setEdges] = useState({ start: false, end: false });

  const measure = useCallback(() => {
    const element = ref.current;
    if (!element) return;
    const max = element.scrollWidth - element.clientWidth;
    const start = element.scrollLeft > 1;
    const end = max - element.scrollLeft > 1;
    setEdges((current) =>
      current.start === start && current.end === end ? current : { start, end },
    );
  }, []);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    // Bring the active tab into view (on mount and whenever it changes, for
    // example from the URL), by scrolling the row only, never the page.
    const revealActive = () => {
      const active = element.querySelector<HTMLElement>(
        '[data-state="active"], [aria-current="page"]',
      );
      if (!active) return;
      const box = element.getBoundingClientRect();
      const rect = active.getBoundingClientRect();
      const left = rect.left - box.left + element.scrollLeft;
      const right = left + rect.width;
      if (right > element.scrollLeft + element.clientWidth) {
        element.scrollLeft = right - element.clientWidth + 24;
      } else if (left < element.scrollLeft) {
        element.scrollLeft = Math.max(0, left - 24);
      }
    };
    revealActive();
    measure();
    element.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    const activeObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver((records) => {
            const activated = records.some(
              (record) =>
                record.target instanceof HTMLElement &&
                (record.target.dataset.state === "active" ||
                  record.target.getAttribute("aria-current") === "page"),
            );
            if (activated) revealActive();
          });
    activeObserver?.observe(element, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state", "aria-current"],
    });
    return () => {
      element.removeEventListener("scroll", measure);
      observer?.disconnect();
      activeObserver?.disconnect();
    };
  }, [measure]);

  let style: CSSProperties | undefined;
  if (edges.start || edges.end) {
    const mask = `linear-gradient(to right, ${edges.start ? `transparent, black ${FADE}` : "black"}, ${
      edges.end ? `black calc(100% - ${FADE}), transparent` : "black"
    })`;
    style = { maskImage: mask, WebkitMaskImage: mask };
  }

  return { ref, style, edges };
}

/* ----------------------------------------------------------------------------
   Radix-backed tabs (in-page panels).
   -------------------------------------------------------------------------- */

export const LineTabs = /* @__PURE__ */ forwardRef<
  ComponentRef<typeof TabsPrimitive.Root>,
  ComponentPropsWithoutRef<typeof TabsPrimitive.Root>
>(function LineTabs({ className, ...props }, ref) {
  return (
    <TabsPrimitive.Root
      data-slot="line-tabs"
      className={cn("flex min-w-0 flex-col", className)}
      ref={ref}
      {...props}
    />
  );
});

export interface LineTabsListProps extends ComponentPropsWithoutRef<typeof TabsPrimitive.List> {
  variant?: LineTabsVariant | undefined;
  /** Pinned to the right of the row, on the same rule: "+ Add". */
  trailing?: ReactNode | undefined;
  /** Classes for the outer row (the one with the rule). */
  barClassName?: string | undefined;
}

export const LineTabsList = /* @__PURE__ */ forwardRef<
  ComponentRef<typeof TabsPrimitive.List>,
  LineTabsListProps
>(function LineTabsList(
  { variant = "underline", trailing, className, barClassName, children, ...props },
  forwardedRef,
) {
  const { ref: scrollRef, style, edges } = useScrollEdges();
  const ref = useMergedRefs(scrollRef, forwardedRef);
  return (
    <VariantContext.Provider value={variant}>
      <div
        data-slot="line-tabs-bar"
        data-variant={variant}
        className={cn(barVariants({ variant }), barClassName)}
      >
        <TabsPrimitive.List
          ref={ref}
          data-slot="line-tabs-list"
          data-overflow-start={edges.start || undefined}
          data-overflow-end={edges.end || undefined}
          style={style}
          className={cn(scrollerVariants({ variant }), className)}
          {...props}
        >
          {children}
        </TabsPrimitive.List>
        {trailing ? (
          <div data-slot="line-tabs-trailing" className="flex shrink-0 items-center gap-2 py-1">
            {trailing}
          </div>
        ) : null}
      </div>
    </VariantContext.Provider>
  );
});

export interface LineTabsTriggerProps extends ComponentPropsWithoutRef<
  typeof TabsPrimitive.Trigger
> {
  /** Shown as an 11px badge after the label. */
  count?: ReactNode | undefined;
  countTone?: LineTabsCountTone | undefined;
  /** Read instead of the bare count. */
  countLabel?: string | undefined;
}

export const LineTabsTrigger = /* @__PURE__ */ forwardRef<
  ComponentRef<typeof TabsPrimitive.Trigger>,
  LineTabsTriggerProps
>(function LineTabsTrigger({ className, children, count, countTone, countLabel, ...props }, ref) {
  const variant = useContext(VariantContext);
  return (
    <TabsPrimitive.Trigger
      data-slot="line-tabs-trigger"
      className={cn(lineTabVariants({ variant }), className)}
      ref={ref}
      {...props}
    >
      {children}
      {count === undefined || count === null ? null : (
        <LineTabCount count={count} tone={countTone} label={countLabel} />
      )}
    </TabsPrimitive.Trigger>
  );
});

export const LineTabsContent = /* @__PURE__ */ forwardRef<
  ComponentRef<typeof TabsPrimitive.Content>,
  ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(function LineTabsContent({ className, ...props }, ref) {
  return (
    <TabsPrimitive.Content
      data-slot="line-tabs-content"
      className={cn("min-w-0 outline-hidden", className)}
      ref={ref}
      {...props}
    />
  );
});

/* ----------------------------------------------------------------------------
   Link tabs (routes and URL state).
   -------------------------------------------------------------------------- */

export interface LineTabsNavProps extends ComponentPropsWithoutRef<"nav"> {
  variant?: LineTabsVariant | undefined;
  trailing?: ReactNode | undefined;
  barClassName?: string | undefined;
}

export const LineTabsNav = /* @__PURE__ */ forwardRef<HTMLElement, LineTabsNavProps>(
  function LineTabsNav(
    { variant = "underline", trailing, className, barClassName, children, ...props },
    navRef,
  ) {
    const { ref, style, edges } = useScrollEdges();
    return (
      <VariantContext.Provider value={variant}>
        <nav ref={navRef} data-slot="line-tabs-nav" className={cn("min-w-0", className)} {...props}>
          <div
            data-slot="line-tabs-bar"
            data-variant={variant}
            className={cn(barVariants({ variant }), barClassName)}
          >
            <div
              ref={ref}
              role="list"
              data-slot="line-tabs-list"
              data-overflow-start={edges.start || undefined}
              data-overflow-end={edges.end || undefined}
              style={style}
              className={scrollerVariants({ variant })}
            >
              {children}
            </div>
            {trailing ? (
              <div data-slot="line-tabs-trailing" className="flex shrink-0 items-center gap-2 py-1">
                {trailing}
              </div>
            ) : null}
          </div>
        </nav>
      </VariantContext.Provider>
    );
  },
);

export interface LineTabsLinkProps extends ComponentPropsWithoutRef<"a"> {
  /** Render your router's link as the child (`<Link to="..." />`). */
  asChild?: boolean | undefined;
  active?: boolean | undefined;
  count?: ReactNode | undefined;
  countTone?: LineTabsCountTone | undefined;
  countLabel?: string | undefined;
}

export const LineTabsLink = /* @__PURE__ */ forwardRef<HTMLAnchorElement, LineTabsLinkProps>(
  function LineTabsLink(
    {
      asChild = false,
      active = false,
      count,
      countTone,
      countLabel,
      className,
      children,
      ...props
    },
    ref,
  ) {
    const variant = useContext(VariantContext);
    const Comp = asChild ? Slot.Root : "a";
    return (
      <div role="listitem" className="flex shrink-0">
        <Comp
          data-slot="line-tabs-link"
          data-state={active ? "active" : "inactive"}
          aria-current={active ? "page" : undefined}
          className={cn(lineTabVariants({ variant }), className)}
          ref={ref}
          {...props}
        >
          <Slot.Slottable>{children}</Slot.Slottable>
          {count === undefined || count === null ? null : (
            <LineTabCount count={count} tone={countTone} label={countLabel} />
          )}
        </Comp>
      </div>
    );
  },
);
