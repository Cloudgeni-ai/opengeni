// The app's own chat list for a page that renders its own conversation. It
// reads through the page's <OpenGeniProvider> (its client, workspace and live
// stream), and the page decides what opening or starting a chat does.
import type { AccessContext, ChatClient, ChatSession, Workspace } from "@opengeni/sdk";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { usePolledValue } from "../../hooks/internal";
import { useOpenGeni } from "../../session-context";
import { StandaloneOverlayRoot } from "../../ui/portal-container";
import { TooltipProvider } from "../../ui/tooltip";
import { AppContext, type AppContextValue } from "../app-context";
import { RailProvider } from "../components/rail/rail-context";
import { SessionList, SessionListSkeleton } from "../components/rail/session-list";
import { SessionShellSlotsContext } from "../components/rail/session-shell-slots";
import { Toaster } from "../components/toaster";
import { OPEN_COMMAND_MENU_EVENT } from "../lib/actions/events";
import { AppHostProvider, type AppHost } from "../lib/app-host";
import { AppearanceProvider, useAppearance } from "../lib/appearance";
import type { NavigationLocation } from "../lib/navigation";
import {
  notifySessionAttentionChanged,
  sessionReadProjectionKey,
  shouldAcknowledgeActiveSession,
} from "../lib/session-attention";
import { SessionListHostContext, type SessionListHost } from "../lib/session-list-host";
import {
  mergeSessionDetailReadProjection,
  SessionChannelProjectionAuthority,
} from "../lib/session-pins";
import { requestSessionSearch } from "../lib/session-search-route";
import { SessionUiFeaturesProvider } from "../lib/session-ui-features";
import { createSessionUpdates } from "../lib/session-updates";
import { UiEventTargetProvider } from "../lib/ui-events";
import { cn } from "../lib/utils";
import { useMemoryNavigation } from "./memory-navigation";

export type SessionListPanelProps = Readonly<{
  /**
   * The chat the page has open, or null. The list highlights it, shows where
   * it sits, and marks it read while the page is in front; pass null while the
   * chat isn't on screen.
   */
  sessionId?: string | null | undefined;
  /** The person chose a chat. Show it, and pass its id back as `sessionId`. */
  onOpenSession: (sessionId: string) => void;
  /**
   * The person asked for a new chat: "+" on a project (`channelId` is that
   * project, null for Default), "Start your first session" in an empty list,
   * or they deleted the open chat (no `channelId` in both).
   */
  onNewSession: (request: { channelId?: string | null | undefined }) => void;
  /**
   * Your page's address for a chat, for opening it in a new tab and for "Copy
   * link", which is left out without it.
   */
  sessionHref?: ((sessionId: string) => string) | undefined;
  /** Light or dark from the host application; the person's own choice otherwise. */
  theme?: "light" | "dark" | undefined;
  /** Classes for the root element, which fills its container and scrolls. */
  className?: string | undefined;
}>;

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** Links that leave the list have nowhere to go: everything it shows is a chat. */
const HOST_ORIGIN = "http://embed.invalid";
const SLOTS = { appsPlacement: "hidden" } as const;

/** Until the page's access is known, or where the host doesn't answer it: nobody, with no grants. */
const NO_ACCESS: AccessContext = {
  mode: "configured",
  subjectId: "embedded",
  accountGrants: [],
  workspaceGrants: [],
  defaultAccountId: null,
  defaultWorkspaceId: null,
};

/** What the list, its menus and its search read of the app's state. */
type ListContext = Pick<
  AppContextValue,
  | "client"
  | "accessContext"
  | "accessKeyVersion"
  | "authSession"
  | "workspaces"
  | "session"
  | "setSession"
  | "resetSessionView"
  | "sessionChannelProjectionAuthority"
  | "captureWorkspaceInvocation"
  | "ownsWorkspaceInvocation"
  | "updateSessionTitle"
  | "updateSessionProfile"
  | "updateSessionPin"
>;

function sessionsPath(workspaceId: string, sessionId?: string | null): string {
  const base = `/workspaces/${encodeURIComponent(workspaceId)}/sessions`;
  return sessionId ? `${base}/${encodeURIComponent(sessionId)}` : base;
}

function sessionIdIn(pathname: string): string | null {
  const match = /^\/workspaces\/[^/]+\/sessions\/([^/]+)/u.exec(pathname);
  return match ? decodeURIComponent(match[1]!) : null;
}

/** Who is looking and at which workspace; undefined until both settle, defaults where refused. */
function useViewer(client: ChatClient, workspaceId: string) {
  const [viewer, setViewer] = useState<{ access: AccessContext; workspaces: Workspace[] }>();
  useEffect(() => {
    let active = true;
    void Promise.all([
      client.getAccessContext().catch(() => NO_ACCESS),
      client.getWorkspace(workspaceId).then(
        (workspace) => [workspace],
        () => [],
      ),
    ]).then(([access, workspaces]) => {
      if (active) setViewer({ access, workspaces });
    });
    return () => {
      active = false;
    };
  }, [client, workspaceId]);
  return viewer;
}

