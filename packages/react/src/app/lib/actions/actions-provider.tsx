/**
 * Runs the action registry for one workspace: builds what actions need, owns
 * the ⌘K menu and the shortcut sheet, listens for chords, keeps the recent
 * chats list, and hands the desktop shell its menu bar.
 */
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { SessionListRow } from "../../../session-list-model";
import { OpenGeniRecordingsClient } from "@opengeni/sdk/recordings";
import { useMeetingRecorderControls } from "../../../meetings/recorder-context";
import { useMeetingOnScreen } from "../../../meetings/meeting-on-screen";
import { CHOOSE_MODEL_ACTION_ID, useComposerModelPicker } from "./composer-model-picker";
import { useAppContext } from "../../app-context";
import { useRail } from "../../components/rail/rail-context";
import { requestConversationFind } from "../conversation-find-event";
import { desktopCapability } from "../desktop";
import { useNavigate, usePage, useRouterState, useStringifySearch } from "../navigation";
import { requestSessionSearch } from "../session-search-route";
import { requestSessionComposerFocus } from "../session-focus";
import { useSessionUiFeature } from "../session-ui-features";
import { useUiEventTarget } from "../ui-events";
import { PAGE_PANE_ID, useWorkbench } from "../workbench";
import { findLeaf, paneBeside, paneMoveSides, type Edge } from "../workbench-layout";
import { t } from "../console-text";
import { isPersonalWorkspace, navigableWorkspaces } from "../managed-self-context";
import { workspacesByOrganization } from "../org";
import { hasWorkspacePermission } from "../permissions";
import { readChatDirectory, recordChatVisit, rememberChats } from "./chat-directory";
import { sitePath } from "./site-directory";
import { meetingPath } from "./meeting-directory";
import {
  extendChatSwitcher,
  isSwitcherKey,
  openChatSwitcher,
  stepChatSwitcher,
  SWITCHER_SHOW_DELAY_MS,
  type ChatSwitcherState,
} from "./chat-switcher";
import {
  chordAriaKeys,
  chordLabel,
  currentPlatform,
  isTextEntry,
  matchesChord,
  takesTyping,
  type Chord,
} from "./chords";
import { appSurface, resolveShortcuts, shortcutsFor, useActionChords } from "./custom-shortcuts";
import { useCustomShortcuts } from "../custom-shortcuts-context";
import { copyLink } from "../copy-link";
import { useChatOperations } from "./chat-operations";
import {
  FORK_CURRENT_CHAT_EVENT,
  OPEN_COMMAND_MENU_EVENT,
  RENAME_CURRENT_CHAT_EVENT,
} from "./events";
import {
  appActions,
  actionTitle,
  findAction,
  menuChord,
  menuOwnedChord,
  type ActionEnv,
  type AppAction,
  type WorkspaceChoice,
} from "./registry";

const CommandMenu = lazy(() => import("../../components/command-menu/command-menu"));

const NO_PANE_SIDES: readonly Edge[] = [];
const ShortcutSheet = lazy(() => import("../../components/command-menu/shortcut-sheet"));
const loadChatSwitcher = () => import("../../components/command-menu/chat-switcher");
const ChatSwitcher = lazy(loadChatSwitcher);

type ActionsContextValue = {
  env: ActionEnv;
  /** Run an action for a chat (row menus) or the current chat. */
  run(action: AppAction, chat?: SessionListRow | null, chord?: Chord): void;
  /** The chords to show for an action on this surface and platform. */
  chordsFor(action: AppAction): readonly Chord[];
};

const ActionsContext = createContext<ActionsContextValue | null>(null);

export function useAppActions(): ActionsContextValue | null {
  return useContext(ActionsContext);
}

/**
 * An action's key for tooltips, labels and `aria-keyshortcuts`, in the
 * person's notation; nothing when this surface has no page-wide keys.
 */
export function useActionShortcut(
  actionId: string,
): { label: string; ariaKeys: string; chord: Chord } | null {
  // Keys depend only on the surface, platform and the person's own changes, so rows need not re-render
  // when the actions' environment changes.
  const enabled = useSessionUiFeature("keyboardShortcuts");
  const chords = useActionChords(actionId, surface);
  if (!enabled) return null;
  const platform = currentPlatform();
  const chord = chords[0];
  if (!chord) return null;
  return {
    label: chordLabel(chord, platform),
    ariaKeys: chords.map((candidate) => chordAriaKeys(candidate, platform)).join(" "),
    chord,
  };
}

