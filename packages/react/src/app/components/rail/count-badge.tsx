import { cn } from "../../lib/utils";

/** How a count reads in a badge: past 99 it is 99+. */
export function countBadgeLabel(count: number): string {
  return count > 99 ? "99+" : String(count);
}

/**
 * The rail's attention badge, as the Inbox shows it: a count pill at the
 * row's end, or a dot when there is only something new. `corner` is the
 * collapsed rail's dot on the icon. Decorative: the row's own label says it.
 */
export function CountBadge({
  count,
  dot = false,
  corner = false,
  className,
}: {
  count: number;
  dot?: boolean | undefined;
  corner?: boolean | undefined;
  className?: string | undefined;
}) {
  if (count <= 0 && !dot) return null;
  if (corner)
    return (
      <span
        aria-hidden="true"
        className={cn(
          "absolute right-1 top-1 size-2 rounded-full bg-og-status-waiting ring-2 ring-og-surface-1",
          className,
        )}
      />
    );
  if (count <= 0)
    return (
      <span
        aria-hidden="true"
        data-count-badge="dot"
        className={cn("ml-auto size-2 shrink-0 rounded-full bg-og-status-waiting", className)}
      />
    );
  return (
    <span
      aria-hidden="true"
      data-count-badge="count"
      className={cn(
        "ml-auto min-w-5 shrink-0 rounded-full bg-og-status-waiting/15 px-1.5 text-center text-xs font-medium leading-5 tabular-nums text-og-fg",
        className,
      )}
    >
      {countBadgeLabel(count)}
    </span>
  );
}

/** A row's accessible name with its badge, as the Inbox entry says it. */
export function countBadgeAriaLabel(label: string, count: number, dot: boolean): string {
  if (count > 0) return `${label}, ${countBadgeLabel(count)} waiting`;
  return dot ? `${label}, new changes` : label;
}
