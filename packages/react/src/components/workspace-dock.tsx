import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronsLeftRightIcon,
  FileTextIcon,
  GitCompareArrowsIcon,
  GitPullRequestIcon,
  Maximize2Icon,
  Minimize2Icon,
  PanelRightCloseIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import {
  Group,
  Panel,
  Separator,
  useDefaultLayout,
  usePanelRef,
  type Layout,
  type LayoutChangedMeta,
  type LayoutStorage,
} from "react-resizable-panels";
import { cn } from "../lib/cn";
import { inertProps } from "../lib/inert";
import { useWindowLayerOpen } from "../lib/window-layer";
import { useOpenGeniText } from "../messages/runtime";
import { fitDockTabs } from "./workspace-dock-fit";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";

export type WorkspaceTab = {
  id: string;
  label: ReactNode;
  /** Optional icon used by the compact activity rail. */
  icon?: ReactNode | undefined;
  /** Accessible name when `label` is not plain text. */
  ariaLabel?: string | undefined;
  /** Rendered as the active surface. */
  content: ReactNode;
  /** A small badge after the label (e.g. dirty count, live pill). */
  badge?: ReactNode | undefined;
  /**
   * Shown on the strip while there is room for it, after the tabs that are
   * always there; otherwise listed in the strip's "+" menu until the person
   * opens it, when it stays on the strip, with a close button, until they
   * close it. Omitted: the tab is always on the strip.
   */
  optional?: boolean | undefined;
  /**
   * With `optional`, stays in the "+" menu even when the strip has room (a
   * rarely used panel, such as Settings or Debug) until the person opens it.
   */
  inMenu?: boolean | undefined;
};

export type WorkspaceDockProps = {
  /**
   * One tool at a time: the empty panel is a short list of its tools with
   * their shortcuts, and an open tool shows only its name (to switch tools),
   * maximize and one close, which closes the tool and hides the panel (it
   * opens on the list next time), without a tab strip. With `landing`, the
   * list shows while it is set. Omitted: the tab strip.
   */
  launcher?: boolean | undefined;
  /** With `launcher`, the shortcut shown beside a tool in the list. */
  toolShortcut?: ((toolId: string) => string | undefined) | undefined;
  /** With `launcher`, open this tool; a new requestId repeats it. */
  toolRequest?: { toolId: string; requestId: number } | null | undefined;
  /** The chat / primary pane shown beside the dock. */
  primary: ReactNode;
  tabs: WorkspaceTab[];
  /** Controlled active tab. Falls back to the first tab. */
  activeTab?: string | undefined;
  onActiveTabChange?: ((id: string) => void) | undefined;
  /** Controlled collapsed state for hosts that expose their own dock toggle. */
  collapsed?: boolean | undefined;
  onCollapsedChange?: ((collapsed: boolean) => void) | undefined;
  /** Keep the panel-local Hide workspace control when the host controls collapsed state. */
  showCollapseControl?: boolean | undefined;
  /** A status accessory pinned to the right of the workspace header, left of the
   *  maximize/collapse controls (e.g. the machine-state chip). Renders in both
   *  the docked header and the full-screen overlay header. */
  headerAccessory?: ReactNode | undefined;
  /** Optional host navigation shown at the start of the phone overlay header.
   *  It is intentionally absent from desktop dock chrome. */
  mobileLeadingControl?: ReactNode | undefined;
  /**
   * Essentials only: the header shows the tabs and one menu, and the dock's
   * own controls (maximize, hide) and the header accessory move into that
   * menu. The phone overlay keeps its close button.
   */
  essentials?: boolean | undefined;
  /** With `essentials`, keep the header accessory in the header rather than
   *  the menu (e.g. a machine that is waking or offline). */
  headerAccessoryPinned?: boolean | undefined;
  /** Remembers which optional tabs the person opened, per value (e.g. the
   *  chat's id). Omitted: the dock remembers them while it is mounted. */
  tabScope?: string | undefined;
  /**
   * Nothing has content yet: while every tab is optional and the person has
   * opened none, the dock shows one calm line with a few tabs to open instead
   * of an empty tab.
   */
  landing?: boolean | undefined;
  /** The person closed the last tab on the strip (with `landing`, the dock
   *  goes back to its empty view; the host should stop forcing a tab). */
  onStripEmptied?: (() => void) | undefined;
  /** Persisted layout id (localStorage key) for react-resizable-panels. */
  autoSaveId?: string | undefined;
  /** Default dock width as a percent of the session area. */
  defaultSize?: number | undefined;
  minSize?: number | undefined;
  maxSize?: number | undefined;
  className?: string | undefined;
};

const SERVER_LAYOUT_STORAGE: LayoutStorage = {
  getItem: () => null,
  setItem: () => {},
};

/** `useDefaultLayout` defaults to the ambient `localStorage` identifier when
 * storage is undefined, which throws during SSR. Access can also throw in a
 * browser that blocks storage (sandboxed frames/private policy), so both cases
 * use a stable, non-persisting implementation instead. */
function getLayoutStorage(): LayoutStorage {
  if (typeof window === "undefined") return SERVER_LAYOUT_STORAGE;
  try {
    return window.localStorage;
  } catch {
    return SERVER_LAYOUT_STORAGE;
  }
}

/**
 * The resizable / collapsible / maximizable right-hand Workspace dock. Replaces
 * a fixed grid column: drag the separator to set width, collapse to a thin rail
 * that re-opens on click, and maximize to a full-workspace overlay (Esc /
 * restore button returns). Layout persists via `useDefaultLayout` keyed on
 * `autoSaveId`. Maximize is a mode ABOVE the Group (a `fixed inset-0` overlay) —
 * pushing a Panel to ~100% still fights min sizes and leaves a chat sliver.
 *
 * Below {@link DOCK_OVERLAY_BREAKPOINT} the side-by-side split can't work on a
 * phone-width viewport, so the resizable panels are dropped entirely: the
 * primary pane goes full-width and the dock becomes a full-screen overlay driven
 * by the same `collapsed` / `onCollapsedChange` contract (collapsed → hidden).
 * No drag splitter renders below the breakpoint.
 */
const useDockLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * A panel's claim on the dock's expand: given while the panel shows its own
 * expand (a Site's full window), so the dock does not offer a second,
 * look-alike one beside it.
 */
const PanelExpandContext = createContext<((claimed: boolean) => void) | null>(null);

/**
 * Call from a panel's content while it shows its own expand control. The
 * dock then hides its Maximize for that panel, so the panel has one expand
 * action; the other panels keep the dock's. A maximized dock still shows
 * Restore. Outside a dock this does nothing.
 */
export function useWorkspacePanelOwnsExpand(owns: boolean): void {
  const claim = useContext(PanelExpandContext);
  useDockLayoutEffect(() => {
    if (!claim || !owns) return;
    claim(true);
    return () => claim(false);
  }, [claim, owns]);
}

function PanelExpandScope({
  tabId,
  onClaim,
  children,
}: {
  tabId: string;
  onClaim: (tabId: string, claimed: boolean) => void;
  children: ReactNode;
}) {
  const claim = useMemo(() => (claimed: boolean) => onClaim(tabId, claimed), [onClaim, tabId]);
  return <PanelExpandContext.Provider value={claim}>{children}</PanelExpandContext.Provider>;
}

/**
 * The dock stops being a side column at this width and becomes a full-screen
 * overlay — matches the app's rail-drawer breakpoint (the single `isMobile`
 * source). The package can't read app context, so it detects the width itself.
 */
const DOCK_OVERLAY_BREAKPOINT = 1024;

/** The panel group's layout while the dock is closed. */
const CLOSED_LAYOUT: Layout = { primary: 100, dock: 0 };

/** SSR-safe `(max-width: …)` match; false until mounted, then live. */
function useIsNarrow(maxWidth: number): boolean {
  const [narrow, setNarrow] = useState(false);
  useDockLayoutEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia(`(max-width: ${maxWidth - 1}px)`);
    const update = () => setNarrow(mql.matches);
    update();
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", update);
      return () => mql.removeEventListener("change", update);
    }
    // Legacy Safari.
    mql.addListener(update);
    return () => mql.removeListener(update);
  }, [maxWidth]);
  return narrow;
}

