import { ArchiveIcon, PinIcon } from "lucide-react";
import { memo, type ReactNode, useCallback, useRef } from "react";
import { Button } from "../../../ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../../ui/tooltip";

/**
 * Where a sidebar row's quick actions sit: over the row's last metadata slots
 * (time and status), which RailTrailingMetadata hides while the row is hovered
 * or holds focus, so the title column never moves. Touch keeps the row's
 * overflow menu instead.
 */
export const RAIL_ROW_QUICK_ACTIONS_CLASS =
  "absolute right-1 top-1/2 z-10 flex -translate-y-1/2 items-center rounded-og-md opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:hidden [&>button]:w-6 [&>button:last-child]:w-10";

/** The overflow trigger touch and other coarse pointers get in its place. */
export const RAIL_ROW_OVERFLOW_TRIGGER_CLASS =
  "absolute right-0 top-1/2 z-10 hidden size-11 -translate-y-1/2 bg-og-surface-2 text-og-fg-subtle hover:text-og-fg pointer-coarse:inline-flex";

// One element each, so a button given one can skip rendering with its row.
export const PIN_QUICK_ACTION_ICON = <PinIcon className="size-3.5" />;
export const UNPIN_QUICK_ACTION_ICON = <PinIcon className="size-3.5 fill-current" />;
export const ARCHIVE_QUICK_ACTION_ICON = <ArchiveIcon className="size-3.5" />;

type QuickActionData = { [attribute: `data-${string}`]: string | undefined };

/** One icon button in a row's quick actions, named and with a tooltip. */
export function RailRowQuickAction({
  onActivate,
  ...button
}: {
  /** The accessible name. A toggle names its next action ("Unpin"), so it
   * carries no aria-pressed, which would announce the state twice. */
  label: string;
  /** The visible tooltip; the label when omitted. */
  tooltip?: string | undefined;
  onActivate: () => void;
  /** The icon: one of the elements above, or the button re-renders with its row. */
  children: ReactNode;
} & QuickActionData) {
  // Rows re-render whenever the list or the open chat changes, and the tooltip
  // is most of a row. The button keeps still and calls the newest action.
  const latest = useRef(onActivate);
  latest.current = onActivate;
  const activate = useCallback(() => latest.current(), []);
  return <QuickActionButton {...button} onActivate={activate} />;
}

const QuickActionButton = /* @__PURE__ */ memo(function QuickActionButton({
  label,
  tooltip = label,
  onActivate,
  children,
  ...data
}: {
  label: string;
  tooltip?: string | undefined;
  onActivate: () => void;
  children: ReactNode;
} & QuickActionData) {
  return (
    // Its own provider so a row rendered outside the app shell still works.
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={label}
            {...data}
            onClick={(event) => {
              // The button sits inside the row; never also open the row.
              event.preventDefault();
              event.stopPropagation();
              onActivate();
            }}
            className="text-og-fg-subtle hover:text-og-fg"
          >
            {children}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">{tooltip}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
});
