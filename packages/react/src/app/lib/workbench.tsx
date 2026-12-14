// Chats and apps side by side, as the person arranges them: the page (the
// routed chat or app) is one pane among equals, and panes split left, right,
// up or down, nested any way (lib/workbench-layout.ts). A host that has room
// for it (the web and desktop app) mounts `WorkbenchProvider`; without it
// (embeds, phones) there is one pane and "Open to the side" isn't offered.
// The arrangement is remembered per person and workspace on this device.
import type { ChatSession as Session } from "@opengeni/sdk";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type SetStateAction,
} from "react";

import {
  PAGE_PANE_ID,
  SINGLE_PAGE,
  appItem,
  canAddPane,
  closePagePane,
  findLeaf,
  fits,
  carrySizes,
  fitToRoom,
  followRoute,
  isEntityId,
  isSingle,
  leafWithItem,
  leaves,
  movePane as moveLayoutPane,
  newNodeId,
  parseStoredWorkbench,
  placeInWhole,
  removePane,
  replaceItem,
  withAppPage,
  withoutItem,
  resizeSplit,
  sameItem,
  splitPane,
  type DropZone,
  type LayoutNode,
  type PaneItem,
  type StoredWorkbench,
} from "./workbench-layout";

export { isEntityId, PAGE_PANE_ID, type DropZone, type LayoutNode, type PaneItem };

/** What a chat row carries while it is dragged: its id. */
export const SESSION_DRAG_TYPE = "application/x-opengeni-session";
/** And the workspace it is in (an app's too), so a drop opens it there. */
export const SESSION_WORKSPACE_DRAG_TYPE = "application/x-opengeni-session-workspace";
/** What an app's sidebar row carries while it is dragged: its id. */
export const APP_DRAG_TYPE = "application/x-opengeni-app";
/** And, for a sidebar entry of one of the app's pages, that page (`/reports?tab=2`). */
export const APP_HREF_DRAG_TYPE = "application/x-opengeni-app-href";
/** What a pane's header carries while it is dragged: the pane's id. */
export const PANE_DRAG_TYPE = "application/x-opengeni-pane";

/** A dragged thing the workbench can open, read on drop. */
export type WorkbenchDrag =
  | { kind: "item"; item: PaneItem; workspaceId: string | null }
  | { kind: "pane"; paneId: string };

/** The chat a drop carries, or null when it carries none this app opens. */
export function readSessionDrag(
  dataTransfer: Pick<DataTransfer, "getData">,
): { sessionId: string; workspaceId: string | null } | null {
  const sessionId = dataTransfer.getData(SESSION_DRAG_TYPE);
  if (!isEntityId(sessionId)) return null;
  const workspaceId = dataTransfer.getData(SESSION_WORKSPACE_DRAG_TYPE);
  return { sessionId, workspaceId: isEntityId(workspaceId) ? workspaceId : null };
}

/**
 * What a drop carries for the workbench: a pane, a chat or an app (a Site
 * row's JSON payload names its app as `siteId`). Ids from a drop (any page
 * can start a drag) go into API paths, so only id-shaped ones are used.
 */
export function readWorkbenchDrag(
  dataTransfer: Pick<DataTransfer, "getData" | "types">,
): WorkbenchDrag | null {
  const types = Array.from(dataTransfer.types);
  if (types.includes(PANE_DRAG_TYPE)) {
    const paneId = dataTransfer.getData(PANE_DRAG_TYPE);
    return /^[a-z0-9-]{1,40}$/i.test(paneId) ? { kind: "pane", paneId } : null;
  }
  const workspace = dataTransfer.getData(SESSION_WORKSPACE_DRAG_TYPE);
  const workspaceId = isEntityId(workspace) ? workspace.toLowerCase() : null;
  const chat = readSessionDrag(dataTransfer);
  if (chat)
    return {
      kind: "item",
      item: { kind: "chat", sessionId: chat.sessionId.toLowerCase() },
      workspaceId,
    };
  let appId = types.includes(APP_DRAG_TYPE) ? dataTransfer.getData(APP_DRAG_TYPE) : "";
  if (!isEntityId(appId) && types.includes(SITE_ROW_DRAG_TYPE)) {
    try {
      const site = JSON.parse(dataTransfer.getData(SITE_ROW_DRAG_TYPE)) as { siteId?: unknown };
      appId = typeof site?.siteId === "string" ? site.siteId : "";
    } catch {
      appId = "";
    }
  }
  return isEntityId(appId)
    ? {
        kind: "item",
        item: appItem(
          appId,
          types.includes(APP_HREF_DRAG_TYPE) ? dataTransfer.getData(APP_HREF_DRAG_TYPE) : undefined,
        ),
        workspaceId,
      }
    : null;
}

