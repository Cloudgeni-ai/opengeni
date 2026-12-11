// The chat beside the page's chat (lib/workbench.tsx). Its header is as lean
// as the page's: the chat's name, who can see it, "…" and close. It is the regular chat route
// in its panel placement, without the session panel there's no room for, and
// it keeps its own requests (Find, the composer's focus) to itself.
import {
  ArrowLeftRightIcon,
  LinkIcon,
  MoreHorizontalIcon,
  SearchIcon,
  SquareArrowOutUpRightIcon,
  XIcon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import type { ChatSession } from "@opengeni/sdk";

import { sessionDisplayTitle } from "../../../session-list-model";
import { Button } from "../../../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "../../../ui/dropdown-menu";
import { ResizeHandle } from "../../../ui/resize-handle";
import { Skeleton } from "../../../ui/skeleton";
import {
  createSessionEventFeedStore,
  useOptionalAppContext,
  type SessionEventFeedStore,
} from "../../app-context";
import { useActionShortcut } from "../../lib/actions/actions-provider";
import { readChatDirectory, useChatDirectoryVersion } from "../../lib/actions/chat-directory";
import { useChatOperations } from "../../lib/actions/chat-operations";
import { RENAME_CURRENT_CHAT_EVENT } from "../../lib/actions/events";
import { requestConversationFind } from "../../lib/conversation-find-event";
import { pageBesideAt, ScopedPage, useNavigate, usePage } from "../../lib/navigation";
import { pageTargetOf } from "../../lib/pane-targets";
import { requestSessionComposerFocus } from "../../lib/session-focus";
import { useInlineRename } from "../../lib/session-rename";
import { SessionUiFeaturesOff } from "../../lib/session-ui-features";
import { PaneUiEvents } from "../../lib/pane-ui-events";
import { useUiEventTarget } from "../../lib/ui-events";
import { cn } from "../../lib/utils";
import { SessionAccessSlot } from "./session-access-slot";
import type { Session } from "../../types";
import { SessionTitleEditor } from "./session-header";
import {
  SIDE_PANE_DEFAULT_WIDTH,
  SIDE_PANE_MIN_WIDTH,
  rememberSideReturn,
  sidePaneWidth,
  type SideChat,
  type Workbench,
} from "../../lib/workbench";

const SessionRoute = lazy(() =>
  import("../../routes/session").then((module) => ({ default: module.SessionRoute })),
);

const WIDTH_VARIABLE = "--og-side-pane-width";

export default function SideChatPane({
  chat,
  workbench,
  maxWidth,
}: {
  chat: SideChat;
  workbench: Workbench;
  /** The widest the pane may be and still leave the page's chat its room. */
  maxWidth: number;
}) {
  const paneId = useId();
  const pane = useRef<HTMLElement>(null);
  // The chat's events, shared by its route and its header (who can see it
  // follows a change made elsewhere, as in the page's header).
  const [eventFeed] = useState(createSessionEventFeedStore);
  const swapped = workbench.layout.swapped;
  const upper = Math.max(SIDE_PANE_MIN_WIDTH, maxWidth);
  const width = sidePaneWidth(workbench.layout.width, maxWidth);
  const close = useCloseSide(workbench);
  // The chat beside starts its sign-ins from, and comes back to, its own address.
  const page = usePage();
  const pageChatId = useOptionalAppContext()?.session?.id ?? null;
  const sidePage = useMemo(
    () =>
      pageBesideAt(
        page,
        `/workspaces/${encodeURIComponent(chat.workspaceId)}/sessions/${encodeURIComponent(chat.sessionId)}`,
        // Coming back, the page's chat returns beside it.
        () => {
          if (pageChatId)
            rememberSideReturn({
              workspaceId: chat.workspaceId,
              pageChatId,
              sideChatId: chat.sessionId,
            });
        },
      ),
    [page, pageChatId, chat.workspaceId, chat.sessionId],
  );
  return (
    <aside
      ref={pane}
      id={paneId}
      aria-label="Chat beside"
      data-side-pane=""
      data-side-pane-swapped={swapped ? "" : undefined}
      data-pane-unfocused={workbench.focused === "side" ? undefined : ""}
      style={{ [WIDTH_VARIABLE]: `${width}px`, order: swapped ? 1 : 3 } as CSSProperties}
      className={cn(
        "group/pane relative flex min-h-0 w-(--og-side-pane-width) shrink-0 flex-col overflow-hidden border-border bg-canvas",
        swapped ? "border-r" : "border-l",
      )}
      onPointerDownCapture={() => workbench.focusPane("side")}
      onFocusCapture={() => workbench.focusPane("side")}
    >
      <ResizeHandle
        label="Resize chat beside"
        controls={paneId}
        value={width}
        min={SIDE_PANE_MIN_WIDTH}
        max={upper}
        // The edge toward the page's chat: dragging toward it widens this one.
        edge={swapped ? "end" : "start"}
        onResize={(next) => pane.current?.style.setProperty(WIDTH_VARIABLE, `${next}px`)}
        onResizeEnd={(next) => {
          pane.current?.style.setProperty(WIDTH_VARIABLE, `${next}px`);
          workbench.setWidth(next);
        }}
        onReset={() => workbench.setWidth(SIDE_PANE_DEFAULT_WIDTH)}
        onCollapse={close}
      />
      <PaneUiEvents pane="side" focusedPane={workbench.focusedPaneRef}>
        <SidePaneHeader chat={chat} workbench={workbench} eventFeed={eventFeed} onClose={close} />
        <div className="flex min-h-0 flex-1 flex-col">
          <SessionUiFeaturesOff features={["dock"]}>
            <ScopedPage page={sidePage}>
              <Suspense fallback={<PaneLoading />}>
                <SessionRoute
                  key={`${chat.workspaceId}:${chat.sessionId}`}
                  workspaceId={chat.workspaceId}
                  sessionId={chat.sessionId}
                  placement="panel"
                  followOwnSend={false}
                  onSessionChange={workbench.setSideSession}
                  eventFeed={eventFeed}
                />
              </Suspense>
            </ScopedPage>
          </SessionUiFeaturesOff>
        </div>
      </PaneUiEvents>
    </aside>
  );
}

/** Closes the side chat and returns the cursor to the page's chat composer, never to the page body. */
export function useCloseSide(workbench: Workbench): () => void {
  const app = useOptionalAppContext();
  const pageWindow = useUiEventTarget("window");
  const pageChat = app?.session ?? null;
  return () => {
    workbench.closeSide();
    if (!pageChat) return;
    const page = pageTargetOf(pageWindow);
    requestAnimationFrame(() =>
      requestSessionComposerFocus(page, pageChat.workspaceId, pageChat.id, "keyboard"),
    );
  };
}

/** The side chat's header: its name, who can see it, "…" and close. Exported for its tests. */
export function SidePaneHeader({
  chat,
  workbench,
  eventFeed,
  onClose: close,
}: {
  chat: SideChat;
  workbench: Workbench;
  eventFeed: SessionEventFeedStore;
  onClose: () => void;
}) {
  const app = useOptionalAppContext();
  const subjectId = app?.accessContext.subjectId ?? "";
  useChatDirectoryVersion(subjectId);
  const navigate = useNavigate();
  const chatOps = useChatOperations();
  const uiEvents = useUiEventTarget("document");
  const findKeys = useActionShortcut("chat.find");
  const copyLinkKeys = useActionShortcut("chat.copyLink");
  const afterMenuClose = useRef<(() => void) | null>(null);
  const live = workbench.sideSession?.id === chat.sessionId ? workbench.sideSession : null;
  const feed = useSyncExternalStore(
    eventFeed.subscribe,
    eventFeed.getSnapshot,
    eventFeed.getSnapshot,
  );
  const events = feed && feed.sessionId === chat.sessionId ? feed.events : undefined;
  // The name the app already knows shows at once; the live one follows renames.
  const known = subjectId
    ? readChatDirectory(subjectId, chat.workspaceId).rows.get(chat.sessionId)?.title
    : undefined;
  const title = live ? sessionDisplayTitle(live) : (known ?? null);
  const swapped = workbench.layout.swapped;
  return (
    <div
      data-side-pane-header=""
      className="@container/titlebar flex min-h-14 shrink-0 items-center gap-1 border-b border-border bg-canvas/80 px-[clamp(0.5rem,2.5vw,1.25rem)] pt-1.5 pb-1"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <h2 className="flex min-w-20 shrink-[100] items-center" data-side-pane-title="">
          {live && app ? (
            <SidePaneTitle
              session={live}
              onRename={app.updateSessionTitle}
              onCopyLink={() =>
                void chatOps.copyLink({ id: chat.sessionId, workspaceId: chat.workspaceId })
              }
            />
          ) : (
            <span
              className="min-w-0 truncate text-[15px] leading-6 font-semibold tracking-[-0.01em] text-fg transition-opacity group-data-[pane-unfocused]/pane:opacity-55"
              title={title ?? undefined}
            >
              {title ?? <Skeleton className="h-3.5 w-40" aria-label="Loading chat" />}
            </span>
          )}
        </h2>
        {/* Who can see it, as in the page's chat header. */}
        {live ? (
          <span className="flex shrink-0 items-center" data-side-pane-access="">
            <SessionAccessSlot session={live} events={events} />
          </span>
        ) : null}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="More actions for the chat beside"
            title="More"
            className="text-fg-muted hover:text-fg pointer-coarse:size-11"
          >
            <MoreHorizontalIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-56"
          onCloseAutoFocus={(event) => {
            const action = afterMenuClose.current;
            if (!action) return;
            afterMenuClose.current = null;
            event.preventDefault();
            action();
          }}
        >
          <DropdownMenuItem
            aria-keyshortcuts={findKeys?.ariaKeys}
            onSelect={() => {
              afterMenuClose.current = () => requestConversationFind(uiEvents);
            }}
          >
            <SearchIcon />
            Find
            {findKeys ? <DropdownMenuShortcut>{findKeys.label}</DropdownMenuShortcut> : null}
          </DropdownMenuItem>
          <DropdownMenuItem
            aria-keyshortcuts={copyLinkKeys?.ariaKeys}
            onSelect={() =>
              void chatOps.copyLink({ id: chat.sessionId, workspaceId: chat.workspaceId })
            }
          >
            <LinkIcon />
            Copy link
            {copyLinkKeys ? (
              <DropdownMenuShortcut>{copyLinkKeys.label}</DropdownMenuShortcut>
            ) : null}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={workbench.swap}>
            <ArrowLeftRightIcon />
            {swapped ? "Move to the right" : "Move to the left"}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              workbench.closeSide();
              void navigate({
                to: "/workspaces/$workspaceId/sessions/$sessionId",
                params: { workspaceId: chat.workspaceId, sessionId: chat.sessionId },
              });
            }}
          >
            <SquareArrowOutUpRightIcon />
            Open alone
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Close the chat beside"
        title="Close"
        data-side-pane-close=""
        className="text-fg-muted hover:text-fg pointer-coarse:size-11"
        onClick={close}
      >
        <XIcon className="size-4" />
      </Button>
    </div>
  );
}

/**
 * The chat's name, renamed in place as the page's chat is: click it, or
 * "Rename" from ⌘K or the menu bar while this pane is the one in use.
 */
function SidePaneTitle(props: {
  session: ChatSession;
  onRename: (workspaceId: string, sessionId: string, title: string) => Promise<Session | null>;
  onCopyLink: () => void;
}) {
  const session = props.session as Session;
  const rename = useInlineRename(session, props.onRename);
  const uiEvents = useUiEventTarget("document");
  const startRenaming = rename.startEditing;
  useEffect(() => {
    const start = () => startRenaming();
    uiEvents.addEventListener(RENAME_CURRENT_CHAT_EVENT, start);
    return () => uiEvents.removeEventListener(RENAME_CURRENT_CHAT_EVENT, start);
  }, [uiEvents, startRenaming]);
  return <SessionTitleEditor session={session} rename={rename} onCopyLink={props.onCopyLink} />;
}

function PaneLoading() {
  return (
    <div className="flex flex-col gap-3 px-4 py-4" aria-busy="true">
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="h-16 w-full rounded-lg" />
      <span className="sr-only" role="status">
        Loading conversation
      </span>
    </div>
  );
}
