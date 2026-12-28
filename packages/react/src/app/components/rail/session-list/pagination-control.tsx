import { ChevronsDownUpIcon } from "lucide-react";
import {
  type ComponentPropsWithoutRef,
  type ForwardRefExoticComponent,
  type ReactElement,
  type RefAttributes,
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../../../../ui/context-menu";
import type { SessionPaginationGroup } from "../../../lib/session-group-pagination";
import { cn } from "../../../lib/utils";

export type SessionGroupPaginationProps = {
  group: SessionPaginationGroup;
  hasMore: boolean;
  loading: boolean;
  failed: boolean;
  isCurrent: () => boolean;
  revealCount?: number | undefined;
  onLoadMore: (group: SessionPaginationGroup) => Promise<boolean | void>;
  /** Collapses a window the person expanded back to its first rows. */
  onShowLess?: (() => void) | undefined;
};

export function SessionGroupPaginationControl(
  props: SessionGroupPaginationProps & {
    className?: string | undefined;
    fallbackFocusId?: string | undefined;
  },
) {
  const {
    failed,
    fallbackFocusId,
    group,
    hasMore,
    isCurrent,
    loading,
    onLoadMore,
    onShowLess,
    revealCount,
  } = props;
  const buttonRef = useRef<HTMLButtonElement>(null);
  const groupRef = useRef(group);
  groupRef.current = group;
  const focusAttempt = useRef(0);
  const pendingFocus = useRef<{
    attempt: number;
    exhausted?: boolean | undefined;
    restore?: (() => void) | undefined;
    cancel: () => void;
  } | null>(null);
  useLayoutEffect(() => {
    if (!loading && hasMore) pendingFocus.current?.restore?.();
  }, [loading, hasMore]);
  useEffect(
    () => () => {
      // Removal can precede the promise's exhaustion result. Let that result
      // decide fallback; a settled surviving-control intent is abandoned here.
      if (pendingFocus.current?.exhausted === false) pendingFocus.current?.cancel();
    },
    [],
  );
  const loadWithFocus = useCallback(async () => {
    pendingFocus.current?.cancel();
    const button = buttonRef.current;
    const root = button?.closest<HTMLElement>("[data-sessionpin-session-list]") ?? null;
    const shouldRestoreFocus = document.activeElement === button;
    const requestedGroup = groupRef.current;
    const attempt = ++focusAttempt.current;
    let focusMoved = false;
    let cancelled = false;
    const observeFocus = (event: FocusEvent) => {
      if (event.target !== button && event.target !== document.body) focusMoved = true;
    };
    const cancel = () => {
      cancelled = true;
      document.removeEventListener("focusin", observeFocus, true);
      if (pendingFocus.current?.attempt === attempt) pendingFocus.current = null;
    };
    if (shouldRestoreFocus) {
      pendingFocus.current = { attempt, cancel };
      document.addEventListener("focusin", observeFocus, true);
    }
    let restoreScheduled = false;
    try {
      const exhausted = await onLoadMore(requestedGroup);
      if (!shouldRestoreFocus || !root || cancelled || exhausted === undefined) return;
      const restore = () => {
        if (cancelled) return;
        if (
          focusMoved ||
          focusAttempt.current !== attempt ||
          !isCurrent() ||
          groupRef.current.key !== requestedGroup.key ||
          !root.isConnected
        ) {
          cancel();
          return;
        }
        if (
          document.activeElement &&
          document.activeElement !== document.body &&
          document.activeElement !== button
        ) {
          cancel();
          return;
        }
        if (!exhausted) {
          if (
            !button ||
            buttonRef.current !== button ||
            !button.isConnected ||
            !root.contains(button)
          ) {
            cancel();
            return;
          }
          // The promise can settle before React commits disabled={false}.
          // Keep this intent for that commit instead of dropping focus to BODY.
          if (button.disabled) return;
          cancel();
          button.focus({ preventScroll: true });
          return;
        }
        cancel();
        const labelledFallback = fallbackFocusId ? document.getElementById(fallbackFocusId) : null;
        const fallback =
          labelledFallback && root.contains(labelledFallback)
            ? labelledFallback
            : (root.querySelector<HTMLElement>("a[data-session-row]") ?? root);
        fallback.focus();
      };
      pendingFocus.current = { attempt, exhausted, restore, cancel };
      restoreScheduled = true;
      requestAnimationFrame(restore);
    } finally {
      if (!restoreScheduled) cancel();
    }
  }, [onLoadMore, fallbackFocusId, isCurrent]);
  const isActiveGroup = group.kind === "activity" && group.group === "active";

  const action = loading ? "Loading" : failed ? "Retry" : "Load";
  // A fully shown group has no control; its header still offers Show less.
  if (!hasMore && !loading && !failed) return null;
  return (
    <div className={cn("px-2 py-1 text-center", props.className)}>
      <ShowLessContextMenu onShowLess={onShowLess} disabled={loading}>
        <button
          ref={buttonRef}
          type="button"
          disabled={loading || !hasMore}
          data-show-more-for={fallbackFocusId}
          aria-label={
            revealCount !== undefined
              ? loading
                ? `Loading sessions in ${group.label}`
                : failed
                  ? `Retry sessions in ${group.label}`
                  : `Show ${revealCount} more sessions in ${group.label}`
              : `${action} older sessions in ${group.label}`
          }
          onClick={() => void loadWithFocus()}
          className="min-h-8 rounded-og-md px-2 text-xs font-normal text-og-fg-muted hover:bg-og-hover hover:text-og-fg disabled:opacity-60 pointer-coarse:min-h-11"
        >
          {revealCount !== undefined
            ? loading
              ? "Loading…"
              : failed
                ? "Retry"
                : `Show ${revealCount} more`
            : isActiveGroup
              ? loading
                ? "Checking older active sessions…"
                : `${action} older active sessions`
              : loading
                ? "Loading older…"
                : failed
                  ? "Retry older"
                  : group.kind === "creatorDiscovery"
                    ? "Show more creators"
                    : group.kind === "results"
                      ? "Load older sessions"
                      : "Load older"}
        </button>
      </ShowLessContextMenu>
      {failed ? (
        <p role="status" className="mt-1 text-og-2xs text-og-status-failed">
          Older sessions in this group didn&apos;t load.
        </p>
      ) : null}
    </div>
  );
}

type ShowLessContextMenuProps = Omit<
  ComponentPropsWithoutRef<typeof ContextMenuTrigger>,
  "asChild" | "disabled" | "children"
> & {
  onShowLess?: (() => void) | undefined;
  // A Show more still loading would reopen the window this collapses.
  disabled?: boolean | undefined;
  children: ReactElement;
};

/**
 * Show less lives in a context menu (right-click, control-click or a touch
 * long-press) on a group's Show more control and header, so the list keeps a
 * single visible control. The menu is offered only when collapsing hides rows.
 * Props and ref from an outer `asChild` trigger (a tooltip) reach the child.
 */
export const ShowLessContextMenu: ForwardRefExoticComponent<
  ShowLessContextMenuProps & RefAttributes<HTMLElement>
> = /* @__PURE__ */ forwardRef<HTMLElement, ShowLessContextMenuProps>(function ShowLessContextMenu(
  { onShowLess, disabled, children, ...triggerProps },
  ref,
) {
  return (
    <ContextMenu>
      <ContextMenuTrigger
        {...triggerProps}
        ref={ref}
        asChild
        disabled={!onShowLess || Boolean(disabled)}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onShowLess?.()}>
          <ChevronsDownUpIcon aria-hidden="true" />
          Show less
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
});

export function sessionGroupSectionId(label: string, sectionId?: string) {
  return `session-group-${sectionId ?? label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

/** After Show less, keep the reader at the group whose rows just shrank. */
export function revealSessionGroupControl(sectionId: string) {
  requestAnimationFrame(() => {
    const target =
      document.querySelector<HTMLElement>(`[data-show-more-for="${CSS.escape(sectionId)}"]`) ??
      document.getElementById(sectionId);
    target?.scrollIntoView?.({ block: "nearest" });
  });
}
