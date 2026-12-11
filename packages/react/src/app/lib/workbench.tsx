// Chats side by side: the page's chat and one more beside it, as the person
// arranges them. A host that has room for it (the web and desktop app) mounts
// `WorkbenchProvider`; without it (embeds, phones) there is one pane and
// "Open to the side" isn't offered. The arrangement is remembered per person
// on this device.
import type { ChatSession as Session } from "@opengeni/sdk";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";

/** What a chat row carries while it is dragged: its id. */
export const SESSION_DRAG_TYPE = "application/x-opengeni-session";
/** And the workspace it is in, so a drop opens it there. */
export const SESSION_WORKSPACE_DRAG_TYPE = "application/x-opengeni-session-workspace";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether a value is shaped like a chat or workspace id. Ids from a drop
 * (any page can start a drag) or from storage go into API paths, so only
 * these are used.
 */
export function isEntityId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}

/** The chat a drop carries, or null when it carries none this app opens. */
export function readSessionDrag(
  dataTransfer: Pick<DataTransfer, "getData">,
): { sessionId: string; workspaceId: string | null } | null {
  const sessionId = dataTransfer.getData(SESSION_DRAG_TYPE);
  if (!isEntityId(sessionId)) return null;
  const workspaceId = dataTransfer.getData(SESSION_WORKSPACE_DRAG_TYPE);
  return { sessionId, workspaceId: isEntityId(workspaceId) ? workspaceId : null };
}

export type WorkbenchPane = "main" | "side";

export type SideChat = { workspaceId: string; sessionId: string };

export type WorkbenchLayout = {
  side: SideChat | null;
  /** The side chat is on the left of the page's chat. */
  swapped: boolean;
  /** The side pane's width in CSS pixels. */
  width: number;
};

export const SIDE_PANE_MIN_WIDTH = 360;
export const SIDE_PANE_DEFAULT_WIDTH = 520;
/** The page's chat keeps at least this much beside the side pane. */
export const MAIN_PANE_MIN_WIDTH = 420;

/** The side pane's width: the person's choice, kept within the room there is. */
export function sidePaneWidth(chosen: number, maxWidth: number): number {
  const upper = Math.max(SIDE_PANE_MIN_WIDTH, maxWidth);
  return Math.min(Math.max(chosen, SIDE_PANE_MIN_WIDTH), upper);
}

const DEFAULT_LAYOUT: WorkbenchLayout = {
  side: null,
  swapped: false,
  width: SIDE_PANE_DEFAULT_WIDTH,
};

function storageKey(subjectId: string | null): string {
  return `opengeni.workbench:${subjectId ?? "anonymous"}`;
}

/** The remembered layout, or the default for anything unreadable. */
export function readWorkbenchLayout(subjectId: string | null): WorkbenchLayout {
  try {
    const raw = window.localStorage.getItem(storageKey(subjectId));
    if (!raw) return DEFAULT_LAYOUT;
    const value = JSON.parse(raw) as Partial<WorkbenchLayout> | null;
    const side =
      value?.side && isEntityId(value.side.workspaceId) && isEntityId(value.side.sessionId)
        ? { workspaceId: value.side.workspaceId, sessionId: value.side.sessionId }
        : null;
    const width =
      typeof value?.width === "number" && Number.isFinite(value.width)
        ? Math.max(SIDE_PANE_MIN_WIDTH, Math.round(value.width))
        : SIDE_PANE_DEFAULT_WIDTH;
    return { side, swapped: value?.swapped === true, width };
  } catch {
    return DEFAULT_LAYOUT;
  }
}

function writeWorkbenchLayout(subjectId: string | null, layout: WorkbenchLayout): void {
  try {
    window.localStorage.setItem(storageKey(subjectId), JSON.stringify(layout));
  } catch {
    // Storage can be off (private windows); the layout then lasts this visit.
  }
}

/** Opens a chat where "the side" is on the current page (an app's own chat panel). */
export type SideOpener = (chat: SideChat) => void;

export type Workbench = {
  layout: WorkbenchLayout;
  /**
   * Open a chat beside the page's chat (or in the page's own side, see
   * `useSideOpener`); `at` puts the side pane on that side of the page's chat.
   */
  openToSide: (chat: SideChat, options?: { at?: "left" | "right" }) => void;
  closeSide: () => void;
  swap: () => void;
  setWidth: (width: number) => void;
  /** The pane the person last worked in; shortcuts and menus act on it. */
  focused: WorkbenchPane;
  focusPane: (pane: WorkbenchPane) => void;
  /** Reads the focused pane without re-rendering (for event routing). */
  focusedPaneRef: () => WorkbenchPane;
  /** The side chat as its pane last read it. */
  sideSession: Session | null;
  setSideSession: Dispatch<SetStateAction<Session | null>>;
  /**
   * A page with its own side (an app's chat panel) takes "Open to the side"
   * while shown; the newest one registered does. Returns its unregister.
   */
  registerPageOpener: (opener: SideOpener) => () => void;
  /** Whether the current page has its own side (`useSideOpener`). */
  pageHasSide: boolean;
  /** Whether the current page shows a side pane (the shell reports it). */
  sideShown: boolean;
  setSideShown: (shown: boolean) => void;
  /** Whether the current page has room for a side chat (the shell reports it). */
  sideRoom: boolean;
  setSideRoom: (room: boolean) => void;
};