/** A Site row's drag type (components/rail/site-session-group-heading.tsx). */
const SITE_ROW_DRAG_TYPE = "application/x-opengeni-site";

/** Whether a drag carries something the workbench opens: a chat, an app or a pane. */
export function dragCarriesWorkbenchItem(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  const types = Array.from(dataTransfer.types);
  return [SESSION_DRAG_TYPE, APP_DRAG_TYPE, SITE_ROW_DRAG_TYPE, PANE_DRAG_TYPE].some((type) =>
    types.includes(type),
  );
}

/** A chat to open beside the page. */
export type SideChat = { workspaceId: string; sessionId: string };

function storageKey(subjectId: string | null): string {
  return `opengeni.workbench:${subjectId ?? "anonymous"}`;
}

/** The remembered arrangement, or none for anything unreadable. */
export function readStoredWorkbench(subjectId: string | null): StoredWorkbench {
  try {
    const raw = window.localStorage.getItem(storageKey(subjectId));
    return parseStoredWorkbench(raw ? JSON.parse(raw) : null);
  } catch {
    return { v: 2, byWorkspace: {} };
  }
}

function writeStoredWorkbench(subjectId: string | null, stored: StoredWorkbench): void {
  try {
    window.localStorage.setItem(storageKey(subjectId), JSON.stringify(stored));
  } catch {
    // Storage can be off (private windows); the arrangement then lasts this visit.
  }
}

export type Workbench = {
  workspaceId: string;
  /** This workspace's arrangement. */
  layout: LayoutNode;
  /**
   * Changes the arrangement (kept for next time): the panes on screen, or
   * with `whole` the arrangement as saved, panes a smaller window hides
   * included. Closing, resizing and replacing keep hidden panes; a pane
   * added or moved in a smaller window makes what's on screen the
   * arrangement, so what was placed always shows where it was put.
   */
  change: (next: (current: LayoutNode) => LayoutNode, options?: { whole?: boolean }) => void;
  /**
   * Opens `item` at `zone` of pane `target`: in a new pane at that edge, or
   * at the centre in place of what the pane shows. An item another pane
   * already shows moves there instead (at a centre, the two swap). Not for
   * the page's centre with a new item, which the caller opens by navigating.
   */
  open: (item: PaneItem, target: string, zone: DropZone) => void;
  /** Opens a chat beside the pane in use (or shows the pane that has it). */
  openToSide: (chat: SideChat) => void;
  /** Closes a pane other than the page's. */
  closePane: (id: string) => void;
  /**
   * Closes the page's pane: its neighbour takes its place and becomes the
   * page. Returns what the page should now open, or null when it's alone.
   */
  closePagePane: () => PaneItem | null;
  movePane: (id: string, target: string, zone: DropZone) => void;
  resize: (splitId: string, sizes: number[]) => void;
  /** The pane the person last worked in; shortcuts and menus act on it. */
  focused: string;
  focusPane: (id: string) => void;
  /** Reads the focused pane without re-rendering (for event routing). */
  focusedPaneRef: () => string;
  /** Each chat pane's chat, as the pane last read it. */
  paneSessions: Readonly<Record<string, Session | null>>;
  setPaneSession: (id: string, session: SetStateAction<Session | null>) => void;
  /**
   * Whether the panes are shown (the shell reports it: a page that can be
   * split, with room for the arrangement).
   */
  splitShown: boolean;
  setSplitShown: (shown: boolean) => void;
  /** The room the panes have, in CSS pixels (the shell reports it). */
  room: { width: number; height: number } | null;
  setRoom: (room: { width: number; height: number } | null) => void;
};

const WorkbenchContext = createContext<Workbench | null>(null);

/**
 * Only what a chat row needs for "Open to the side", apart from the rest, so
 * the sidebar's rows don't re-render as the panes change focus or a chat
 * beside updates.
 */