/** The open chat, kept current from the workspace's live hints (every 15 s without them). */
function useOpenSession(
  client: ChatClient,
  workspaceId: string,
  sessionId: string | null,
  authority: SessionChannelProjectionAuthority,
) {
  const { workspaceSessionListEvent: hint } = useOpenGeni();
  const live = hint?.workspaceId === workspaceId && hint.available;
  const [session, setSession] = useState<ChatSession | null>(null);
  const load = useCallback(async () => {
    if (!sessionId) return null;
    const generation = authority.beginRead();
    return { generation, session: await client.getSession(workspaceId, sessionId) };
  }, [authority, client, sessionId, workspaceId]);
  const { data, refresh } = usePolledValue(load, {
    enabled: sessionId !== null,
    pollIntervalMs: live ? undefined : 15_000,
  });
  useEffect(() => {
    if (!data) return;
    const accepted = authority.recordRead(data.session, data.generation);
    setSession((current) =>
      mergeSessionDetailReadProjection(current, data.session, authority, data.generation, accepted),
    );
  }, [authority, data]);
  const seen = useRef(hint);
  useEffect(() => {
    if (seen.current === hint) return;
    seen.current = hint;
    if (!live || !sessionId || document.visibilityState === "hidden") return;
    if (hint.sessionIds === null || hint.sessionIds.includes(sessionId)) void refresh();
  }, [hint, live, refresh, sessionId]);
  return [session?.id === sessionId ? session : null, setSession] as const;
}