export function WorkspaceDock({
  primary,
  tabs,
  activeTab,
  onActiveTabChange,
  collapsed: collapsedProp,
  onCollapsedChange,
  showCollapseControl = true,
  headerAccessory,
  mobileLeadingControl,
  essentials = false,
  headerAccessoryPinned = false,
  tabScope,
  landing = false,
  launcher = false,
  toolShortcut,
  toolRequest,
  onStripEmptied,
  autoSaveId = "og.session.dock",
  defaultSize = 34,
  minSize = 22,
  maxSize = 70,
  className,
}: WorkspaceDockProps) {
  const msg = useOpenGeniText();
  const narrow = useIsNarrow(DOCK_OVERLAY_BREAKPOINT);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const reopenRef = useRef<HTMLButtonElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const initialNarrowFocusRef = useRef(false);
  const dockPanelRef = usePanelRef();
  const [internalCollapsed, setInternalCollapsed] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [internalTab, setInternalTab] = useState(tabs[0]?.id ?? "");
  // Panels showing their own expand, by tab: counted, so two claims in one
  // panel never cancel each other.
  const [expandClaims, setExpandClaims] = useState<Readonly<Record<string, number>>>({});
  const claimExpand = useCallback((tabId: string, claimed: boolean) => {
    setExpandClaims((previous) => {
      const count = Math.max(0, (previous[tabId] ?? 0) + (claimed ? 1 : -1));
      const next = { ...previous };
      if (count === 0) delete next[tabId];
      else next[tabId] = count;
      return next;
    });
  }, []);
  const collapsed = collapsedProp ?? internalCollapsed;
  // Maximized, or an open overlay in a narrow window, the dock fills the
  // window's content: the host's window chrome steps aside.
  useWindowLayerOpen(maximized || (narrow && !collapsed));
  // The host header remains the stable reopen action. The open panel also owns
  // a local Hide workspace action so a user never has to hunt elsewhere to
  // dismiss it; standalone usage keeps the thin reopen rail as well.
  const hostControlled = collapsedProp !== undefined;
  const previousCollapsedRef = useRef(collapsed);
  const collapsedNowRef = useRef(collapsed);
  collapsedNowRef.current = collapsed;

  // Persisted layout (width split) keyed by autoSaveId.
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    panelIds: ["primary", "dock"],
    storage: getLayoutStorage(),
    id: autoSaveId,
  });
  const expandedDefaultLayout =
    defaultLayout && (defaultLayout.dock ?? 0) > 1 ? defaultLayout : undefined;
  // A panel group reads its starting layout once, when it mounts (on first
  // render, and again whenever the window widens out of the overlay). A
  // closed dock starts closed, so it never shows its saved width for a frame
  // or keeps it as an invisible column.
  const mountLayout = collapsed ? CLOSED_LAYOUT : expandedDefaultLayout;
  const lastExpandedSizeRef = useRef(expandedDefaultLayout?.dock ?? defaultSize);
  const layoutIdentityRef = useRef(autoSaveId);
  if (layoutIdentityRef.current !== autoSaveId) {
    layoutIdentityRef.current = autoSaveId;
    lastExpandedSizeRef.current = expandedDefaultLayout?.dock ?? defaultSize;
  }
  const persistExpandedLayout = useCallback(
    (layout: Layout, meta: LayoutChangedMeta) => {
      // Both supported panel-library versions report 100/0 when the host
      // collapses the dock. Do not replace the last user-selected width with it.
      const dockSize = layout.dock ?? 0;
      if (dockSize <= 1) return;
      lastExpandedSizeRef.current = dockSize;
      onLayoutChanged(layout, meta);
    },
    [onLayoutChanged],
  );

  const requestedTab = activeTab ?? internalTab;
  const tabIds = tabs.map((tab) => tab.id);
  const firstTabId = tabs[0]?.id ?? "";
  const requestedTabIsValid = tabIds.includes(requestedTab);
  const current = requestedTabIsValid ? requestedTab : firstTabId;
  // Optional tabs live in the "+" menu until the person opens one; an opened
  // tab stays on the strip (remembered per scope) until they close it. Only
  // the person's own picks are remembered; a tab the dock lands on by itself
  // shows while it's selected.
  const [opened, setOpened] = useOpenedTabs(tabScope);
  // With the launcher, closing the tool shows the list again (the host's
  // `landing` says so too where it remembers the person's pick).
  const [listRequested, setListRequested] = useState(false);
  useEffect(() => setListRequested(false), [tabScope]);
  const setTab = useCallback(
    (id: string) => {
      setInternalTab(id);
      setListRequested(false);
      if (tabs.some((tab) => tab.id === id && tab.optional))
        setOpened((ids) => (ids.includes(id) ? ids : [...ids, id]));
      onActiveTabChange?.(id);
    },
    [onActiveTabChange, setOpened, tabs],
  );
  const showLanding = launcher
    ? tabs.length > 0 && (landing || listRequested)
    : landing && opened.length === 0 && tabs.length > 0 && tabs.every((tab) => tab.optional);
  // Tabs on the strip whatever the room; optional ones fill what is left.
  const requiredIds = useMemo(
    () =>
      new Set(
        showLanding
          ? []
          : tabs
              .filter((tab) => !tab.optional || opened.includes(tab.id) || tab.id === current)
              .map((tab) => tab.id),
      ),
    [tabs, opened, current, showLanding],
  );
  const fillableIds = useMemo(
    () =>
      new Set(
        showLanding ? [] : tabs.filter((tab) => tab.optional && !tab.inMenu).map((tab) => tab.id),
      ),
    [tabs, showLanding],
  );
  const optionalKey = tabs
    .filter((tab) => tab.optional)
    .map((tab) => tab.id)
    .join("\u0000");
  const optionalIds = useMemo(
    () => new Set(optionalKey ? optionalKey.split("\u0000") : []),
    [optionalKey],
  );
  const [stripRoom, setStripRoom] = useState<StripRoom | null>(null);
  const measureStrip = useCallback(
    (next: StripRoom) =>
      setStripRoom((previous) => (previous && sameStripRoom(previous, next) ? previous : next)),
    [],
  );
  const tabOrderKey = tabs.map((tab) => tab.id).join("\u0000");
  const fit = useMemo(
    () =>
      fitDockTabs({
        order: tabOrderKey ? tabOrderKey.split("\u0000") : [],
        required: requiredIds,
        fillable: fillableIds,
        optional: optionalIds,
        widths: stripRoom?.widths ?? {},
        available: stripRoom?.available ?? 0,
        gap: TAB_GAP,
        closeWidth: stripRoom?.closeWidth ?? 0,
      }),
    [fillableIds, optionalIds, requiredIds, stripRoom, tabOrderKey],
  );
  const shownTabs = useMemo(
    () => tabs.filter((tab) => requiredIds.has(tab.id) || fit.filled.has(tab.id)),
    [fit, requiredIds, tabs],
  );
  // Tabs measured for the strip: everything it may show.
  const measuredTabs = useMemo(
    () => tabs.filter((tab) => requiredIds.has(tab.id) || fillableIds.has(tab.id)),
    [fillableIds, requiredIds, tabs],
  );
  // A tab there only because the person opened (or selected) it can be closed.
  const closableIds = useMemo(
    () =>
      new Set(
        shownTabs.filter((tab) => tab.optional && !fit.natural.has(tab.id)).map((tab) => tab.id),
      ),
    [fit, shownTabs],
  );
  const closeTab = useCallback(
    (id: string) => {
      setOpened((ids) => ids.filter((value) => value !== id));
      if (launcher) {
        // A host that remembers the pick shows the list through `landing`.
        if (onStripEmptied) onStripEmptied();
        else setListRequested(true);
        return;
      }
      const strip = shownTabs.filter((tab) => tab.id !== id);
      if (strip.length === 0 && onStripEmptied) {
        onStripEmptied();
        return;
      }
      if (id !== current) return;
      const index = shownTabs.findIndex((tab) => tab.id === id);
      const next = strip[Math.max(0, index - 1)] ?? tabs.find((tab) => tab.id !== id);
      if (next) setTab(next.id);
    },
    [current, launcher, onStripEmptied, setOpened, setTab, shownTabs, tabs],
  );
  const setCollapsed = useCallback(
    (next: boolean) => {
      setInternalCollapsed((previous) => (previous === next ? previous : next));
      onCollapsedChange?.(next);
    },
    [onCollapsedChange],
  );
  // A tool's shortcut opens it, and the panel with it.
  const handledToolRequest = useRef<number | null>(null);
  useEffect(() => {
    if (!launcher || !toolRequest || handledToolRequest.current === toolRequest.requestId) return;
    handledToolRequest.current = toolRequest.requestId;
    const tool = tabs.find((tab) => tab.id === toolRequest.toolId);
    if (!tool) return;
    setTab(tool.id);
    if (collapsed) setCollapsed(false);
  }, [collapsed, launcher, setCollapsed, setTab, tabs, toolRequest]);

  useDockLayoutEffect(() => {
    if (collapsedProp === undefined) {
      return;
    }
    if (collapsedProp) {
      dockPanelRef.current?.collapse();
      setMaximized(false);
    } else {
      dockPanelRef.current?.resize(`${lastExpandedSizeRef.current}%`);
    }
  }, [collapsedProp, dockPanelRef]);

  // Widening past the overlay breakpoint mounts a fresh panel group at its
  // saved split. A closed dock must stay closed there, not hold its old width
  // as an invisible column beside the chat.
  useDockLayoutEffect(() => {
    if (!narrow && collapsedNowRef.current) dockPanelRef.current?.collapse();
  }, [narrow, dockPanelRef]);

  // Treat the narrow overlay like a real modal: remember the external opener,
  // move focus into the selected tab, and restore it on close. The standalone
  // desktop dock instead focuses its newly-visible reopen rail after collapse.
  useEffect(() => {
    const previous = previousCollapsedRef.current;
    previousCollapsedRef.current = collapsed;
    if (previous === collapsed) return;

    if (!collapsed) {
      const active = document.activeElement;
      const workspaceSurface = rootRef.current?.querySelector<HTMLElement>(
        narrow ? '[role="dialog"]' : "[data-workspace-surface]",
      );
      if (active instanceof HTMLElement && !workspaceSurface?.contains(active)) {
        returnFocusRef.current = active;
      }
      if (narrow) {
        const frame = requestAnimationFrame(() => {
          dockHeaderFocus(rootRef.current?.querySelector<HTMLElement>('[role="dialog"]'))?.focus();
        });
        return () => cancelAnimationFrame(frame);
      }
      return;
    }

    const frame = requestAnimationFrame(() => {
      if (!hostControlled) {
        reopenRef.current?.focus();
        return;
      }
      const target = returnFocusRef.current;
      if (target?.isConnected) {
        target.focus();
        return;
      }
      // A controlled desktop dock can be restored open on the initial render,
      // so there may be no opener to remember. Never leave focus parked on the
      // now-hidden workspace chrome; fall back to the host's primary surface.
      rootRef.current
        ?.querySelector<HTMLElement>(
          '[data-workspace-primary] button:not([disabled]), [data-workspace-primary] a[href], [data-workspace-primary] input:not([disabled]), [data-workspace-primary] textarea:not([disabled]), [data-workspace-primary] select:not([disabled]), [data-workspace-primary] [tabindex]:not([tabindex="-1"])',
        )
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [collapsed, hostControlled, narrow]);

  // On the first narrow render there is no collapsed-state transition to drive
  // focus into the modal: the overlay can already be open at mount. Place focus
  // on its selected tab once, just as we do when an existing overlay is opened.
  useEffect(() => {
    if (!narrow || collapsed || initialNarrowFocusRef.current) return;
    initialNarrowFocusRef.current = true;
    const active = document.activeElement;
    const workspaceSurface = rootRef.current?.querySelector<HTMLElement>('[role="dialog"]');
    if (active instanceof HTMLElement && !workspaceSurface?.contains(active)) {
      returnFocusRef.current = active;
    }
    const frame = requestAnimationFrame(() => {
      dockHeaderFocus(workspaceSurface)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [collapsed, narrow]);

  // Keep the active tab valid if the available tabs change.
  useEffect(() => {
    if (firstTabId && !requestedTabIsValid) {
      setTab(firstTabId);
    }
    // Depend on tab identity, not the tab content objects. Session live events
    // rebuild tab JSX frequently; only id changes can invalidate the active tab.
  }, [firstTabId, requestedTabIsValid, setTab]);

  const collapse = useCallback(() => {
    dockPanelRef.current?.collapse();
    setCollapsed(true);
  }, [dockPanelRef, setCollapsed]);
  const expand = useCallback(() => {
    dockPanelRef.current?.expand();
    setCollapsed(false);
  }, [dockPanelRef, setCollapsed]);

  // Esc restores from maximize (desktop) and closes the mobile overlay. Tab is
  // fenced inside either full-screen surface: both visually cover the host, so
  // keyboard focus must never move into invisible content behind them.
  useEffect(() => {
    const overlayOpen = maximized || (narrow && !collapsed);
    if (!overlayOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (maximized) setMaximized(false);
        else collapse();
        return;
      }
      if (event.key !== "Tab") return;
      const surface = rootRef.current?.querySelector<HTMLElement>(
        narrow ? '[role="dialog"]' : "[data-workspace-surface]",
      );
      if (!surface) return;
      const focusable = Array.from(surface.querySelectorAll<HTMLElement>("*")).filter(
        (element) =>
          element.tabIndex >= 0 &&
          !element.hasAttribute("disabled") &&
          element.getClientRects().length > 0 &&
          getComputedStyle(element).visibility !== "hidden",
      );
      const first = focusable[0];
      const last = focusable.at(-1);
      const active = document.activeElement;
      if (!first || !last) {
        event.preventDefault();
        surface.focus();
        return;
      }
      if (!surface.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if ((event.shiftKey && active === first) || (!event.shiftKey && active === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      // Focus can emerge from a shadow-DOM editor/highlighter host at a point
      // the light-DOM order cannot predict. Repair any escape after the browser
      // performs its default Tab move.
      requestAnimationFrame(() => {
        const next = document.activeElement;
        if (!surface.contains(next)) (event.shiftKey ? last : first).focus();
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [maximized, narrow, collapsed, collapse]);

  // Below the breakpoint the dock is a full-screen overlay, not a resizable
  // column: primary goes full-width and no splitter ever mounts. The overlay is
  // driven by the same `collapsed` contract (collapsed → hidden).
  if (narrow) {
    const overlayTool =
      launcher && !showLanding ? tabs.find((tab) => tab.id === current) : undefined;
    const overlayCloseLabel = overlayTool
      ? msg("workspaceDock.closeTab", { name: tabName(overlayTool) })
      : msg("workspaceDock.hideWorkspace");
    return (
      <div ref={rootRef} className={cn("relative flex h-full min-h-0 w-full min-w-0", className)}>
        <div
          data-workspace-primary
          aria-hidden={!collapsed ? true : undefined}
          className="min-h-0 min-w-0 flex-1"
          {...inertProps(!collapsed)}
        >
          {primary}
        </div>
        <div
          data-workspace-surface
          data-window-layer
          role="dialog"
          aria-modal="true"
          aria-label={msg("workspaceDock.workspace")}
          className="fixed inset-0 z-40 flex flex-col bg-og-bg"
          hidden={collapsed}
          style={{
            // Author utility classes can override the user-agent `[hidden]`
            // rule (for example this surface's `flex` class). Keep an inline
            // display guard so a collapsed mobile workspace is actually gone
            // visually as well as from the accessibility tree.
            display: collapsed ? "none" : undefined,
            paddingTop: "env(safe-area-inset-top)",
            paddingBottom: "env(safe-area-inset-bottom)",
          }}
        >
          <DockChrome
            tabs={tabs}
            shownTabs={shownTabs}
            measuredTabs={measuredTabs}
            closableIds={closableIds}
            onMeasure={measureStrip}
            landing={showLanding}
            launcher={launcher}
            toolShortcut={toolShortcut}
            current={current}
            onTab={setTab}
            onClose={closeTab}
            onExpandClaim={claimExpand}
            leading={mobileLeadingControl}
            accessory={launcher && !headerAccessoryPinned ? undefined : headerAccessory}
            accessoryInMenu={!launcher && essentials && !headerAccessoryPinned}
            controls={
              <ChromeButton
                marker="data-dock-close"
                // As on a wide panel, the launcher's one close closes the
                // open tool and hides the panel, which comes back on its list.
                onClick={() => {
                  if (overlayTool) closeTab(overlayTool.id);
                  collapse();
                }}
                title={overlayCloseLabel}
                label={overlayCloseLabel}
              >
                <XIcon className="size-4" />
              </ChromeButton>
            }
          />
        </div>
        {collapsed && !hostControlled ? (
          <button
            ref={reopenRef}
            type="button"
            onClick={expand}
            title={msg("workspaceDock.openWorkspace")}
            aria-label={msg("workspaceDock.openWorkspace")}
            className="absolute right-3 top-3 z-30 inline-flex size-11 items-center justify-center rounded-og-md border border-og-border bg-og-surface-1 text-og-fg-muted shadow-og-tw-lg transition-colors hover:border-og-border-strong hover:text-og-fg focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent"
            style={{ marginTop: "env(safe-area-inset-top)" }}
          >
            <ChevronsLeftRightIcon className="size-4" aria-hidden />
          </button>
        ) : null}
      </div>
    );
  }

  // A panel with its own expand (a Site's full window) is the one expand
  // there; a maximized dock still offers Restore.
  const showMaximize = maximized || !expandClaims[current];
  const showCollapse = !(hostControlled && !showCollapseControl);
  const currentTab = tabs.find((tab) => tab.id === current);
  // The launcher's one close: the open tool's name, or the panel's when the list shows.
  const launcherCloseLabel =
    showLanding || !currentTab || !showCollapse
      ? msg("workspaceDock.hideWorkspace")
      : msg("workspaceDock.closeTab", { name: tabName(currentTab) });
  // Maximize is one button on the strip (it toggles to Restore), so the menu
  // keeps only Hide.
  const menuActions: DockMenuAction[] = [
    ...(showCollapse
      ? [
          {
            id: "hide",
            label: msg("workspaceDock.hideWorkspace"),
            icon: <PanelRightCloseIcon />,
            onSelect: collapse,
          },
        ]
      : []),
  ];
  const maximizeButton = showMaximize ? (
    <ChromeButton
      onClick={(event) => {
        // Restoring a panel that owns its expand removes this button;
        // keep keyboard focus in the dock instead of dropping it.
        if (maximized && expandClaims[current]) {
          const next =
            (event.currentTarget.nextElementSibling as HTMLElement | null) ??
            dockHeaderFocus(rootRef.current);
          requestAnimationFrame(() => next?.focus());
        }
        setMaximized((m) => !m);
      }}
      title={maximized ? msg("workspaceDock.restoreEsc") : msg("workspaceDock.maximize")}
      label={maximized ? msg("workspaceDock.restoreDock") : msg("workspaceDock.maximizeDock")}
    >
      {maximized ? <Minimize2Icon className="size-3.5" /> : <Maximize2Icon className="size-3.5" />}
    </ChromeButton>
  ) : null;
  const dockChrome = (
    <DockChrome
      tabs={tabs}
      shownTabs={shownTabs}
      measuredTabs={measuredTabs}
      closableIds={closableIds}
      onMeasure={measureStrip}
      landing={showLanding}
      launcher={launcher}
      toolShortcut={toolShortcut}
      current={current}
      onTab={setTab}
      onClose={closeTab}
      onExpandClaim={claimExpand}
      // The launcher's header is the tool's name and its controls; the
      // machine shows there only when it needs attention.
      accessory={launcher && !headerAccessoryPinned ? undefined : headerAccessory}
      accessoryInMenu={!launcher && essentials && !headerAccessoryPinned}
      menuActions={essentials && !launcher ? menuActions : undefined}
      controls={
        launcher ? (
          <>
            {maximizeButton}
            {/* One close: the tool closes and the panel hides with it. */}
            {showCollapse || !showLanding ? (
              <ChromeButton
                marker="data-dock-close"
                onClick={() => {
                  if (!showLanding && currentTab) closeTab(currentTab.id);
                  if (showCollapse) collapse();
                  // A panel that stays open shows its list; the cursor goes there.
                  else requestAnimationFrame(() => dockHeaderFocus(rootRef.current)?.focus());
                }}
                title={launcherCloseLabel}
                label={launcherCloseLabel}
              >
                <XIcon className="size-3.5" />
              </ChromeButton>
            ) : null}
          </>
        ) : essentials ? (
          maximizeButton
        ) : (
          <>
            {maximizeButton}
            {hostControlled && !showCollapseControl ? null : (
              <ChromeButton
                onClick={collapse}
                title={msg("workspaceDock.hideWorkspace")}
                label={msg("workspaceDock.hideWorkspace")}
              >
                <PanelRightCloseIcon className="size-3.5" />
              </ChromeButton>
            )}
          </>
        )
      }
    />
  );

  return (
    <div ref={rootRef} className={cn("relative flex h-full min-h-0 w-full min-w-0", className)}>
      <Group
        orientation="horizontal"
        className="min-h-0 flex-1"
        {...(mountLayout ? { defaultLayout: mountLayout } : {})}
        onLayoutChanged={persistExpandedLayout}
      >
        <Panel id="primary" minSize="30%" className="min-h-0 min-w-0">
          <div
            data-workspace-primary
            aria-hidden={maximized ? true : undefined}
            className="h-full min-h-0 min-w-0"
            {...inertProps(maximized)}
          >
            {primary}
          </div>
        </Panel>

        {!collapsed && (
          <Separator className="group relative z-10 w-1.5 shrink-0 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-og-accent max-[1023px]:-mx-[19px] max-[1023px]:w-11 pointer-coarse:-mx-[19px] pointer-coarse:w-11">
            <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-og-border transition-colors group-hover:bg-og-accent group-focus-visible:bg-og-accent group-data-[separator-state=dragging]:bg-og-accent" />
          </Separator>
        )}

        <Panel
          id="dock"
          panelRef={dockPanelRef}
          collapsible
          collapsedSize="0%"
          defaultSize={`${defaultSize}%`}
          minSize={`${minSize}%`}
          maxSize={`${maxSize}%`}
          onResize={(size, _id, previousSize) => {
            // `asPercentage` is 0..100; treat a near-zero panel as collapsed.
            const isCollapsed = size.asPercentage <= 1;
            const canInferCollapse = collapsedProp === undefined || previousSize !== undefined;
            if (canInferCollapse && isCollapsed !== collapsed) {
              setCollapsed(isCollapsed);
            }
          }}
          className="min-h-0 min-w-0"
        >
          {/* One persistent mount across normal, collapsed, and maximized modes:
              layout changes must never destroy an editor buffer or terminal view. */}
          <div
            data-workspace-surface
            data-window-layer={maximized || undefined}
            role={maximized ? "dialog" : undefined}
            aria-modal={maximized ? true : undefined}
            aria-label={maximized ? msg("workspaceDock.workspace") : undefined}
            aria-hidden={collapsed ? true : undefined}
            className={cn(
              "flex h-full min-h-0 min-w-0 flex-col bg-og-bg",
              maximized ? "fixed inset-0 z-40" : "border-l border-og-border",
              collapsed && "invisible pointer-events-none",
            )}
          >
            {dockChrome}
          </div>
        </Panel>
      </Group>

      {/* Collapsed rail: the standalone fallback re-open affordance. Hidden
          when the host controls collapse — its header remains the stable way in. */}
      {collapsed && !maximized && !hostControlled && (
        <button
          ref={reopenRef}
          type="button"
          onClick={expand}
          title={msg("workspaceDock.openWorkspace")}
          className="absolute inset-y-0 right-0 flex w-6 shrink-0 items-center justify-center border-l border-og-border bg-og-surface-1 text-og-fg-subtle hover:text-og-fg"
        >
          <ChevronsLeftRightIcon className="size-3.5" />
        </button>
      )}
    </div>
  );
}

/** A dock-chrome control button — compact on fine pointers, ≥40px on coarse. */
function ChromeButton({
  onClick,
  title,
  label,
  children,
  marker,
}: {
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  title: string;
  label: string;
  children: ReactNode;
  /** A data attribute name to find the button by, e.g. "data-dock-close". */
  marker?: `data-${string}` | undefined;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={label}
      {...(marker ? { [marker]: "" } : {})}
      className="inline-flex size-7 items-center justify-center rounded-og-sm p-1 transition-colors hover:bg-og-surface-2 hover:text-og-fg focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent max-[1023px]:size-11 pointer-coarse:size-11"
    >
      {children}
    </button>
  );
}

/** A dock control listed in the essentials menu. */
type DockMenuAction = {
  id: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
};

// Opened optional tabs by scope, for the life of the page: coming back to a
// chat shows the tabs the person had opened there.
const OPENED_TABS = new Map<string, readonly string[]>();

/** The strip's room and its tabs' natural widths, measured by the chrome. */
type StripRoom = {
  available: number;
  widths: Readonly<Record<string, number>>;
  /** A tab's extra width with its close button. */
  closeWidth: number;
};

function sameStripRoom(a: StripRoom, b: StripRoom): boolean {
  if (Math.abs(a.available - b.available) >= 1) return false;
  if (Math.abs(a.closeWidth - b.closeWidth) >= 1) return false;
  const keys = Object.keys(a.widths);
  return (
    keys.length === Object.keys(b.widths).length &&
    keys.every((key) => Math.abs((a.widths[key] ?? 0) - (b.widths[key] ?? -1)) < 1)
  );
}

/** The strip's gap between tabs (`gap-0.5`). */
const TAB_GAP = 2;

function useOpenedTabs(
  scope: string | undefined,
): [readonly string[], (update: (ids: readonly string[]) => readonly string[]) => void] {
  const [state, setState] = useState<{ scope: string | undefined; ids: readonly string[] }>(() => ({
    scope,
    ids: (scope !== undefined && OPENED_TABS.get(scope)) || [],
  }));
  const ids =
    state.scope === scope ? state.ids : (scope !== undefined && OPENED_TABS.get(scope)) || [];
  const update = useCallback(
    (fn: (ids: readonly string[]) => readonly string[]) => {
      setState((previous) => {
        const base =
          previous.scope === scope
            ? previous.ids
            : (scope !== undefined && OPENED_TABS.get(scope)) || [];
        const next = fn(base);
        if (next === base && previous.scope === scope) return previous;
        if (scope !== undefined) OPENED_TABS.set(scope, next);
        return { scope, ids: next };
      });
    },
    [scope],
  );
  return [ids, update];
}

function tabName(tab: WorkspaceTab): string {
  return tab.ariaLabel ?? (typeof tab.label === "string" ? tab.label : tab.id);
}

function DockChrome({
  tabs,
  shownTabs,
  measuredTabs,
  closableIds,
  onMeasure,
  landing = false,
  launcher = false,
  toolShortcut,
  current,
  onTab,
  onClose,
  onExpandClaim,
  leading,
  accessory,
  accessoryInMenu = false,
  menuActions,
  controls,
}: {
  /** Every tab; hidden optional tabs stay mounted once visited. */
  tabs: WorkspaceTab[];
  /** The tabs on the strip, in order; the rest are in the menu. */
  shownTabs: WorkspaceTab[];
  /** The tabs the strip may show, measured for the room they need. */
  measuredTabs: WorkspaceTab[];
  /** Tabs on the strip with a close button (opened by the person, not there by room). */
  closableIds: ReadonlySet<string>;
  /** The strip's room and its tabs' widths, as they change. */
  onMeasure: (room: StripRoom) => void;
  /** Show the empty view (nothing has content yet) instead of a tab. */
  landing?: boolean | undefined;
  /** One tool at a time: the list of tools, or the open tool's name, instead of a strip. */
  launcher?: boolean | undefined;
  /** With `launcher`, the shortcut beside the tool at an index. */
  toolShortcut?: ((toolId: string) => string | undefined) | undefined;
  current: string;
  onTab: (id: string) => void;
  /** Close an opened optional tab (back to the "+" menu). */
  onClose: (id: string) => void;
  /** A panel's content shows (or stops showing) its own expand. */
  onExpandClaim: (tabId: string, claimed: boolean) => void;
  /** Host navigation at the start of mobile overlay chrome. */
  leading?: ReactNode | undefined;
  /** A status accessory (machine chip) between the tab strip and the controls. */
  accessory?: ReactNode | undefined;
  /** Show the accessory at the top of the menu instead of in the header. */
  accessoryInMenu?: boolean | undefined;
  /** Dock controls listed at the end of the menu (essentials). */
  menuActions?: DockMenuAction[] | undefined;
  /** Right-aligned chrome controls (maximize / collapse, or the overlay close). */
  controls: ReactNode;
}) {
  const msg = useOpenGeniText();
  const active = tabs.find((t) => t.id === current) ?? tabs[0];
  const tabsetId = useId();
  const tabRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const [visitedTabs, setVisitedTabs] = useState<Set<string>>(() => new Set());
  // A tab picked from the "+" menu takes focus once the menu closes.
  const pickedRef = useRef<string | null>(null);
  const activeId = active?.id ?? "";
  const menuTabs = tabs.filter((tab) => !shownTabs.includes(tab));
  const menuAccessory = accessoryInMenu && accessory ? accessory : null;
  const actions = menuActions ?? [];
  // The empty view offers its first tabs inline; "+" keeps everything else in
  // reach there too.
  const hasMenu =
    !launcher && (menuTabs.length > 0 || actions.length > 0 || menuAccessory !== null);

  // One pill slides under the selected tab. It's positioned directly (no
  // state), so a switch costs no extra render.
  const stripRef = useRef<HTMLDivElement | null>(null);
  const chromeRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const measureRef = useRef<HTMLDivElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pillRef = useRef<HTMLSpanElement | null>(null);
  const shownKey = shownTabs.map((tab) => tab.id).join("\u0000");
  const measuredKey = measuredTabs.map((tab) => tab.id).join("\u0000");
  // The strip's room: the header's width less everything else in it (each at
  // its natural width, so a shrinking chip never makes room that isn't
  // there), and each tab's natural width from a hidden copy of the strip,
  // with a close button and "+" sized as this screen draws them.
  useLayoutEffect(() => {
    const header = headerRef.current;
    const box = measureRef.current;
    if (!header || !box) return;
    const measure = () => {
      const widths: Record<string, number> = {};
      for (const node of box.querySelectorAll<HTMLElement>("[data-dock-tab-measure]")) {
        const id = node.getAttribute("data-dock-tab-measure");
        if (id !== null) widths[id] = node.offsetWidth;
      }
      // The close button replaces part of the tab's end padding with its
      // margin, so the tab grows by the button's own width.
      const closeWidth =
        box.querySelector<HTMLElement>("[data-dock-close-measure]")?.offsetWidth ?? 0;
      const menuWidth =
        box.querySelector<HTMLElement>("[data-dock-menu-measure]")?.offsetWidth ?? 0;
      const style = getComputedStyle(header);
      const gap = Number.parseFloat(style.columnGap) || 0;
      let others = 0;
      let items = 0;
      let hasStrip = false;
      let menuDrawn = false;
      for (const child of Array.from(header.children)) {
        if (!(child instanceof HTMLElement) || child === box) continue;
        items += 1;
        if (child === stripRef.current) {
          hasStrip = true;
          continue;
        }
        if (child === menuTriggerRef.current) menuDrawn = true;
        if (child.hasAttribute("data-dock-spacer")) continue;
        // Unshrunk for the reading: a truncating chip counts at full width.
        const shrink = child.style.flexShrink;
        child.style.flexShrink = "0";
        others += Math.max(child.offsetWidth, child.scrollWidth);
        child.style.flexShrink = shrink;
      }
      if (!hasStrip) items += 1;
      if (!menuDrawn) {
        items += 1;
        others += menuWidth;
      }
      const padding =
        (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
      onMeasure({
        available: Math.floor(header.clientWidth - padding - others - gap * Math.max(0, items - 1)),
        widths,
        closeWidth,
      });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    // The header, the measuring copy and everything else in the header (a
    // chip turning pinned, controls changing, "+" appearing).
    const observeAll = () => {
      observer.disconnect();
      observer.observe(header);
      if (box.firstElementChild) observer.observe(box.firstElementChild);
      for (const child of Array.from(header.children)) {
        if (child !== box && child !== stripRef.current) observer.observe(child);
      }
    };
    observeAll();
    const mutations =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            observeAll();
            measure();
          });
    mutations?.observe(header, { childList: true });
    return () => {
      observer.disconnect();
      mutations?.disconnect();
    };
  }, [measuredKey, onMeasure]);
  useLayoutEffect(() => {
    const strip = stripRef.current;
    const pill = pillRef.current;
    if (!strip || !pill) return;
    const measure = () => {
      const node = strip.querySelector<HTMLElement>(
        `[data-dock-tab-item="${CSS.escape(current)}"]`,
      );
      pill.style.opacity = node ? "1" : "0";
      // Tabs that don't fit scroll; a soft edge shows there are more.
      const overflow = strip.scrollWidth > strip.clientWidth + 1;
      if (overflow) strip.setAttribute("data-overflow", "");
      else strip.removeAttribute("data-overflow");
      if (!node) return;
      pill.style.width = `${node.offsetWidth}px`;
      pill.style.transform = `translateX(${node.offsetLeft}px)`;
      if (overflow) {
        const left = node.offsetLeft;
        const right = left + node.offsetWidth;
        if (left < strip.scrollLeft) strip.scrollLeft = left - 8;
        else if (right > strip.scrollLeft + strip.clientWidth)
          strip.scrollLeft = right - strip.clientWidth + 24;
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [current, shownKey]);

  useEffect(() => {
    if (!activeId || landing) return;
    setVisitedTabs((previous) => {
      if (previous.has(activeId)) return previous;
      const next = new Set(previous);
      next.add(activeId);
      return next;
    });
  }, [activeId, landing]);

  const activateTab = (index: number) => {
    const tab = shownTabs[index];
    if (!tab) {
      return;
    }
    onTab(tab.id);
    tabRefs.current.get(tab.id)?.focus();
  };

  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (shownTabs.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % shownTabs.length;
    else if (event.key === "ArrowLeft")
      nextIndex = (index - 1 + shownTabs.length) % shownTabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = shownTabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    activateTab(nextIndex);
  };

  return (
    <div
      ref={chromeRef}
      data-dock-chrome
      className="flex h-full min-h-0 min-w-0 flex-col bg-og-bg [--og-color-bg:var(--og-color-canvas)] [--color-bg:var(--og-color-canvas)] [--og-diff-separator:color-mix(in_oklch,var(--og-color-fg)_4%,transparent)]"
    >
      <div
        ref={headerRef}
        className={cn(
          "relative min-h-11 shrink-0 items-center gap-1 px-2 shadow-[inset_0_-1px_0_color-mix(in_oklch,var(--og-color-border)_70%,transparent)] max-[1023px]:min-h-12",
          // The empty view needs no header unless it carries controls.
          landing && !leading && !controls && !hasMenu ? "hidden" : "flex",
        )}
      >
        {/* Each tab the strip may show, at its natural width, for measuring
            only: never seen, focused or read. */}
        <div
          ref={measureRef}
          aria-hidden
          {...inertProps(true)}
          data-dock-tab-measures=""
          className="pointer-events-none invisible absolute top-0 left-0 h-0 w-0 overflow-hidden"
        >
          <div className="flex w-max">
            {measuredTabs.map((tab) => (
              <span
                key={tab.id}
                data-dock-tab-measure={tab.id}
                className="flex shrink-0 items-center gap-1.5 px-3 text-[12.5px] font-medium tracking-[-0.005em]"
              >
                {tab.icon ? <span className="flex size-3.5 shrink-0" /> : null}
                <span className="max-w-[12rem] truncate whitespace-nowrap">{tab.label}</span>
                {tab.badge ? <span className="shrink-0">{tab.badge}</span> : null}
              </span>
            ))}
            <span
              data-dock-close-measure=""
              className="inline-flex size-4 shrink-0 max-[1023px]:size-8 pointer-coarse:size-8"
            />
            <span
              data-dock-menu-measure=""
              className="inline-flex size-7 shrink-0 max-[1023px]:size-11 pointer-coarse:size-11"
            />
          </div>
        </div>
        {leading ? <div className="flex shrink-0 items-center">{leading}</div> : null}
        {launcher && !landing && active ? (
          <DockToolSwitcher
            tabs={tabs}
            current={active}
            toolShortcut={toolShortcut}
            onSwitch={onTab}
          />
        ) : null}
        {!launcher && shownTabs.length > 0 ? (
          <div
            ref={stripRef}
            className="relative flex min-w-0 items-center gap-0.5 overflow-x-auto py-1.5 [scrollbar-width:none] max-[1023px]:py-0.5 pointer-coarse:py-0.5 data-[overflow]:[mask-image:linear-gradient(to_right,black_calc(100%-24px),transparent)]"
            role="tablist"
            aria-label={msg("workspaceDock.workspacePanels")}
            aria-orientation="horizontal"
          >
            <span
              ref={pillRef}
              aria-hidden
              data-dock-tab-pill=""
              className="pointer-events-none absolute inset-y-1.5 left-0 max-[1023px]:inset-y-0.5 pointer-coarse:inset-y-0.5 w-0 rounded-full bg-og-surface-2 opacity-0 shadow-[inset_0_1px_0_color-mix(in_oklch,var(--og-color-fg)_8%,transparent),0_0_0_1px_color-mix(in_oklch,var(--og-color-fg)_7%,transparent),0_6px_18px_-8px_color-mix(in_oklch,var(--og-color-accent)_45%,transparent)] transition-[transform,width] duration-200 ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none"
            />
            {shownTabs.map((tab, index) => {
              const selected = tab.id === current;
              const tabIndex = tabs.indexOf(tab);
              const closable = closableIds.has(tab.id);
              return (
                <div
                  key={tab.id}
                  data-dock-tab-item={tab.id}
                  className={cn(
                    "group/tab relative z-[1] flex shrink-0 items-center rounded-full transition-colors duration-200",
                    selected ? "text-og-fg" : "text-og-fg-muted hover:text-og-fg",
                  )}
                >
                  <button
                    ref={(node) => {
                      tabRefs.current.set(tab.id, node);
                    }}
                    id={`${tabsetId}-tab-${tabIndex}`}
                    type="button"
                    role="tab"
                    aria-label={tabName(tab)}
                    aria-selected={selected}
                    aria-controls={`${tabsetId}-panel-${tabIndex}`}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => onTab(tab.id)}
                    onKeyDown={(event) => onTabKeyDown(event, index)}
                    data-dock-tab={tab.id}
                    className={cn(
                      "flex min-h-7 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium tracking-[-0.005em] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-og-accent max-[1023px]:min-h-11 pointer-coarse:min-h-11",
                      closable && "pr-1.5",
                    )}
                  >
                    {tab.icon ? (
                      <span
                        className={cn(
                          "flex size-3.5 shrink-0 items-center justify-center transition-colors duration-200 [&>svg]:size-3.5",
                          selected ? "text-og-fg" : "text-og-fg-subtle",
                        )}
                        aria-hidden
                      >
                        {tab.icon}
                      </span>
                    ) : null}
                    <span
                      data-contrast-audited
                      className="max-w-[12rem] truncate whitespace-nowrap"
                    >
                      {tab.label}
                    </span>
                    {tab.badge ? <span className="shrink-0">{tab.badge}</span> : null}
                  </button>
                  {closable ? (
                    <button
                      type="button"
                      aria-label={msg("workspaceDock.closeTab", {
                        name: tabName(tab),
                      })}
                      title={msg("workspaceDock.closeTab", {
                        name: tabName(tab),
                      })}
                      onClick={() => {
                        onClose(tab.id);
                        // Keep focus in the dock: the selected tab, else the
                        // empty view's first choice, else "+".
                        requestAnimationFrame(() => {
                          const strip = stripRef.current;
                          const target =
                            strip?.querySelector<HTMLElement>(
                              '[role="tab"][aria-selected="true"]',
                            ) ??
                            chromeRef.current?.querySelector<HTMLElement>(
                              "[data-dock-landing-tab]",
                            ) ??
                            menuTriggerRef.current;
                          target?.focus();
                        });
                      }}
                      data-dock-tab-close={tab.id}
                      className={cn(
                        "mr-1.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full text-og-fg-subtle transition-opacity hover:bg-og-surface-3 hover:text-og-fg focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent group-hover/tab:opacity-100 max-[1023px]:size-8 pointer-coarse:size-8 pointer-coarse:opacity-100",
                        selected ? "opacity-100" : "opacity-0",
                      )}
                    >
                      <XIcon className="size-3" aria-hidden />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
        {hasMenu ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                ref={menuTriggerRef}
                type="button"
                title={msg("workspaceDock.more")}
                aria-label={msg("workspaceDock.more")}
                data-dock-menu
                className="my-auto inline-flex size-7 shrink-0 items-center justify-center rounded-full text-og-fg-subtle transition-[color,background-color,transform] duration-200 hover:bg-og-surface-2 hover:text-og-fg focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent data-[state=open]:rotate-45 data-[state=open]:bg-og-surface-2 data-[state=open]:text-og-fg motion-reduce:transition-none max-[1023px]:size-11 pointer-coarse:size-11"
              >
                <PlusIcon className="size-4" aria-hidden />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="min-w-[12rem]"
              onCloseAutoFocus={(event) => {
                const picked = pickedRef.current;
                pickedRef.current = null;
                if (!picked) return;
                event.preventDefault();
                requestAnimationFrame(() => tabRefs.current.get(picked)?.focus());
              }}
            >
              {menuAccessory ? (
                <>
                  <div className="px-2 py-1.5 text-og-fg-muted" data-dock-menu-accessory>
                    {menuAccessory}
                  </div>
                  {menuTabs.length > 0 || actions.length > 0 ? <DropdownMenuSeparator /> : null}
                </>
              ) : null}
              {menuTabs.map((tab) => (
                <DropdownMenuItem
                  key={tab.id}
                  data-dock-menu-tab={tab.id}
                  onSelect={() => {
                    pickedRef.current = tab.id;
                    onTab(tab.id);
                  }}
                >
                  <span
                    className="flex size-4 shrink-0 items-center justify-center text-og-fg-subtle [&>svg]:size-4"
                    aria-hidden
                  >
                    {tab.icon}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{tab.label}</span>
                </DropdownMenuItem>
              ))}
              {actions.length > 0 && menuTabs.length > 0 ? <DropdownMenuSeparator /> : null}
              {actions.map((action) => (
                <DropdownMenuItem
                  key={action.id}
                  data-dock-menu-action={action.id}
                  onSelect={action.onSelect}
                >
                  <span
                    className="flex size-4 shrink-0 items-center justify-center text-og-fg-subtle [&>svg]:size-3.5"
                    aria-hidden
                  >
                    {action.icon}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{action.label}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        <div data-dock-spacer="" className="min-w-0 flex-1" />
        {accessory && !menuAccessory ? (
          <div className="my-auto min-w-0 shrink text-og-fg-muted">{accessory}</div>
        ) : null}
        {controls ? (
          <div className="my-auto flex shrink-0 items-center gap-0.5 text-og-fg-subtle">
            {controls}
          </div>
        ) : null}
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
        {landing && launcher ? (
          <DockLauncher
            tabs={tabs}
            toolShortcut={toolShortcut}
            onPick={(id) => {
              onTab(id);
              // The cursor follows to the open tool's name, as it would to its tab.
              requestAnimationFrame(() => dockHeaderFocus(chromeRef.current)?.focus());
            }}
          />
        ) : landing ? (
          <DockLanding
            choices={menuTabs}
            onPick={(id) => {
              pickedRef.current = id;
              onTab(id);
              requestAnimationFrame(() => tabRefs.current.get(id)?.focus());
            }}
          />
        ) : null}
        {tabs.length > 0 ? (
          tabs.map((tab, index) => {
            const selected = tab.id === activeId && !landing;
            const shouldMount = selected || visitedTabs.has(tab.id);
            return (
              <div
                key={tab.id}
                id={`${tabsetId}-panel-${index}`}
                // The launcher draws no tabs, so its tools are named by their own name.
                {...(!launcher && shownTabs.includes(tab)
                  ? { "aria-labelledby": `${tabsetId}-tab-${index}` }
                  : { "aria-label": tabName(tab) })}
                // The fade replays whenever the panel is shown again (a CSS
                // animation restarts when `hidden` lifts); a static class keeps
                // the switch from mutating the panel's class, which ancestor
                // observers (portal token styles) would react to.
                className="h-full min-h-0 min-w-0 overflow-hidden animate-in fade-in-0 duration-150 motion-reduce:animate-none"
                hidden={!selected}
                role="tabpanel"
              >
                {shouldMount ? (
                  <PanelExpandScope tabId={tab.id} onClaim={onExpandClaim}>
                    {tab.content}
                  </PanelExpandScope>
                ) : null}
              </div>
            );
          })
        ) : (
          <div
            className="h-full min-h-0 min-w-0"
            aria-label={msg("workspaceDock.workspace")}
            role="tabpanel"
          />
        )}
      </div>
    </div>
  );
}

// The surfaces the empty view offers first; the rest stay in "+".
const LANDING_FIRST = ["files", "terminal", "browser"];

/**
 * Where the cursor goes in the panel's header: the selected tab, the open
 * tool's name (launcher), else the first tool in the launcher's list.
 */
function dockHeaderFocus(root: ParentNode | null | undefined): HTMLElement | null {
  return (
    root?.querySelector<HTMLElement>(
      '[role="tab"][aria-selected="true"], [data-dock-tool-current], [data-dock-launcher] [data-dock-landing-tab]',
    ) ?? null
  );
}

/**
 * The open tool's name, plain (never a filled tab), which switches tools.
 */
function DockToolSwitcher({
  tabs,
  current,
  toolShortcut,
  onSwitch,
}: {
  tabs: WorkspaceTab[];
  current: WorkspaceTab;
  toolShortcut?: ((toolId: string) => string | undefined) | undefined;
  onSwitch: (id: string) => void;
}) {
  const msg = useOpenGeniText();
  return (
    <div className="flex min-w-0 items-center gap-0.5" data-dock-tool-switcher="">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-dock-tool-current={current.id}
            aria-label={`${tabName(current)}. ${msg("workspaceDock.switchTool")}`}
            className="flex min-h-7 min-w-0 items-center gap-1.5 rounded-og-md px-1.5 text-[13px] font-medium text-og-fg hover:bg-og-surface-1 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent max-[1023px]:min-h-11 pointer-coarse:min-h-11"
          >
            <span className="truncate">{current.label}</span>
            {current.badge ? <span className="shrink-0">{current.badge}</span> : null}
            <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-og-fg-subtle" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-[14rem]">
          {tabs.map((tab) => {
            const shortcut = toolShortcut?.(tab.id);
            return (
              <DropdownMenuItem
                key={tab.id}
                data-dock-menu-tab={tab.id}
                aria-current={tab.id === current.id ? "true" : undefined}
                onSelect={() => {
                  if (tab.id !== current.id) onSwitch(tab.id);
                }}
              >
                <span
                  aria-hidden
                  className="flex size-4 shrink-0 items-center justify-center text-og-fg-subtle [&>svg]:size-4"
                >
                  {tab.icon}
                </span>
                <span className="min-w-0 flex-1 truncate">{tab.label}</span>
                {tab.id === current.id ? (
                  <CheckIcon aria-hidden className="size-3.5" />
                ) : shortcut ? (
                  <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut>
                ) : null}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** The empty panel: its tools, one quiet line each, with their shortcuts. */
function DockLauncher({
  tabs,
  toolShortcut,
  onPick,
}: {
  tabs: WorkspaceTab[];
  toolShortcut?: ((toolId: string) => string | undefined) | undefined;
  onPick: (id: string) => void;
}) {
  const msg = useOpenGeniText();
  return (
    <div
      data-dock-launcher=""
      // Scrolls in a short window; auto margins centre the list only when it fits.
      className="flex h-full min-h-0 flex-col overflow-y-auto px-6 pt-4 pb-10 animate-in fade-in-0 duration-200 motion-reduce:animate-none"
    >
      <ul
        aria-label={msg("workspaceDock.workspacePanels")}
        className="mx-auto my-auto flex w-full max-w-[17rem] shrink-0 flex-col gap-0.5"
      >
        {tabs.map((tab) => {
          const shortcut = toolShortcut?.(tab.id);
          return (
            <li key={tab.id}>
              <button
                type="button"
                data-dock-landing-tab={tab.id}
                onClick={() => onPick(tab.id)}
                className="flex h-9 w-full items-center gap-3 rounded-[10px] px-3 text-og-sm text-og-fg transition-colors hover:bg-og-surface-1 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent motion-reduce:transition-none pointer-coarse:h-11"
              >
                <span
                  aria-hidden
                  className="flex size-4 shrink-0 items-center justify-center text-og-fg-muted [&>svg]:size-4"
                >
                  {tab.icon}
                </span>
                <span className="min-w-0 flex-1 truncate text-left">{tab.label}</span>
                {tab.badge ? <span className="shrink-0">{tab.badge}</span> : null}
                {shortcut ? (
                  <kbd className="shrink-0 font-og-sans text-og-xs tracking-wide text-og-fg-subtle max-[1023px]:hidden pointer-coarse:hidden">
                    {shortcut}
                  </kbd>
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Nothing has content yet: one calm line and a few tabs to open. */
function DockLanding({
  choices,
  onPick,
}: {
  choices: WorkspaceTab[];
  onPick: (id: string) => void;
}) {
  const msg = useOpenGeniText();
  const ranked = [...choices].sort((a, b) => {
    const rank = (tab: WorkspaceTab) => {
      const index = LANDING_FIRST.indexOf(tab.id);
      return index === -1 ? LANDING_FIRST.length : index;
    };
    return rank(a) - rank(b);
  });
  const shown = ranked.slice(0, 3);
  return (
    <div
      data-dock-landing=""
      className="flex h-full min-h-0 flex-col items-center justify-center gap-5 px-6 pb-10 text-center animate-in fade-in-0 duration-300 motion-reduce:animate-none"
    >
      <div aria-hidden className="relative h-[72px] w-36">
        <span className="absolute left-2 top-4 flex size-12 -rotate-[14deg] items-center justify-center rounded-[14px] bg-og-surface-1 text-og-status-idle shadow-[inset_0_1px_0_color-mix(in_oklch,var(--og-color-fg)_7%,transparent),0_0_0_1px_color-mix(in_oklch,var(--og-color-fg)_5%,transparent)]">
          <GitCompareArrowsIcon className="size-[18px]" />
        </span>
        <span className="absolute right-2 top-4 flex size-12 rotate-[14deg] items-center justify-center rounded-[14px] bg-og-surface-1 text-og-charge shadow-[inset_0_1px_0_color-mix(in_oklch,var(--og-color-fg)_7%,transparent),0_0_0_1px_color-mix(in_oklch,var(--og-color-fg)_5%,transparent)]">
          <FileTextIcon className="size-[18px]" />
        </span>
        <span className="absolute left-1/2 top-0 flex size-14 -translate-x-1/2 items-center justify-center rounded-og-tw-2xl bg-og-surface-2 text-og-fg shadow-[inset_0_1px_0_color-mix(in_oklch,var(--og-color-fg)_10%,transparent),0_0_0_1px_color-mix(in_oklch,var(--og-color-fg)_6%,transparent),0_14px_30px_-12px_color-mix(in_oklch,var(--og-color-accent)_60%,transparent)]">
          <GitPullRequestIcon className="size-5" />
        </span>
      </div>
      <div className="flex max-w-[30ch] flex-col gap-1.5">
        <p className="text-og-md font-semibold tracking-[-0.01em] text-og-fg">
          {msg("workspaceDock.emptyTitle")}
        </p>
        <p className="text-og-sm leading-relaxed text-og-fg-muted">
          {msg("workspaceDock.emptyBody")}
        </p>
      </div>
      {shown.length > 0 ? (
        <div className="flex flex-wrap items-center justify-center gap-1.5">
          {shown.map((tab) => (
            <button
              key={tab.id}
              type="button"
              data-dock-landing-tab={tab.id}
              onClick={() => onPick(tab.id)}
              className="inline-flex min-h-8 items-center gap-1.5 rounded-full bg-og-surface-1 px-3 text-og-xs font-medium text-og-fg-muted shadow-[inset_0_0_0_1px_color-mix(in_oklch,var(--og-color-fg)_8%,transparent)] transition-colors duration-200 hover:bg-og-surface-2 hover:text-og-fg focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent motion-reduce:transition-none pointer-coarse:min-h-11"
            >
              {tab.icon ? (
                <span
                  aria-hidden
                  className="flex size-3.5 items-center justify-center text-og-fg-subtle [&>svg]:size-3.5"
                >
                  {tab.icon}
                </span>
              ) : null}
              {tab.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
