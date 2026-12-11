import { cn } from "../lib/cn";

/**
 * The filled segmented look for a switch that must keep other semantics (a
 * `tablist` that swaps panels): the same track, and the same raised option as
 * `SegmentedControl`, so both read as one control. Kept apart from the control
 * so eager chrome can use the look without loading its primitives.
 */
export const segmentedTrackClassName = "gap-0.5 rounded-[10px] bg-surface-2 p-0.75";

export function segmentedOptionClassName(active: boolean): string {
  return cn(
    "rounded-sm font-medium transition-colors duration-[120ms] ease-out",
    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand/55",
    active
      ? "bg-surface text-fg shadow-og-sm ring-1 ring-border dark:bg-surface-3"
      : "text-fg-muted hover:text-fg",
  );
}
