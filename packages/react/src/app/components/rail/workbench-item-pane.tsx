// A pane of the workbench other than the page's (lib/workbench.tsx): a chat
// or an app of its own. A chat pane is the regular chat route in its panel
// placement, with the same header as the page's chat, without the session
// panel there's no room for, and it keeps its own requests (Find, the
// composer's focus) to itself. An app pane is the app's page, off the route.
import { lazy, Suspense, useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { SetStateAction } from "react";

import { Skeleton } from "../../../ui/skeleton";
import { createSessionEventFeedStore, useOptionalAppContext } from "../../app-context";
import { readChatDirectory, useChatDirectoryVersion } from "../../lib/actions/chat-directory";
import { pageBesideAt, ScopedPage, usePage, useRouterState } from "../../lib/navigation";
import { SessionUiFeaturesOff } from "../../lib/session-ui-features";
import { PaneUiEvents } from "../../lib/pane-ui-events";
import {
  rememberSideReturn,
  routeItemOf,
  type PaneItem,
  type Workbench,
} from "../../lib/workbench";
import { appHref, appItem, withAppPage } from "../../lib/workbench-layout";
import type { Session } from "../../types";
import { PANE_TITLE_CLASS, PaneTitleHeader } from "./pane-title-header";
import { ChatPaneHeader } from "./session-route-header";

const SessionRoute = lazy(() =>
  import("../../routes/session").then((module) => ({ default: module.SessionRoute })),
);
const AppPage = lazy(() =>
  import("../../routes/app-page-view").then((module) => ({ default: module.AppPage })),
);

export default function WorkbenchItemPane({
  paneId,
  item,
  workbench,
}: {
  paneId: string;
  item: PaneItem;
  workbench: Workbench;
}) {
  return (
    <PaneUiEvents pane={paneId} focusedPane={workbench.focusedPaneRef}>
      {item.kind === "chat" ? (
        <ChatPane paneId={paneId} sessionId={item.sessionId} workbench={workbench} />
      ) : (
        <AppPane paneId={paneId} appId={item.appId} href={item.href} workbench={workbench} />
      )}
    </PaneUiEvents>
  );
}

function AppPane({
  paneId,
  appId,
  href,
  workbench,
}: {
  paneId: string;
  appId: string;
  href: string | undefined;
  workbench: Workbench;
}) {
  // The pane follows the app's own moves, without touching the page's
  // address: kept for next time, and what a drop onto it compares against.
  const change = workbench.change;
  const onPaneLocationChange = useCallback(
    (next: string) => {
      // An address the pane can't keep (too long, say) leaves it at its
      // last page rather than sending the app back to its root.
      if (next !== "/" && !appHref(next)) return;
      change((whole) => withAppPage(whole, paneId, appItem(appId, next)), { whole: true });
    },
    [appId, change, paneId],
  );
  return (
    <Suspense fallback={<PaneLoading />}>
      {/* Keyed by app: another app dropped here starts fresh (its chat
          closed), while moving the pane keeps the same element. */}
      <AppPage
        key={appId}
        workspaceId={workbench.workspaceId}
        appId={appId}
        siteHref={href ?? "/"}
        active={false}
        inPane
        onPaneLocationChange={onPaneLocationChange}
      />
    </Suspense>
  );
}

function ChatPane({
  paneId,
  sessionId,
  workbench,
}: {
  paneId: string;
  sessionId: string;
  workbench: Workbench;
}) {
  const workspaceId = workbench.workspaceId;
  // The chat's events, shared by its route and its header (who can see it
  // follows a change made elsewhere, as in the page's header).
  const [eventFeed] = useState(createSessionEventFeedStore);
  const feed = useSyncExternalStore(
    eventFeed.subscribe,
    eventFeed.getSnapshot,
    eventFeed.getSnapshot,
  );
  const events = feed && feed.sessionId === sessionId ? feed.events : NO_EVENTS;
  const setPaneSession = workbench.setPaneSession;
  const setSession = useCallback(
    (action: SetStateAction<Session | null>) => setPaneSession(paneId, action),
    [paneId, setPaneSession],
  );
  const stored = workbench.paneSessions[paneId];
  const live = stored && stored.id === sessionId ? (stored as Session) : null;
  // The chat starts its sign-ins from, and comes back to, its own address;
  // coming back, what the page showed returns beside it.
  const page = usePage();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const pageAt = useRouterState({
    select: (state) => {
      const at = (state.location.search as Record<string, unknown> | undefined)?.at;
      return typeof at === "string" ? at : undefined;
    },
  });
  const pageItem = routeItemOf(pathname, pageAt);
  const pageKey = pageItem ? JSON.stringify(pageItem) : null;
  const panePage = useMemo(
    () =>
      pageBesideAt(
        page,
        `/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}`,
        () => {
          if (pageKey)
            rememberSideReturn({
              workspaceId,
              page: JSON.parse(pageKey) as PaneItem,
              sideChatId: sessionId,
            });
        },
      ),
    [page, pageKey, workspaceId, sessionId],
  );
  return (
    <SessionUiFeaturesOff features={["dock"]}>
      {live ? (
        <ChatPaneHeader session={live} events={events} setSession={setSession} />
      ) : (
        <PaneHeaderPlaceholder workspaceId={workspaceId} sessionId={sessionId} />
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        <ScopedPage page={panePage}>
          <Suspense fallback={<PaneLoading />}>
            <SessionRoute
              key={`${workspaceId}:${sessionId}`}
              workspaceId={workspaceId}
              sessionId={sessionId}
              placement="panel"
              followOwnSend={false}
              onSessionChange={setSession}
              eventFeed={eventFeed}
            />
          </Suspense>
        </ScopedPage>
      </div>
    </SessionUiFeaturesOff>
  );
}

const NO_EVENTS: never[] = [];

/**
 * The header's shape while the chat loads: the name the app already knows
 * and close, so the pane doesn't jump when the full header arrives.
 */
function PaneHeaderPlaceholder({
  workspaceId,
  sessionId,
}: {
  workspaceId: string;
  sessionId: string;
}) {
  const app = useOptionalAppContext();
  const subjectId = app?.accessContext.subjectId ?? "";
  useChatDirectoryVersion(subjectId);
  const title = subjectId
    ? (readChatDirectory(subjectId, workspaceId).rows.get(sessionId)?.title ?? null)
    : null;
  return (
    <PaneTitleHeader>
      {title ? (
        <span className={PANE_TITLE_CLASS}>{title}</span>
      ) : (
        <Skeleton className="h-3.5 w-40" aria-label="Loading chat" />
      )}
    </PaneTitleHeader>
  );
}

function PaneLoading() {
  return (
    <div className="flex flex-col gap-3 px-4 py-4" aria-busy="true">
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="h-16 w-full rounded-lg" />
      <span className="sr-only" role="status">
        Loading
      </span>
    </div>
  );
}
