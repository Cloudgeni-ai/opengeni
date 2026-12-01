/**
 * Smooth content swaps for toggles, tabs and filters that load a new list
 * (All/Yours, Active/Archived, a filter): the old list stays, dimmed, until
 * the new one is ready, then the new one fades in. No blank skeleton flash
 * between two lists, and nothing moves with prefers-reduced-motion.
 */
import { useEffect, useState, type ReactNode } from "react";

import { cn } from "../lib/cn";
import { inertProps } from "../lib/inert";

/**
 * How long a load may take before it shows anything (a skeleton, or dimmed
 * old content). Most reads finish sooner, so they never blink.
 */
export const LOADING_SHOW_DELAY_MS = 250;

/**
 * True once `active` has stayed true for `delayMs`; false again as soon as it
 * ends. For loading indicators that should not flash on fast loads.
 */
export function useDelayedFlag(active: boolean, delayMs = LOADING_SHOW_DELAY_MS): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setShown(true), delayMs);
    return () => {
      clearTimeout(timer);
      setShown(false);
    };
  }, [active, delayMs]);
  return active && shown;
}

/**
 * Renders `children` (a skeleton) only once it has been needed for `delayMs`.
 * Placeholders inside (`animate-og-skeleton`) then show at once, so the delay
 * applies once, not twice. The children sit in a `display: contents` div:
 * lay them out with flex or grid gaps rather than `space-*`/`divide-*` on
 * the parent, and don't render it directly inside a list element.
 */
export function DelayedSkeleton({
  delayMs = LOADING_SHOW_DELAY_MS,
  children,
}: {
  delayMs?: number | undefined;
  children: ReactNode;
}) {
  const shown = useDelayedFlag(true, delayMs);
  return shown ? (
    <div data-og-delayed-skeleton="" className="contents">
      {children}
    </div>
  ) : null;
}

/**
 * The body of a list or panel whose data loads, for every view a filter, tab,
 * period or scope selects:
 *
 * - `error` (when set) wins.
 * - Nothing known yet (`pending`): nothing at first, then `skeleton` after a
 *   short delay, so a fast load never blinks.
 * - `stale` (an earlier view's data stands in while this view's loads): the
 *   old content stays in place, inert, and dims only if the load is slow. An
 *   empty earlier view is never shown as this view's empty state: it waits
 *   like a first load.
 * - `empty` (set only when the data is known and empty) renders as is.
 */
export function LoadState({
  error,
  pending,
  stale = false,
  empty,
  skeleton,
  className,
  children,
}: {
  error?: ReactNode;
  pending: boolean;
  stale?: boolean | undefined;
  empty?: ReactNode;
  skeleton: ReactNode;
  className?: string | undefined;
  children?: ReactNode;
}) {
  const dim = useDelayedFlag(stale);
  if (error) return <>{error}</>;
  const isEmpty = empty !== undefined && empty !== null && empty !== false;
  if (pending || (stale && isEmpty)) return <DelayedSkeleton>{skeleton}</DelayedSkeleton>;
  if (isEmpty) return <>{empty}</>;
  return (
    <div
      data-load-state=""
      data-stale={stale ? "" : undefined}
      aria-busy={stale || undefined}
      {...inertProps(stale)}
      className={cn(
        "min-w-0 transition-opacity duration-150 motion-reduce:transition-none",
        stale && "pointer-events-none",
        dim && "opacity-60",
        className,
      )}
    >
      {children}
    </div>
  );
}

export type HeldValue<T> = {
  /** The value to show: the current one, or while it loads the last one shown. */
  value: T | undefined;
  /** The key the shown value belongs to (for headings and empty states). */
  key: string;
  /** True while an older value stands in for one still loading. */
  stale: boolean;
};

/**
 * Keeps the last loaded value while the value for a new `key` loads
 * (`value` is `undefined` while loading). Before anything has loaded, it
 * returns `undefined`, so the first load still shows its skeleton. A new
 * `scope` (another workspace, agent or app) drops the held value: only a
 * toggle within one scope keeps the old list.
 *
 * Pass a stable `value` (state or a memoized result): it is compared by
 * identity, so a value rebuilt on every render never settles.
 */
export function useHeldWhileLoading<T>(
  value: T | undefined,
  key: string,
  scope = "",
): HeldValue<T> {
  const [held, setHeld] = useState<{ value: T; key: string; scope: string } | null>(null);
  if (
    value !== undefined &&
    (held === null || held.value !== value || held.key !== key || held.scope !== scope)
  ) {
    setHeld({ value, key, scope });
  }
  if (value !== undefined) return { value, key, stale: false };
  if (held && held.scope === scope) return { value: held.value, key: held.key, stale: true };
  return { value: undefined, key, stale: false };
}

/**
 * Wraps content that a toggle swaps. While `stale`, the old content dims, is
 * marked busy and is inert (no pointer, focus or keyboard action); when
 * `swapKey` changes, the new content fades in.
 */
export function ContentSwap({
  swapKey,
  stale = false,
  className,
  children,
}: {
  swapKey: string;
  stale?: boolean | undefined;
  className?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div
      data-content-swap=""
      data-stale={stale ? "" : undefined}
      aria-busy={stale || undefined}
      {...inertProps(stale)}
      className={cn(
        "min-w-0 transition-opacity duration-150 motion-reduce:transition-none",
        stale && "pointer-events-none opacity-60",
        className,
      )}
    >
      <div
        key={swapKey}
        className="min-w-0 animate-in fade-in-0 duration-200 motion-reduce:animate-none"
      >
        {children}
      </div>
    </div>
  );
}