/** The open chat is read while the page is in front, as on the app's own chat page. */
function useReadOpenSession(client: ChatClient, session: ChatSession | null) {
  const [foreground, setForeground] = useState(false);
  useEffect(() => {
    const read = () => setForeground(document.visibilityState === "visible" && document.hasFocus());
    read();
    window.addEventListener("focus", read);
    window.addEventListener("blur", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      window.removeEventListener("focus", read);
      window.removeEventListener("blur", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, []);
  // One receipt per chat and event, so "Mark as unread" on the open chat stays.
  const acknowledged = useRef<string | null>(null);
  useEffect(() => {
    if (
      !session ||
      !shouldAcknowledgeActiveSession({
        activeSessionId: session.id,
        workspaceId: session.workspaceId,
        session,
        documentVisible: foreground,
        windowFocused: foreground,
      })
    )
      return;
    const key = sessionReadProjectionKey(session.id, session.lastSequence);
    if (acknowledged.current === key) return;
    acknowledged.current = key;
    void client
      .updateSessionAttention(session.workspaceId, session.id, {
        unread: false,
        acknowledgedThroughSequence: session.lastSequence,
      })
      .then(notifySessionAttentionChanged, () => undefined);
  }, [client, foreground, session]);
}

function PanelRoot(props: {
  className: string | undefined;
  events: EventTarget;
  children: ReactNode;
}) {
  const { resolvedTheme } = useAppearance();
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  // The session UI's styles and theme, for the list and for its overlays,
  // which portal out of the page's layout (a drawer would clip them).
  const scope = cn("og-session-app", resolvedTheme === "dark" && "dark");
  return (
    <div
      ref={setRoot}
      className={cn(
        "og-root flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-og-surface-1 font-og-sans text-og-fg",
        scope,
        props.className,
      )}
      data-og-theme={resolvedTheme}
    >
      <StandaloneOverlayRoot source={root} className={scope}>
        <UiEventTargetProvider target={props.events}>
          <div
            data-rail-scroll-viewport
            className="relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain"
          >
            <div className="flex min-h-full flex-col">
              <TooltipProvider delayDuration={300}>{props.children}</TooltipProvider>
            </div>
          </div>
          <Toaster embedded />
        </UiEventTargetProvider>
      </StandaloneOverlayRoot>
    </div>
  );
}

function PanelList(props: {
  client: ChatClient;
  workspaceId: string;
  sessionId: string | null;
  events: EventTarget;
}) {
  const { client, workspaceId, sessionId, events } = props;
  const viewer = useViewer(client, workspaceId);
  const [authority] = useState(() => new SessionChannelProjectionAuthority());
  const [session, setSession] = useOpenSession(client, workspaceId, sessionId, authority);
  useReadOpenSession(client, session);
  // The list's search button opens the app's command menu; here, chat search.
  useEffect(() => {
    const open = () => requestSessionSearch(events, workspaceId);
    events.addEventListener(OPEN_COMMAND_MENU_EVENT, open);
    return () => events.removeEventListener(OPEN_COMMAND_MENU_EVENT, open);
  }, [events, workspaceId]);
  // The panel starts over with another workspace or client, so a request it
  // started belongs to it until it unmounts.
  const [invocation] = useState(() => ({ workspaceId, revision: 0, active: true }));
  useEffect(() => {
    invocation.active = true;
    return () => {
      invocation.active = false;
    };
  }, [invocation]);
  const context = useMemo<ListContext>(() => {
    const base = {
      client: client as AppContextValue["client"],
      session,
      setSession,
      captureWorkspaceInvocation: () => invocation,
      ownsWorkspaceInvocation: () => invocation.active,
    };
    return {
      ...base,
      ...createSessionUpdates(base),
      accessContext: viewer?.access ?? NO_ACCESS,
      accessKeyVersion: 0,
      authSession: null,
      workspaces: viewer?.workspaces ?? [],
      // Which chat is open is the host's choice.
      resetSessionView: () => undefined,
      sessionChannelProjectionAuthority: authority,
    };
  }, [authority, client, invocation, session, setSession, viewer]);
  if (!viewer) return <SessionListSkeleton />;
  return (
    <AppContext.Provider value={context as AppContextValue}>
      <SessionShellSlotsContext.Provider value={SLOTS}>
        <RailProvider workspaceId={workspaceId}>
          <SessionList />
        </RailProvider>
      </SessionShellSlotsContext.Provider>
    </AppContext.Provider>
  );
}

function PanelForWorkspace(
  props: SessionListPanelProps & { client: ChatClient; workspaceId: string },
) {
  const { client, workspaceId } = props;
  const sessionId = props.sessionId ?? null;
  const latest = useRef(props);
  latest.current = props;
  const base = sessionsPath(workspaceId);
  const navigation = useMemoryNavigation({
    initialPath: sessionsPath(workspaceId, sessionId),
    consoleOrigin: HOST_ORIGIN,
    handles: (pathname) => pathname === base || pathname.startsWith(`${base}/`),
    openUrl: () => undefined,
    openTab: () => null,
    onNavigate: (location) => {
      const opened = sessionIdIn(location.pathname);
      if (opened) latest.current.onOpenSession(opened);
      else latest.current.onNewSession(newSessionRequest(location));
    },
    linkHref: (location) => {
      const linked = sessionIdIn(location.pathname);
      return (linked && latest.current.sessionHref?.(linked)) || "#";
    },
  });
  useIsomorphicLayoutEffect(() => {
    navigation.page.assign(sessionsPath(workspaceId, sessionId));
  }, [navigation, sessionId, workspaceId]);
  const host = useMemo<AppHost>(
    () => ({
      navigation,
      // The list and its search make every call through the client.
      api: {} as AppHost["api"],
    }),
    [navigation],
  );
  // Stable for a host that passes a new function on every render.
  const linkable = props.sessionHref !== undefined;
  const listHost = useMemo<SessionListHost>(
    () => (linkable ? { sessionHref: (id) => latest.current.sessionHref?.(id) ?? "#" } : {}),
    [linkable],
  );
  const [events] = useState(() => new EventTarget());
  return (
    <AppearanceProvider hostTheme={props.theme} scope="local">
      <AppHostProvider host={host}>
        <SessionUiFeaturesProvider preset="embed">
          <SessionListHostContext.Provider value={listHost}>
            <PanelRoot className={props.className} events={events}>
              <PanelList
                client={client}
                workspaceId={workspaceId}
                sessionId={sessionId}
                events={events}
              />
            </PanelRoot>
          </SessionListHostContext.Provider>
        </SessionUiFeaturesProvider>
      </AppHostProvider>
    </AppearanceProvider>
  );
}

function newSessionRequest(location: NavigationLocation): { channelId?: string | null } {
  const channelId = location.search.channelId;
  if (typeof channelId !== "string") return {};
  return { channelId: channelId === "default" ? null : channelId };
}

/**
 * The standard Opengeni chat list: search, projects, pins, unread and running
 * state, rename, archive. Render it under the page's `<OpenGeniProvider>`,
 * beside your own conversation.
 */
export function SessionListPanel(props: SessionListPanelProps) {
  const context = useOpenGeni();
  // The page's own API client; the list makes every call through it.
  const client = context.client as unknown as ChatClient;
  const { workspaceId } = context;
  // Another person or workspace starts a fresh list.
  const [mount, setMount] = useState({ client, workspaceId, key: 0 });
  let current = mount;
  if (mount.client !== client || mount.workspaceId !== workspaceId) {
    current = { client, workspaceId, key: mount.key + 1 };
    setMount(current);
  }
  return (
    <PanelForWorkspace key={current.key} {...props} client={client} workspaceId={workspaceId} />
  );
}