export type OpenToSideAction = {
  openToSide: Workbench["openToSide"];
  /** Whether the current page can open a chat to the side. */
  available: boolean;
};

const OpenToSideContext = createContext<OpenToSideAction | null>(null);

const NO_SESSIONS: Readonly<Record<string, Session | null>> = {};

export function WorkbenchProvider(props: {
  /** The person whose arrangement this is; each person's is kept apart. */
  subjectId: string | null;
  /** The workspace on screen; each workspace has its own arrangement. */
  workspaceId?: string | undefined;
  children?: ReactNode;
}) {
  const subjectId = props.subjectId;
  const workspaceId = (props.workspaceId ?? "").toLowerCase();
  const [stored, setStored] = useState<StoredWorkbench>(() => readStoredWorkbench(subjectId));
  const loadedFor = useRef(subjectId);
  useEffect(() => {
    if (loadedFor.current === subjectId) return;
    loadedFor.current = subjectId;
    setStored(readStoredWorkbench(subjectId));
  }, [subjectId]);
  const workspaceRef = useRef(workspaceId);
  workspaceRef.current = workspaceId;
  const [room, setRoomState] = useState<{ width: number; height: number } | null>(null);
  const roomRef = useRef(room);
  roomRef.current = room;
  const saved = stored.byWorkspace[workspaceId] ?? SINGLE_PAGE;
  // What shows is what fits the room: a layout arranged in a bigger window
  // opens with its last panes closed, so every action works on what's seen.
  const layout = useMemo(
    () => (room ? fitToRoom(saved, room.width, room.height) : saved),
    [room, saved],
  );
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const change = useCallback<Workbench["change"]>((next, options) => {
    const workspace = workspaceRef.current;
    setStored((current) => {
      const size = roomRef.current;
      const savedBefore = current.byWorkspace[workspace] ?? SINGLE_PAGE;
      const before =
        size && !options?.whole ? fitToRoom(savedBefore, size.width, size.height) : savedBefore;
      const after = next(before);
      if (after === before) return current;
      // Other windows keep their own workspaces' arrangements: start from
      // what is stored now and replace only this workspace's.
      const latest = readStoredWorkbench(loadedFor.current);
      const byWorkspace = { ...latest.byWorkspace };
      if (isSingle(after)) delete byWorkspace[workspace];
      else byWorkspace[workspace] = after;
      const updated: StoredWorkbench = { v: 2, byWorkspace };
      writeStoredWorkbench(loadedFor.current, updated);
      return updated;
    });
  }, []);
  const [focused, setFocused] = useState<string>(PAGE_PANE_ID);
  const focusedRef = useRef<string>(PAGE_PANE_ID);
  const focusPane = useCallback((id: string) => {
    if (focusedRef.current === id) return;
    focusedRef.current = id;
    setFocused(id);
  }, []);
  const focusedPaneRef = useCallback(() => focusedRef.current, []);
  const [paneSessions, setPaneSessions] = useState(NO_SESSIONS);
  const setPaneSession = useCallback((id: string, action: SetStateAction<Session | null>) => {
    setPaneSessions((current) => {
      const before = current[id] ?? null;
      const session = typeof action === "function" ? action(before) : action;
      return session === before && id in current ? current : { ...current, [id]: session };
    });
  }, []);
  const [splitShown, setSplitShown] = useState(false);
  const setRoom = useCallback((next: { width: number; height: number } | null) => {
    setRoomState((current) =>
      current?.width === next?.width && current?.height === next?.height ? current : next,
    );
  }, []);
  const shownRef = useRef(splitShown);
  shownRef.current = splitShown;
  // A split that doesn't fit the room isn't made.
  const roomFor = useCallback((next: LayoutNode | null): next is LayoutNode => {
    const size = roomRef.current;
    return next !== null && size !== null && fits(next, size.width, size.height);
  }, []);
  const roomForAnother = useCallback(
    (next: LayoutNode | null): next is LayoutNode => canAddPane(next, roomRef.current),
    [],
  );
  // Places something in the whole arrangement when the window then shows
  // exactly the panes it would show placing it on screen; otherwise on
  // screen, where the panes this window hides give way. Either way what was
  // placed shows where it was put, and no item is ever in two panes.
  const place = useCallback(
    (edit: (tree: LayoutNode) => LayoutNode | null, options?: { replaces?: string }) => {
      change((whole) => placeInWhole(whole, roomRef.current, edit, options), { whole: true });
    },
    [change],
  );
  const open = useCallback(
    (item: PaneItem, target: string, zone: DropZone) => {
      const current = layoutRef.current;
      const existing = leafWithItem(current, item);
      if (existing) {
        // Dropped again from an entry for another of its pages: that page.
        const atPage = (tree: LayoutNode) => withAppPage(tree, existing.id, item);
        if (existing.id === target) {
          if (atPage(current) !== current) change((whole) => atPage(whole), { whole: true });
          focusPane(existing.id);
          return;
        }
        const moved = moveLayoutPane(current, existing.id, target, zone);
        if (!roomFor(moved)) return;
        place((tree) => moveLayoutPane(atPage(tree), existing.id, target, zone));
        focusPane(existing.id);
        return;
      }
      if (zone === "center") {
        if (target === PAGE_PANE_ID || !findLeaf(current, target)) return;
        place((tree) => replaceItem(withoutItem(tree, item), target, item), { replaces: target });
        focusPane(target);
        return;
      }
      const id = newNodeId();
      const leaf = { type: "pane" as const, id, item };
      if (!roomForAnother(splitPane(current, target, zone, leaf))) return;
      place((tree) => splitPane(withoutItem(tree, item), target, zone, leaf));
      focusPane(id);
    },
    [change, focusPane, place, roomFor, roomForAnother],
  );
  const openToSide = useCallback(
    (chat: SideChat) => {
      if (chat.workspaceId.toLowerCase() !== workspaceRef.current) return;
      const item: PaneItem = { kind: "chat", sessionId: chat.sessionId.toLowerCase() };
      const current = layoutRef.current;
      const existing = leafWithItem(current, item);
      if (existing) {
        focusPane(existing.id);
        return;
      }
      const from = findLeaf(current, focusedRef.current) ?? findLeaf(current, PAGE_PANE_ID)!;
      const id = newNodeId();
      const leaf = { type: "pane" as const, id, item };
      if (roomForAnother(splitPane(current, from.id, "right", leaf))) {
        place((tree) => splitPane(withoutItem(tree, item), from.id, "right", leaf));
        focusPane(id);
        return;
      }
      // No room for another pane: the chat takes the place of the one beside.
      const other =
        from.id !== PAGE_PANE_ID ? from : leaves(current).find((each) => each.id !== PAGE_PANE_ID);
      if (!other) return;
      place((tree) => replaceItem(withoutItem(tree, item), other.id, item), {
        replaces: other.id,
      });
      focusPane(other.id);
    },
    [focusPane, place, roomForAnother],
  );
  const closePane = useCallback(
    (id: string) => {
      // From the whole arrangement: panes a smaller window hides stay.
      change((whole) => removePane(whole, id), { whole: true });
      setPaneSessions((current) => {
        if (!(id in current)) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
      if (focusedRef.current === id) focusPane(PAGE_PANE_ID);
    },
    [change, focusPane],
  );
  const closePage = useCallback((): PaneItem | null => {
    const shown = layoutRef.current;
    const closed = closePagePane(shown);
    if (!closed) return null;
    // The neighbour on screen takes the page, in the whole arrangement.
    change((whole) => closePagePane(whole, shown)?.root ?? closed.root, { whole: true });
    focusPane(PAGE_PANE_ID);
    return closed.promoted;
  }, [change, focusPane]);
  const movePane = useCallback(
    (id: string, target: string, zone: DropZone) => {
      const moved = moveLayoutPane(layoutRef.current, id, target, zone);
      if (moved === layoutRef.current || !roomFor(moved)) return;
      place((tree) => moveLayoutPane(tree, id, target, zone));
      focusPane(id);
    },
    [focusPane, place, roomFor],
  );
  const resize = useCallback(
    (splitId: string, sizes: number[]) =>
      // On the saved arrangement: panes a smaller window hides keep their place.
      change(
        (whole) => {
          const size = roomRef.current;
          const shown = size ? fitToRoom(whole, size.width, size.height) : whole;
          if (shown === whole) return resizeSplit(whole, splitId, sizes);
          return carrySizes(whole, resizeSplit(shown, splitId, sizes));
        },
        { whole: true },
      ),
    [change],
  );
  // A pane that isn't shown can't be the focused one: once the panes hide,
  // or when the focused pane leaves the arrangement. (A pane just opened is
  // focused before the shell reports the panes shown.)
  useEffect(() => {
    if (!findLeaf(layout, focusedRef.current)) focusPane(PAGE_PANE_ID);
  }, [focusPane, layout]);
  const wasShown = useRef(splitShown);
  useEffect(() => {
    if (wasShown.current && !splitShown) focusPane(PAGE_PANE_ID);
    wasShown.current = splitShown;
  }, [focusPane, splitShown]);
  const value = useMemo<Workbench>(
    () => ({
      workspaceId,
      layout,
      change,
      open,
      openToSide,
      closePane,
      closePagePane: closePage,
      movePane,
      resize,
      focused,
      focusPane,
      focusedPaneRef,
      paneSessions,
      setPaneSession,
      splitShown,
      setSplitShown,
      room,
      setRoom,
    }),
    [
      change,
      closePage,
      closePane,
      focusPane,
      focused,
      focusedPaneRef,
      layout,
      movePane,
      open,
      openToSide,
      paneSessions,
      resize,
      room,
      setPaneSession,
      setRoom,
      splitShown,
      workspaceId,
    ],
  );
  const openAvailable = canOpenToSide(value);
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
 * Whether "Open to the side" can open a chat on the current page: the page
 * can be split and there is room for another pane, or one beside to use.
 */
export function canOpenToSide(
  workbench: Pick<Workbench, "layout" | "room" | "splitShown" | "focused">,
): boolean {
  const room = workbench.room;
  if (!room) return false;
  if (!isSingle(workbench.layout) && !workbench.splitShown) return false;
  const from =
    findLeaf(workbench.layout, workbench.focused) ?? findLeaf(workbench.layout, PAGE_PANE_ID);
  if (!from) return false;
  const probe = splitPane(workbench.layout, from.id, "right", {
    type: "pane",
    id: "probe",
    item: { kind: "chat", sessionId: "00000000-0000-4000-8000-000000000000" },
  });
  return canAddPane(probe, room) || !isSingle(workbench.layout);
}

/**
 * The item a page address shows: a chat, an app (or its Site view). An app
 * keeps its own page (`/apps/<id>/reports` with `at` `?tab=2`, or the Site
 * view's `page` `/reports?tab=2`; see `routeAtOf`), so it opens there if it
 * moves into a pane.
 */
export function routeItemOf(pathname: string, at?: unknown): PaneItem | null {
  const chat = /^\/workspaces\/[^/]+\/sessions\/([^/]+)\/?$/.exec(pathname)?.[1];
  if (chat && isEntityId(chat)) return { kind: "chat", sessionId: chat.toLowerCase() };
  const appPage = /^\/workspaces\/[^/]+\/apps\/([^/]+)(?:\/(.*))?$/.exec(pathname);
  if (appPage && isEntityId(appPage[1])) {
    const rest = typeof at === "string" && /^[?#]/u.test(at) ? at : "";
    return appItem(appPage[1], `/${appPage[2] ?? ""}${rest}`);
  }
  const app = /^\/workspaces\/[^/]+\/(?:apps|sites)\/([^/]+)(?:\/|$)/.exec(pathname)?.[1];
  // The Site view's page is the whole address in the app (checked by appItem).
  if (app && isEntityId(app)) return appItem(app, at);
  return null;
}

/**
 * Where in an app the page's address is, for `routeItemOf`: an app page's
 * `at` (its rest, `?tab=2`) or the Site view's `page` (`/reports?tab=2`),
 * each only on its own route, whatever other keys the address carries.
 */
export function routeAtOf(pathname: string, search: unknown): string | undefined {
  if (!search || typeof search !== "object") return undefined;
  const key = /^\/workspaces\/[^/]+\/sites\//u.test(pathname)
    ? "page"
    : /^\/workspaces\/[^/]+\/apps\//u.test(pathname)
      ? "at"
      : null;
  const value = key ? (search as Record<string, unknown>)[key] : undefined;
  return typeof value === "string" ? value : undefined;
}

/**
 * Whether a page shows beside other panes: chats (a new chat's page too)
 * and apps. Other pages (settings, lists) fill the canvas, and the
 * arrangement comes back with the next chat or app.
 */
export function pageCanSplit(pathname: string): boolean {
  return /^\/workspaces\/[^/]+\/sessions\/?$/.test(pathname) || routeItemOf(pathname) !== null;
}

const SIDE_RETURN_KEY = "opengeni:workbench:side-return";
const SIDE_RETURN_TTL_MS = 30 * 60_000;

/**
 * A chat in a pane is leaving the page for a sign-in or checkout that comes
 * back to it opened alone: remember what the page showed, to put it back.
 */
export function rememberSideReturn(entry: {
  workspaceId: string;
  page: PaneItem;
  sideChatId: string;
}): void {
  try {
    sessionStorage.setItem(SIDE_RETURN_KEY, JSON.stringify({ ...entry, at: Date.now() }));
  } catch {
    /* Only a convenience. */
  }
}

/**
 * On that chat's return, opened alone: what the page showed before, to put
 * back. Read once; anything else is forgotten.
 */
export function takeSideReturn(workspaceId: string, chatId: string): PaneItem | null {
  try {
    const raw = sessionStorage.getItem(SIDE_RETURN_KEY);
    if (raw === null) return null;
    sessionStorage.removeItem(SIDE_RETURN_KEY);
    const entry = JSON.parse(raw) as Record<string, unknown>;
    const page = entry.page as Record<string, unknown> | null | undefined;
    const item: PaneItem | null =
      page?.kind === "chat" && isEntityId(page.sessionId)
        ? { kind: "chat", sessionId: page.sessionId.toLowerCase() }
        : page?.kind === "app" && isEntityId(page.appId)
          ? appItem(page.appId, page.href)
          : null;
    if (
      entry.workspaceId !== workspaceId ||
      entry.sideChatId !== chatId ||
      typeof entry.at !== "number" ||
      Date.now() - entry.at > SIDE_RETURN_TTL_MS ||
      !item ||
      sameItem(item, { kind: "chat", sessionId: chatId.toLowerCase() })
    )
      return null;
    return item;
  } catch {
    return null;
  }
}

/**
 * Keeps the panes in step with the page: when the page opens something
 * another pane already shows, the page takes that pane's place and what the
 * page showed goes where the page was (see `followRoute`). Back from a
 * sign-in a chat in a pane started, what the page showed then comes back
 * beside it. Run on each arrival; StrictMode's second run changes nothing.
 */
export function useWorkbenchRoute({
  workbench,
  pathname,
  at,
}: {
  workbench: Pick<Workbench, "change" | "workspaceId"> | null | undefined;
  pathname: string;
  /** The app page's own rest (`?tab=2`), from the `at` search. */
  at?: unknown;
}): void {
  const routeItem = routeItemOf(pathname, at);
  const key = routeItem
    ? routeItem.kind === "chat"
      ? `chat:${routeItem.sessionId}`
      : `app:${routeItem.appId}`
    : null;
  const previous = useRef<{ workspaceId: string; item: PaneItem | null } | null>(null);
  const change = workbench?.change;
  const workspaceId = workbench?.workspaceId ?? null;
  // Another page of the same app (only its path or query changed) moves
  // nothing, but is what goes beside the page if it later moves.
  const held = previous.current;
  if (held && held.workspaceId === workspaceId && routeItem && sameItem(held.item, routeItem))
    held.item = routeItem;
  useEffect(() => {
    if (!change || workspaceId === null) return;
    const before = previous.current?.workspaceId === workspaceId ? previous.current.item : null;
    previous.current = { workspaceId, item: routeItem };
    if (!routeItem) return;
    const returned =
      before === null && routeItem.kind === "chat"
        ? takeSideReturn(workspaceId, routeItem.sessionId)
        : null;
    // The whole arrangement: a chat a smaller window hides beside the page
    // must not show twice once the window widens again.
    change(
      (current) => {
        const next = followRoute(current, routeItem, before ?? returned);
        // Back from a sign-in whose arrangement is gone: what the page showed
        // comes back beside it all the same.
        if (next === current && returned && !leafWithItem(current, returned))
          return (
            splitPane(current, PAGE_PANE_ID, "right", {
              type: "pane",
              id: newNodeId(),
              item: returned,
            }) ?? current
          );
        return next;
      },
      { whole: true },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [change, key, workspaceId]);
}
