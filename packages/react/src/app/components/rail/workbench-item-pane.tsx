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
import { paneDragProps, usePaneChrome } from "../../lib/workbench-pane";
import type { Session } from "../../types";
import { PaneCloseButton } from "./pane-close-button";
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
        <Suspense fallback={<PaneLoading />}>
          <AppPage
            workspaceId={workbench.workspaceId}
            appId={item.appId}
            siteHref="/"
            active={false}
            inPane
          />
        </Suspense>
      )}
    </PaneUiEvents>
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
  const pageItem = routeItemOf(pathname);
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
  const chrome = usePaneChrome();
  return (
    <header
      {...paneDragProps(chrome)}
      className="flex min-h-14 shrink-0 items-center gap-1 border-b border-border bg-canvas/80 px-[clamp(0.5rem,2.5vw,1.25rem)] pt-1.5 pb-1"
    >
      <h2 className="flex min-w-0 flex-1 items-center">
        {title ? (
          <span className="min-w-0 truncate text-[15px] leading-6 font-semibold tracking-[-0.01em] text-fg transition-opacity group-data-[pane-unfocused]/pane:opacity-55">
            {title}
          </span>
        ) : (
          <Skeleton className="h-3.5 w-40" aria-label="Loading chat" />
        )}
      </h2>
      {chrome ? <PaneCloseButton onClose={chrome.close} /> : null}
    </header>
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