const WorkbenchContext = createContext<Workbench | null>(null);

/**
 * Only what a chat row needs for "Open to the side", apart from the rest, so
 * the sidebar's rows don't re-render as the panes change focus or the chat
 * beside updates.
 */
export type OpenToSideAction = {
  openToSide: Workbench["openToSide"];
  /** Whether the current page can open a chat to the side. */
  available: boolean;
};

const OpenToSideContext = createContext<OpenToSideAction | null>(null);

export function WorkbenchProvider(props: {
  /** The person whose layout this is; each person's is kept apart. */
  subjectId: string | null;
  children?: ReactNode;
}) {
  const subjectId = props.subjectId;
  const [layout, setLayout] = useState<WorkbenchLayout>(() => readWorkbenchLayout(subjectId));
  const loadedFor = useRef(subjectId);
  useEffect(() => {
    if (loadedFor.current === subjectId) return;
    loadedFor.current = subjectId;
    setLayout(readWorkbenchLayout(subjectId));
  }, [subjectId]);
  const update = useCallback((patch: (current: WorkbenchLayout) => WorkbenchLayout) => {
    setLayout((current) => {
      const next = patch(current);
      if (next === current) return current;
      writeWorkbenchLayout(loadedFor.current, next);
      return next;
    });
  }, []);
  const [focused, setFocused] = useState<WorkbenchPane>("main");
  const focusedRef = useRef<WorkbenchPane>("main");
  const focusPane = useCallback((pane: WorkbenchPane) => {
    if (focusedRef.current === pane) return;
    focusedRef.current = pane;
    setFocused(pane);
  }, []);
  const focusedPaneRef = useCallback(() => focusedRef.current, []);
  const [sideSession, setSideSession] = useState<Session | null>(null);
  const [sideShown, setSideShown] = useState(false);
  const [sideRoom, setSideRoom] = useState(false);
  const pageOpeners = useRef<SideOpener[]>([]);
  const [pageHasSide, setPageHasSide] = useState(false);
  const registerPageOpener = useCallback((opener: SideOpener) => {
    pageOpeners.current = [...pageOpeners.current, opener];
    setPageHasSide(true);
    return () => {
      pageOpeners.current = pageOpeners.current.filter((each) => each !== opener);
      setPageHasSide(pageOpeners.current.length > 0);
    };
  }, []);
  const openToSide = useCallback(
    (chat: SideChat, options?: { at?: "left" | "right" }) => {
      const pageOpener = pageOpeners.current.at(-1);
      if (pageOpener) {
        pageOpener(chat);
        return;
      }
      const swapped = options?.at === undefined ? undefined : options.at === "left";
      update((current) =>
        current.side?.sessionId === chat.sessionId &&
        current.side.workspaceId === chat.workspaceId &&
        (swapped === undefined || swapped === current.swapped)
          ? current
          : {
              ...current,
              side: { workspaceId: chat.workspaceId, sessionId: chat.sessionId },
              swapped: swapped ?? current.swapped,
            },
      );
      focusPane("side");
    },
    [focusPane, update],
  );
  const closeSide = useCallback(() => {
    update((current) => (current.side ? { ...current, side: null } : current));
    setSideSession(null);
    focusPane("main");
  }, [focusPane, update]);
  const swap = useCallback(
    () => update((current) => ({ ...current, swapped: !current.swapped })),
    [update],
  );
  const setWidth = useCallback(
    (width: number) =>
      update((current) =>
        current.width === Math.round(width) ? current : { ...current, width: Math.round(width) },
      ),
    [update],
  );
  // A side chat that isn't shown can't be the focused one.
  useEffect(() => {
    if (!sideShown) focusPane("main");
  }, [focusPane, sideShown]);
  const value = useMemo<Workbench>(
    () => ({
      layout,
      openToSide,
      closeSide,
      swap,
      setWidth,
      focused,
      focusPane,
      focusedPaneRef,
      sideSession,
      setSideSession,
      registerPageOpener,
      pageHasSide,
      sideShown,
      setSideShown,
      sideRoom,
      setSideRoom,
    }),
    [
      closeSide,
      focusPane,
      focused,
      focusedPaneRef,
      layout,
      openToSide,
      pageHasSide,
      registerPageOpener,
      setWidth,
      sideRoom,
      sideSession,
      sideShown,
      swap,
    ],
  );
  const openAvailable = sideRoom || pageHasSide;
  const openAction = useMemo<OpenToSideAction>(
    () => ({ openToSide, available: openAvailable }),
    [openAvailable, openToSide],
  );
  return (
    <OpenToSideContext.Provider value={openAction}>
      <WorkbenchContext.Provider value={value}>{props.children}</WorkbenchContext.Provider>
    </OpenToSideContext.Provider>
  );
}