/**
 * Opens the keyboard shortcut sheet from a menu, with its key (null when the
 * person removed it); null where the page has no shortcuts.
 */
export function useShortcutSheet(): { label: string | null; open(): void } | null {
  const actions = useAppActions();
  const enabled = useSessionUiFeature("keyboardShortcuts");
  const shortcut = useActionShortcut("help.shortcuts");
  const action = findAction("help.shortcuts");
  if (!actions || !enabled || !action) return null;
  return { label: shortcut?.label ?? null, open: () => actions.run(action) };
}

const surface = appSurface;

function isRichTextEditor(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.isContentEditable;
}

function insideOtherOverlay(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const overlay = target.closest(
    '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]',
  );
  return Boolean(overlay && !overlay.closest("[data-og-command-menu],[data-og-shortcut-sheet]"));
}

/** A menu's row goes away with the menu; what opened the menu stays. */
function menuOpener(element: Element | null): Element | null {
  let current = element;
  for (
    let menu = current?.closest('[role="menu"]');
    menu;
    menu = current?.closest('[role="menu"]')
  ) {
    const opener = document.getElementById(menu.getAttribute("aria-labelledby") ?? "");
    if (!opener || menu.contains(opener)) break;
    current = opener;
  }
  return current;
}

function insideCommandMenu(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("[data-og-command-menu]"));
}

function insideModelPicker(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("[data-og-model-picker]"));
}

function textEntryIsEmpty(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    return target.value.length === 0;
  }
  if (target instanceof HTMLElement && target.isContentEditable) {
    return (target.textContent ?? "").length === 0;
  }
  return true;
}

/**
 * @internal Whether a key that matches an action's chord is that action's,
 * given where focus is: open overlays, the ⌘K menu and text fields keep keys
 * that belong to them.
 */
export function chordAppliesAt(
  action: AppAction,
  chord: Chord,
  target: EventTarget | null,
): boolean {
  // Inside the ⌘K menu, chat chords act on the highlighted chat; the menu handles them.
  if (action.forChat && insideCommandMenu(target)) return false;
  // ⌘K closes its own menu, and the model picker's key closes the picker.
  const ownsOverlay =
    action.id === "commandMenu.open" ||
    (action.id === CHOOSE_MODEL_ACTION_ID && insideModelPicker(target));
  if (!ownsOverlay && insideOtherOverlay(target)) return false;
  // Rich-text editors keep their formatting keys.
  if (chord.formatting && isRichTextEditor(target)) return false;
  // Chords without ⌘/Ctrl (or Control on Mac) leave text editing alone unless
  // the field is empty: a Control chord types nothing.
  if (!chord.mod && !chord.control && isTextEntry(target) && !textEntryIsEmpty(target)) {
    return false;
  }
  return true;
}

