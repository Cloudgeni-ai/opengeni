import { MessagesSquareIcon, PlusIcon, SearchIcon } from "lucide-react";
import { useMemo } from "react";
import { useWorkspaceSessions } from "../../../../hooks/use-workspace-sessions";
import { useOpenGeni } from "../../../../session-context";
import { Button } from "../../../../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../../ui/tooltip";
import { useActionShortcut } from "../../../lib/actions/actions-provider";
import { requestCommandMenu } from "../../../lib/actions/events";
import { t } from "../../../lib/console-text";
import { filterNeedsYou } from "../../../lib/needs-you";
import { type SessionTreeNode, groupSessionsForRail } from "../../../lib/sessions-group";
import { useUiEventTarget } from "../../../lib/ui-events";
import { useSessionListHintRefresh } from "../../../lib/use-session-list-hint-refresh";
import { cn } from "../../../lib/utils";
import { TooltipWithKeys } from "../../command-menu/keycaps";
import { useRail } from "../rail-context";
import { NewSessionLink } from "./open-to-side";

/** Where the list's rows are: the list, then the Apps section when it shows. */
export function sessionRowRoots(list: HTMLElement | null, apps: HTMLElement | null): HTMLElement[] {
  return [list, apps].filter((root): root is HTMLElement => root !== null);
}

/** How many apps the Apps section shows before Show more. */
export const APPS_SECTION_ROWS = 5;

/** An app row with a chat that needs the person, for the Apps section's Needs you. */
export function appNeedsYou(node: SessionTreeNode): boolean {
  return filterNeedsYou([node.session]).length > 0 || node.children.some(appNeedsYou);
}

export function EmptySessions({ archived = false }: { archived?: boolean | undefined }) {
  return (
    <div className="mt-2 grid gap-2 rounded-og-lg border border-dashed border-og-border px-3 py-4 text-center">
      <p className="text-xs text-og-fg-muted">
        {archived ? "No archived sessions" : "No sessions yet"}
      </p>
      {!archived ? (
        <Button asChild size="sm" className="mx-auto">
          <NewSessionLink>
            <PlusIcon className="size-3.5" />
            Start your first session
          </NewSessionLink>
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Collapsed-rail stand-in for the list: a Sessions icon carrying a count badge
 * of running sessions; clicking expands the rail to reveal the full list.
 */
export function CollapsedSessionsButton() {
  const windowEvents = useUiEventTarget("window");
  const searchShortcut = useActionShortcut("commandMenu.open");
  const rail = useRail();
  const { workspaceSessionListEvent } = useOpenGeni();
  const hintsAvailable =
    workspaceSessionListEvent?.workspaceId === rail.workspaceId &&
    workspaceSessionListEvent.available;
  const { sessions, loading, error, refresh } = useWorkspaceSessions({
    projection: "summary",
    limit: 50,
    pollIntervalMs: hintsAvailable ? undefined : 15_000,
  });
  useSessionListHintRefresh(refresh, error);
  const runningCount = useMemo(() => groupSessionsForRail(t, sessions).running.length, [sessions]);
  // The collapsed rail can't render the expanded list's loading/error copy, so
  // it mirrors those states: a failed load shows a failed-tone marker + tooltip
  // (expanding reveals the retry), a first load shows a gentle pulse.
  const failed = Boolean(error) && sessions.length === 0;
  const firstLoad = loading && sessions.length === 0;
  const tooltip = failed ? "Session history is unavailable" : "Sessions";
  return (
    <div className="flex flex-1 flex-col items-center gap-1 px-2 pt-1">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Search sessions"
            aria-keyshortcuts={searchShortcut?.ariaKeys}
            onClick={() => requestCommandMenu(windowEvents)}
            className="text-og-fg-label hover:text-og-fg"
          >
            <SearchIcon className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">
          <TooltipWithKeys label="Search sessions" shortcut={searchShortcut} />
        </TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={
              failed
                ? "Sessions (history unavailable)"
                : `Sessions${runningCount > 0 ? ` (${runningCount} running)` : ""}`
            }
            onClick={() => rail.setCollapsed(false)}
            className="relative text-og-fg-label hover:text-og-fg"
          >
            <MessagesSquareIcon
              className={cn("size-4", firstLoad && "motion-safe:animate-og-tw-pulse")}
            />
            {failed ? (
              <span className="absolute -right-0.5 -top-0.5 flex size-2 rounded-full bg-og-status-failed" />
            ) : runningCount > 0 ? (
              <span className="absolute -right-0.5 -top-0.5 flex min-w-3.5 items-center justify-center rounded-full bg-og-accent-deep px-1 text-og-2xs font-semibold leading-tight text-og-accent-fg">
                {runningCount}
              </span>
            ) : null}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">{tooltip}</TooltipContent>
      </Tooltip>
    </div>
  );
}

export function SessionListSkeleton() {
  const skeletonRows = [
    "session-skeleton-1",
    "session-skeleton-2",
    "session-skeleton-3",
    "session-skeleton-4",
    "session-skeleton-5",
  ];
  return (
    <div className="grid gap-1 px-1 pt-2">
      {skeletonRows.map((rowKey) => (
        <div key={rowKey} className="flex h-8 items-center gap-2 px-1">
          <span className="size-1.5 shrink-0 rounded-full bg-og-surface-3" />
          <span className="h-3 flex-1 animate-og-tw-pulse rounded-og-md bg-og-surface-2" />
        </div>
      ))}
    </div>
  );
}