/** The workbench, where the host provides one. */
export function useWorkbench(): Workbench | null {
  return useContext(WorkbenchContext);
}

/** "Open to the side", where the host provides a workbench. */
export function useOpenToSideAction(): OpenToSideAction | null {
  return useContext(OpenToSideContext);
}

/**
 * While a page with its own side is shown (an app beside its chat), "Open to
 * the side" and dropping a chat open the chat there instead.
 */
export function useSideOpener(opener: SideOpener | null): void {
  const workbench = useWorkbench();
  const latest = useRef(opener);
  latest.current = opener;
  const registerPageOpener = workbench?.registerPageOpener;
  const active = opener !== null;
  useEffect(() => {
    if (!registerPageOpener || !active) return;
    return registerPageOpener((chat) => latest.current?.(chat));
  }, [active, registerPageOpener]);
}

/** Whether "Open to the side" can open a chat on the current page. */
export function canOpenToSide(workbench: Workbench): boolean {
  return workbench.sideRoom || workbench.pageHasSide;
}

/** Whether a drag carries a chat that can open to the side. */
export function dragCarriesChat(dataTransfer: DataTransfer | null): boolean {
  return Boolean(dataTransfer && Array.from(dataTransfer.types).includes(SESSION_DRAG_TYPE));
}

const SIDE_RETURN_KEY = "opengeni:workbench:side-return";
const SIDE_RETURN_TTL_MS = 30 * 60_000;

/**
 * The chat beside is leaving the page for a sign-in or checkout that comes
 * back to it opened alone: remember the page's chat to put back beside it.
 */
export function rememberSideReturn(entry: {
  workspaceId: string;
  pageChatId: string;
  sideChatId: string;
}): void {
  try {
    sessionStorage.setItem(SIDE_RETURN_KEY, JSON.stringify({ ...entry, at: Date.now() }));
  } catch {
    /* Only a convenience. */
  }
}

/**
 * On the chat beside's return, opened alone: the chat that was on the page,
 * to put back beside it. Read once; anything else is forgotten.
 */
export function takeSideReturn(workspaceId: string, chatId: string): string | null {
  try {
    const raw = sessionStorage.getItem(SIDE_RETURN_KEY);
    if (raw === null) return null;
    sessionStorage.removeItem(SIDE_RETURN_KEY);
    const entry = JSON.parse(raw) as Record<string, unknown>;
    if (
      entry.workspaceId !== workspaceId ||
      entry.sideChatId !== chatId ||
      typeof entry.at !== "number" ||
      Date.now() - entry.at > SIDE_RETURN_TTL_MS ||
      !isEntityId(entry.pageChatId) ||
      entry.pageChatId === chatId
    )
      return null;
    return entry.pageChatId;
  } catch {
    return null;
  }
}

/**
 * On each arrival on a chat page: back from a sign-in the chat beside
 * started, the chat that was on the page goes back beside it; otherwise a
 * chat beside that is now the page's own chat leaves the side. The note is
 * read once per arrival, kept in a ref so StrictMode's second effect run (or a
 * layout change from another tab) can't lose it.
 */
export function useSideArrival({
  workbench,
  workspaceId,
  routeChatId,
  sideIsPageChat,
}: {
  workbench: Pick<Workbench, "openToSide" | "closeSide"> | null | undefined;
  workspaceId: string;
  routeChatId: string | null;
  sideIsPageChat: boolean;
}): void {
  const arrival = useRef<{ key: string; back: string | null; applied: boolean } | null>(null);
  const openToSide = workbench?.openToSide;
  const closeSide = workbench?.closeSide;
  const active = Boolean(workbench);
  useEffect(() => {
    if (!active || !routeChatId) return;
    const key = `${workspaceId}:${routeChatId}`;
    let current = arrival.current;
    if (current?.key !== key) {
      current = { key, back: takeSideReturn(workspaceId, routeChatId), applied: false };
      arrival.current = current;
    }
    if (current.back) {
      if (!current.applied) {
        current.applied = true;
        openToSide?.({ workspaceId, sessionId: current.back });
      }
      return;
    }
    if (sideIsPageChat) closeSide?.();
  }, [active, closeSide, openToSide, routeChatId, sideIsPageChat, workspaceId]);
}