export function ActionsProvider(props: { children: ReactNode }) {
  const app = useAppContext();
  const rail = useRail();
  const navigate = useNavigate();
  const stringifySearch = useStringifySearch();
  const page = usePage();
  const ops = useChatOperations();
  const uiEvents = useUiEventTarget("document");
  const windowEvents = useUiEventTarget("window");
  const chatList = useSessionUiFeature("chatList");
  const workspacePanel = useSessionUiFeature("dock");
  const { inspectorOpen, setInspectorOpen } = app;
  const keyboardShortcuts = useSessionUiFeature("keyboardShortcuts");
  const shortcutChanges = useCustomShortcuts()?.changes;
  const recorder = useMeetingRecorderControls();
  const platform = useMemo(() => currentPlatform(), []);
  const workspaceId = rail.workspaceId;
  const subjectId = app.accessContext.subjectId;
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const routeChatId = /\/sessions\/([^/]+)/.exec(pathname)?.[1] ?? null;
  const routeSiteId = /\/sites\/([^/]+)/.exec(pathname)?.[1] ?? null;
  const routeMeetingId = /\/meetings\/([^/]+)/.exec(pathname)?.[1] ?? null;
  const meetingOnScreen = useMeetingOnScreen(uiEvents);
  const toggleModelPicker = useComposerModelPicker(uiEvents);
  // With chats side by side, chat actions act on the one the person works
  // in (lib/workbench.tsx).
  const workbench = useWorkbench();
  const workbenchRef = useRef(workbench);
  workbenchRef.current = workbench;
  const paneLayout = workbench?.splitShown ? workbench.layout : null;
  const focusedPane = workbench?.focused ?? PAGE_PANE_ID;
  const paneRoom = workbench?.room ?? null;
  const paneSides = useMemo(
    () => (paneLayout ? paneMoveSides(paneLayout, focusedPane, paneRoom) : NO_PANE_SIDES),
    [paneLayout, focusedPane, paneRoom],
  );
  const focusedLeaf =
    workbench?.splitShown && workbench.focused !== PAGE_PANE_ID
      ? findLeaf(workbench.layout, workbench.focused)
      : null;
  const focusedSession = focusedLeaf ? workbench?.paneSessions[focusedLeaf.id] : null;
  const sideChat =
    focusedLeaf?.item?.kind === "chat" &&
    focusedSession &&
    focusedSession.id === focusedLeaf.item.sessionId &&
    focusedSession.workspaceId === workspaceId
      ? focusedSession
      : null;
  const pageChat =
    app.session && app.session.id === routeChatId && app.session.workspaceId === workspaceId
      ? app.session
      : null;
  // An app pane in use has no chat: chat actions then act on none, never on
  // the page's chat the person isn't working in.
  const currentChat = focusedLeaf ? sideChat : pageChat;

  // Every workspace open to the person, in the workspace picker's order (so
  // not a Personal one the organization turned off, unless the person is in it).
  const workspaces = useMemo<WorkspaceChoice[]>(
    () =>
      workspacesByOrganization(
        t,
        app.accessContext,
        navigableWorkspaces(app.workspaces, app.managedSelfContext, workspaceId),
      ).flatMap((group) =>
        group.workspaces.map((workspace) => ({
          id: workspace.id,
          name: workspace.name,
          organization: group.org.label,
          personal: isPersonalWorkspace(workspace, app.managedSelfContext),
        })),
      ),
    [app.accessContext, app.workspaces, app.managedSelfContext, workspaceId],
  );
  // The same rule as the fork button under a message.
  const canForkCurrentChat =
    currentChat !== null &&
    app.clientConfig.auth.mode === "managedSession" &&
    app.authSession !== null &&
    Boolean(currentChat?.tenancy) &&
    hasWorkspacePermission(app.accessContext, workspaceId, "sessions:create");

  // Meetings record where a host mounts the recorder, in a browser that can;
  // the same rule as the Meetings page's Start recording button.
  const meetings = useMemo<ActionEnv["meetings"]>(() => {
    if (!recorder || recorder.supported === false) return null;
    const showMeetings = () => {
      rail.setDrawerOpen(false);
      void navigate({ to: "/workspaces/$workspaceId/meetings", params: { workspaceId } });
    };
    return {
      state: recorder.state,
      start: () => {
        recorder.requestStart();
        showMeetings();
      },
      show: showMeetings,
      stop: async () => {
        const stopped = await recorder.stop();
        // Hosts that give the recorder no way to open a meeting get the console's route.
        if (stopped && !stopped.opened) {
          void navigate({
            to: "/workspaces/$workspaceId/meetings/$recordingId",
            params: { workspaceId: stopped.workspaceId, recordingId: stopped.recordingId },
          });
        }
      },
    };
  }, [recorder, rail, navigate, workspaceId]);

  // The Meetings pages exist wherever the host mounts the recorder, including
  // in a browser that can't record (the page says so and lists meetings).
  const recordingsClient = useMemo(
    () =>
      typeof app.client?.requestJson === "function"
        ? new OpenGeniRecordingsClient(app.client)
        : null,
    [app.client],
  );
  const meetingPages = useMemo<ActionEnv["meetingPages"]>(() => {
    if (!recorder || !recordingsClient) return null;
    const link = (recordingId: string) =>
      `${page.origin()}${meetingPath(workspaceId, recordingId)}`;
    const onScreen =
      routeMeetingId && meetingOnScreen?.recordingId === routeMeetingId ? meetingOnScreen : null;
    return {
      openList: () => {
        rail.setDrawerOpen(false);
        void navigate({ to: "/workspaces/$workspaceId/meetings", params: { workspaceId } });
      },
      open: (recordingId) => {
        rail.setDrawerOpen(false);
        void navigate({
          to: "/workspaces/$workspaceId/meetings/$recordingId",
          params: { workspaceId, recordingId },
        });
      },
      link,
      copyLink: (recordingId) => copyLink(link(recordingId)),
      list: async (options) => {
        const { signal, ...rest } = options;
        const answer = await recordingsClient.listRecordings(workspaceId, {
          ...rest,
          ...(signal ? { signal } : {}),
        });
        return answer.recordings;
      },
      current: routeMeetingId ? { recordingId: routeMeetingId, ask: onScreen?.ask ?? null } : null,
    };
  }, [
    recorder,
    recordingsClient,
    page,
    workspaceId,
    routeMeetingId,
    meetingOnScreen,
    rail,
    navigate,
  ]);

  const [menu, setMenu] = useState<{
    open: boolean;
    mounted: boolean;
    /** Opened to pick a workspace rather than search everything. */
    workspaces: boolean;
  }>({ open: false, mounted: false, workspaces: false });
  const [sheet, setSheet] = useState({ open: false, mounted: false });

  const railRef = useRef(rail);
  railRef.current = rail;
  // What had focus when the menu or sheet opened. They open from a key or a
  // button anywhere (and load lazily the first time), so they return focus
  // there themselves instead of relying on what the dialog saw when it mounted.
  const returnFocus = useRef<HTMLElement | null>(null);
  const menuOpen = useRef(false);
  const sheetOpen = useRef(false);
  menuOpen.current = menu.open;
  sheetOpen.current = sheet.open;
  const rememberFocus = useCallback(() => {
    if (menuOpen.current || sheetOpen.current || typeof document === "undefined") return;
    // Opened from inside the phone drawer, which closes: come back to the
    // drawer's persistent opener, as search does.
    const drawerTrigger = railRef.current.drawerOpen
      ? railRef.current.drawerTriggerRef.current
      : null;
    if (drawerTrigger) {
      returnFocus.current = drawerTrigger;
      return;
    }
    const active = menuOpener(document.activeElement);
    returnFocus.current = active instanceof HTMLElement && active !== document.body ? active : null;
  }, []);
  const openCommandMenu = useCallback(
    (pickWorkspace = false) => {
      rememberFocus();
      setSheet((current) => (current.open ? { ...current, open: false } : current));
      // The phone drawer is a modal of its own; the menu replaces it and returns
      // focus itself, so the retiring drawer must not take focus back.
      railRef.current.handOffDrawer();
      setMenu((current) => ({
        open: pickWorkspace ? true : !current.open,
        mounted: true,
        workspaces: pickWorkspace,
      }));
    },
    [rememberFocus],
  );
  const openShortcutSheet = useCallback(() => {
    rememberFocus();
    setMenu((current) => (current.open ? { ...current, open: false } : current));
    setSheet((current) => ({ open: !current.open, mounted: true }));
  }, [rememberFocus]);

  // Recent chats follow what is actually opened, in any way.
  useEffect(() => {
    if (currentChat) recordChatVisit(subjectId, currentChat);
    // Title and pin changes refresh the record without reordering.
  }, [currentChat?.id, subjectId]); // eslint-disable-line react-hooks/exhaustive-deps
  // The open chat's newest read keeps its record current, so archiving it
  // (or renaming or pinning it) takes effect in Recent chats at once. The
  // sidebar no longer lists an archived chat, so it cannot report it.
  useEffect(() => {
    if (currentChat) rememberChats(subjectId, [currentChat]);
  }, [currentChat, subjectId]);

  // Control+Tab and ⌘K leave out chats in workspaces no longer open to the person.
  const reachable = useMemo(() => {
    const ids = new Set(workspaces.map((workspace) => workspace.id));
    return (id: string) => ids.has(id) || id === workspaceId;
  }, [workspaces, workspaceId]);

  // A chat opened from the keyboard (⌘K, Control+Tab, next/previous chat) is
  // opened to type in: hand its composer the focus once it is ready.
  const openChatForTyping = useCallback(
    (chatId: string, inWorkspaceId?: string) => {
      if (!rail.isMobile) {
        requestSessionComposerFocus(windowEvents, inWorkspaceId ?? workspaceId, chatId, "keyboard");
      }
      rail.openSession(chatId, inWorkspaceId);
    },
    [rail, windowEvents, workspaceId],
  );

  const env = useMemo<ActionEnv>(
    () => ({
      workspaceId,
      subjectId,
      surface,
      platform,
      currentChat,
      pageChat,
      currentSiteId: routeSiteId,
      ops,
      chatList,
      workspacePanel,
      workspaces,
      canForkCurrentChat,
      toggleModelPicker,
      meetings,
      meetingPages,
      newChat: () => rail.startNewSession(),
      openChat: (chatId, inWorkspaceId) => openChatForTyping(chatId, inWorkspaceId),
      openSite: (siteId) => {
        rail.setDrawerOpen(false);
        void navigate({
          to: "/workspaces/$workspaceId/apps/$appId/$",
          params: { workspaceId, appId: siteId, _splat: "" },
        });
      },
      siteLink: (siteId) => `${page.origin()}${sitePath(workspaceId, siteId)}`,
      openWorkspace: (id) => rail.openWorkspace(id),
      openWorkspacePicker: () => openCommandMenu(true),
      openInbox: () => {
        rail.setDrawerOpen(false);
        void navigate({ to: "/workspaces/$workspaceId/inbox", params: { workspaceId } });
      },
      toggleSidebar: () =>
        rail.isMobile ? rail.setDrawerOpen(!rail.drawerOpen) : rail.toggleCollapsed(),
      toggleWorkspacePanel: () => {
        if (!inspectorOpen && rail.isMobile) rail.setDrawerOpen(false);
        setInspectorOpen((open) => !open);
      },
      findInChat: () => requestConversationFind(uiEvents),
      searchMessages: (query) => requestSessionSearch(windowEvents, workspaceId, undefined, query),
      openMessage: (match, query, options) => {
        const search = {
          find: query,
          matchSequence: match.sequence,
          matchOffset: match.messageMatchOffset,
          searchOrigin: "session-search" as const,
        };
        if (options?.newTab) {
          window.open(
            `${ops.linkTo({ id: match.sessionId, workspaceId })}${stringifySearch(search)}`,
            "_blank",
            "noopener",
          );
          return;
        }
        rail.setDrawerOpen(false);
        void navigate({
          to: "/workspaces/$workspaceId/sessions/$sessionId",
          params: { workspaceId, sessionId: match.sessionId },
          search,
        });
      },
      renameCurrentChat: () => uiEvents.dispatchEvent(new Event(RENAME_CURRENT_CHAT_EVENT)),
      forkCurrentChat: () => uiEvents.dispatchEvent(new Event(FORK_CURRENT_CHAT_EVENT)),
      openCommandMenu: () => openCommandMenu(),
      openShortcutSheet,
      switchToRecentChat: () => {
        const directory = readChatDirectory(subjectId, workspaceId);
        const target = openChatSwitcher(directory, routeChatId, false, reachable);
        const id = target?.ids[target.index];
        if (id) openChatForTyping(id, directory.rows.get(id)?.workspaceId);
      },
      sidebarOrder: () => readChatDirectory(subjectId, workspaceId).sidebarOrder,
      pinnedOrder: () => readChatDirectory(subjectId, workspaceId).pinnedOrder,
      paneSides,
      movePane: (side) => {
        const bench = workbenchRef.current;
        if (!bench?.splitShown || !bench.room) return;
        const id = bench.focusedPaneRef();
        const target = paneBeside(bench.layout, id, side, bench.room);
        if (target) bench.movePane(id, target, side);
      },
    }),
    [
      workspaceId,
      subjectId,
      platform,
      currentChat,
      pageChat,
      paneSides,
      routeSiteId,
      routeChatId,
      ops,
      chatList,
      workspacePanel,
      workspaces,
      canForkCurrentChat,
      toggleModelPicker,
      reachable,
      meetings,
      meetingPages,
      inspectorOpen,
      setInspectorOpen,
      rail,
      openChatForTyping,
      navigate,
      stringifySearch,
      page,
      uiEvents,
      windowEvents,
      openCommandMenu,
      openShortcutSheet,
    ],
  );
  const envRef = useRef(env);
  envRef.current = env;

  const shortcuts = resolveShortcuts(shortcutChanges, surface, platform);
  const chordsFor = useCallback(
    (action: AppAction) => shortcutsFor(shortcuts, action.id),
    [shortcuts],
  );

  const run = useCallback((action: AppAction, chat?: SessionListRow | null, chord?: Chord) => {
    const current = envRef.current;
    // Any other action replaces the open menu or sheet.
    if (action.id !== "commandMenu.open") {
      setMenu((state) => (state.open ? { ...state, open: false } : state));
    }
    if (action.id !== "help.shortcuts") {
      setSheet((state) => (state.open ? { ...state, open: false } : state));
    }
    const target = chat === undefined ? current.currentChat : chat;
    if (!action.available(current, action.forChat ? target : null)) return;
    void Promise.resolve(action.run(current, action.forChat ? target : null, chord)).catch(() => {
      // Each operation reports its own failure.
    });
  }, []);

  // The desktop menu bar shows the registry's actions and owns their keys.
  const menuBridge = desktopCapability("menuActions")?.menuActions ?? null;
  const menuSignature = useMemo(() => {
    if (!menuBridge) return "";
    return JSON.stringify(
      appActions()
        .filter((action) => action.desktopMenu)
        .map((action) => {
          const chat = action.forChat ? env.currentChat : null;
          return {
            id: action.id,
            label: actionTitle(action, env, chat),
            section: action.desktopMenu!,
            accelerator: menuChord(action, platform, chordsFor(action)),
            enabled: action.available(env, chat),
          };
        }),
    );
  }, [menuBridge, env, platform, chordsFor]);
  useEffect(() => {
    if (!menuBridge || !menuSignature) return;
    menuBridge.set(JSON.parse(menuSignature));
  }, [menuBridge, menuSignature]);
  useEffect(() => {
    if (!menuBridge) return;
    return menuBridge.onAction((id) => {
      const action = findAction(id);
      if (action) run(action);
    });
  }, [menuBridge, run]);

  // Older desktop builds and other parts of the page open the menu by event.
  useEffect(() => {
    const open = () => openCommandMenu();
    windowEvents.addEventListener(OPEN_COMMAND_MENU_EVENT, open);
    return () => windowEvents.removeEventListener(OPEN_COMMAND_MENU_EVENT, open);
  }, [windowEvents, openCommandMenu]);

  useEffect(() => {
    if (!keyboardShortcuts) return;
    const menuOwnsKeys = Boolean(menuBridge);
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      const current = envRef.current;
      for (const action of appActions()) {
        // ⌘F belongs to the conversation's own find bar.
        if (action.id === "chat.find") continue;
        // The chat switcher handles Control+Tab itself: it needs Control's release.
        if (action.id === "go.recentChat") continue;
        const chords = chordsFor(action);
        const chord = chords.find((candidate) => matchesChord(event, candidate, platform));
        if (!chord) continue;
        if (chord.character && takesTyping(event)) return;
        // The menu bar delivers the key it shows; the page keeps the others.
        if (
          menuOwnsKeys &&
          action.desktopMenu &&
          chord === menuOwnedChord(action, platform, chords)
        )
          return;
        if (!chordAppliesAt(action, chord, event.target)) return;
        if (!action.available(current, action.forChat ? current.currentChat : null)) return;
        event.preventDefault();
        event.stopPropagation();
        run(action, undefined, chord);
        return;
      }
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [keyboardShortcuts, menuBridge, platform, run, chordsFor]);

  // Control+Tab: the recent-chats switcher (desktop app only; browsers keep the key).
  const [switcher, setSwitcherState] = useState<ChatSwitcherState | null>(null);
  const switcherRef = useRef<ChatSwitcherState | null>(null);
  const setSwitcher = useCallback((next: ChatSwitcherState | null) => {
    switcherRef.current = next;
    setSwitcherState(next);
  }, []);
  const routeChatIdRef = useRef(routeChatId);
  routeChatIdRef.current = routeChatId;
  const reachableRef = useRef(reachable);
  reachableRef.current = reachable;
  const switcherEnabled = keyboardShortcuts && chatList && surface === "desktop";
  const pickSwitcherChat = useCallback(
    (index?: number) => {
      const state = switcherRef.current;
      if (!state) return;
      const id = state.ids[index ?? state.index];
      setSwitcher(null);
      if (!id || id === routeChatIdRef.current) return;
      const current = envRef.current;
      current.openChat(
        id,
        readChatDirectory(current.subjectId, current.workspaceId).rows.get(id)?.workspaceId,
      );
    },
    [setSwitcher],
  );
  useEffect(() => {
    if (!switcherEnabled) {
      setSwitcher(null);
      return;
    }
    let showTimer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      clearTimeout(showTimer);
      if (switcherRef.current) setSwitcher(null);
    };
    function onKeyDown(event: KeyboardEvent) {
      const state = switcherRef.current;
      if (isSwitcherKey(event)) {
        event.preventDefault();
        event.stopPropagation();
        if (state) {
          clearTimeout(showTimer);
          setSwitcher(stepChatSwitcher(state, event.shiftKey ? -1 : 1));
          return;
        }
        // Not over the ⌘K menu, the shortcut sheet or another dialog.
        if (event.repeat || menuOpen.current || sheetOpen.current) return;
        if (insideOtherOverlay(event.target)) return;
        const opened = openChatSwitcher(
          readChatDirectory(subjectId, workspaceId),
          routeChatIdRef.current,
          event.shiftKey,
          reachableRef.current,
        );
        if (!opened) return;
        void loadChatSwitcher();
        setSwitcher(opened);
        // A quick press switches without drawing the list at all.
        showTimer = setTimeout(() => {
          const current = switcherRef.current;
          if (current && !current.visible) setSwitcher({ ...current, visible: true });
        }, SWITCHER_SHOW_DELAY_MS);
        return;
      }
      if (!state) return;
      // Control was let go somewhere the page did not hear it.
      if (!event.ctrlKey && event.key !== "Control") {
        cancel();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      } else if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        clearTimeout(showTimer);
        pickSwitcherChat();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        clearTimeout(showTimer);
        setSwitcher(stepChatSwitcher(state, event.key === "ArrowDown" ? 1 : -1));
      }
    }
    function onKeyUp(event: KeyboardEvent) {
      if (event.key !== "Control" || !switcherRef.current) return;
      clearTimeout(showTimer);
      pickSwitcherChat();
    }
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", cancel);
    return () => {
      clearTimeout(showTimer);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", cancel);
    };
  }, [switcherEnabled, subjectId, workspaceId, pickSwitcherChat, setSwitcher]);

  const value = useMemo<ActionsContextValue>(
    () => ({ env, run, chordsFor }),
    [env, run, chordsFor],
  );

  return (
    <ActionsContext.Provider value={value}>
      {props.children}
      {menu.mounted ? (
        <Suspense fallback={null}>
          <CommandMenu
            open={menu.open}
            pickWorkspace={menu.workspaces}
            onOpenChange={(open) => setMenu((current) => ({ ...current, open }))}
            returnFocus={returnFocus}
          />
        </Suspense>
      ) : null}
      {sheet.mounted ? (
        <Suspense fallback={null}>
          <ShortcutSheet
            open={sheet.open}
            onOpenChange={(open) => setSheet((current) => ({ ...current, open }))}
            returnFocus={returnFocus}
          />
        </Suspense>
      ) : null}
      {/* Mounted from the first press, so it reads chat statuses before it shows. */}
      {switcher ? (
        <Suspense fallback={null}>
          <ChatSwitcher
            state={switcher}
            subjectId={subjectId}
            workspaceId={workspaceId}
            workspaces={workspaces}
            currentChatId={routeChatId}
            platform={platform}
            onHover={(index) => {
              const current = switcherRef.current;
              if (current) setSwitcher({ ...current, index });
            }}
            onDirectoryChange={() => {
              const current = switcherRef.current;
              if (!current) return;
              const next = extendChatSwitcher(
                current,
                readChatDirectory(subjectId, workspaceId),
                reachableRef.current,
              );
              if (next !== current) setSwitcher(next);
            }}
            onPick={pickSwitcherChat}
            onDismiss={() => setSwitcher(null)}
          />
        </Suspense>
      ) : null}
    </ActionsContext.Provider>
  );
}
