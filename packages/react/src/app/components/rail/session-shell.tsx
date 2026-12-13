import { requestSessionArchive } from "../../lib/archive-session";
// The session shell every session surface renders: the left rail (fixed and
// resizable on desktop, an overlay drawer on phones), the canvas top strip with
// the session header on session routes, and the canvas itself. Surface-owned
// sections (workspace switcher, navigation extras, footer, banners) come in as
// slots, so the web app and embeds share one shell and differ only in what they
// put in it.
import type { ChatSession as SessionSummary } from "@opengeni/sdk";
import { MenuIcon, MessagesSquareIcon, Settings2Icon } from "lucide-react";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  lazy,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  Suspense,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { toast } from "../../lib/toast";

import { findPickerRow } from "../../../model-policy";
import { sessionDisplayTitle, withLineageAutomationFacts } from "../../../session-list-model";
import { useLastStartedTurnPolicy } from "../../../hooks/use-last-started-turn-policy";
import { useSessionLineage } from "../../../hooks/use-session-lineage";
import { Wordmark, WordmarkMark } from "../brand-mark";
import { SessionHeader } from "./session-header";
import { SessionAccessSlot } from "./session-access-slot";
import { SessionStartupProvider } from "../../../lib/session-startup";
import { inertProps } from "../../../lib/inert";
import { useWindowLayerIsOpen } from "../../../lib/window-layer";
import {
  requestSessionUsageLimitEditor,
  sessionUsageLimitCapability,
} from "../../lib/session-usage-limit";
import { RAIL_DEFAULT_WIDTH, RAIL_MAX_WIDTH, RAIL_MIN_WIDTH, useRail } from "./rail-context";
import { RailSurface, ShellRail } from "./rail-surface";
import { CollapsedSessionsButton, SessionList } from "./session-list";
import {
  PrimaryNav,
  RailHeader,
  SessionShellSlotsContext,
  type SessionShellSlots,
} from "./rail-sections";

export {
  PrimaryNav,
  RailHeader,
  SessionShellSlotsProvider,
  type SessionShellSlots,
} from "./rail-sections";
import { SessionComputeIndicator } from "../session/sandbox-switcher";
import { SubscriptionAccountIndicator } from "../session/subscription-account-indicator";
import { subscriptionAccountProvider } from "../session/subscription-account";
import { Button } from "../../../ui/button";
import { segmentedOptionClassName, segmentedTrackClassName } from "../../../ui/segmented-styles";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "../../../ui/sheet";
import { TooltipProvider } from "../../../ui/tooltip";
import { Link, useNavigate, useRouterState } from "../../lib/navigation";
import { useWorkspaceModelCatalog } from "../../lib/use-workspace-model-catalog";
import { desktopPlatform } from "../../lib/desktop";
import { chatHeaderInWindowBar, isSessionRoutePath } from "../../lib/window-bar-row";
import { useWindowBarRow, WindowBarPageTitle, windowBarRowActive } from "../window-bar";
import { useAppContext } from "../../app-context";
import { isIntelligenceEffort } from "../../lib/session-tools";
import { useSessionRepliesMute } from "../../lib/inbox";
import { appViewerKey } from "../../lib/viewer-key";
import { useSessionAdminAccess } from "../session/session-admin-access";
import { applySessionArchiveProjection } from "../../lib/session-pagination";
import { notifySessionListChanged } from "../../lib/session-list-invalidation";
import type { Session } from "../../types";
import { cn } from "../../lib/utils";
import { useSessionUiFeature } from "../../lib/session-ui-features";
import { PaneUiEvents } from "../../lib/pane-ui-events";
import { useUiEventTarget } from "../../lib/ui-events";
import {
  canOpenToSide,
  dragCarriesChat,
  MAIN_PANE_MIN_WIDTH,
  readSessionDrag,
  SIDE_PANE_MIN_WIDTH,
  useSideArrival,
  useWorkbench,
  type Workbench,
} from "../../lib/workbench";
import { userErrorText } from "../../../ui/api-error";

const SideChatPane = lazy(() => import("./side-chat-pane"));

/** The rail body — shared between the fixed desktop column and the mobile drawer. */
export function RailBody() {
  const rail = useRail();
  const { switcher, mobileWorkspacePanel, railFooter, layout } =
    useContext(SessionShellSlotsContext);
  const [mobileSection, setMobileSection] = useState<"sessions" | "workspace">("sessions");
  const sessionsTabRef = useRef<HTMLButtonElement>(null);
  const workspaceTabRef = useRef<HTMLButtonElement>(null);
  // Unique per app, so two apps on one page never share these ids.
  const mobileNavId = `mobile-nav-${useId().replaceAll(":", "")}`;
  useEffect(() => {
    if (rail.drawerOpen) setMobileSection("sessions");
  }, [rail.drawerOpen]);
  const moveMobileTab = (section: "sessions" | "workspace") => {
    setMobileSection(section);
    window.requestAnimationFrame(() =>
      (section === "sessions" ? sessionsTabRef : workspaceTabRef).current?.focus(),
    );
  };
  return (
    <RailSurface data-rail>
      <div
        data-rail-scroll-viewport
        className="relative z-0 min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain"
      >
        <div className="flex min-h-full flex-col">
          <RailHeader />

          {rail.collapsed ? switcher : null}

          {rail.isMobile && mobileWorkspacePanel ? (
            <>
              <div
                role="tablist"
                aria-label="Navigation section"
                onKeyDown={(event) => {
                  if (event.key === "ArrowLeft" || event.key === "Home") {
                    event.preventDefault();
                    moveMobileTab("sessions");
                  } else if (event.key === "ArrowRight" || event.key === "End") {
                    event.preventDefault();
                    moveMobileTab("workspace");
                  }
                }}
                className={cn("mx-3 mt-3 grid shrink-0 grid-cols-2", segmentedTrackClassName)}
              >
                <button
                  ref={sessionsTabRef}
                  id={`${mobileNavId}-tab-sessions`}
                  type="button"
                  role="tab"
                  aria-selected={mobileSection === "sessions"}
                  aria-controls={`${mobileNavId}-panel-sessions`}
                  tabIndex={mobileSection === "sessions" ? 0 : -1}
                  onClick={() => setMobileSection("sessions")}
                  className={cn(
                    "flex h-10 items-center justify-center gap-2 text-sm",
                    segmentedOptionClassName(mobileSection === "sessions"),
                  )}
                >
                  <MessagesSquareIcon className="size-4" />
                  Sessions
                </button>
                <button
                  ref={workspaceTabRef}
                  id={`${mobileNavId}-tab-workspace`}
                  type="button"
                  role="tab"
                  aria-selected={mobileSection === "workspace"}
                  aria-controls={`${mobileNavId}-panel-workspace`}
                  tabIndex={mobileSection === "workspace" ? 0 : -1}
                  onClick={() => setMobileSection("workspace")}
                  className={cn(
                    "flex h-10 items-center justify-center gap-2 text-sm",
                    segmentedOptionClassName(mobileSection === "workspace"),
                  )}
                >
                  <Settings2Icon className="size-4" />
                  Workspace
                </button>
              </div>
              {mobileSection === "sessions" ? (
                <div
                  id={`${mobileNavId}-panel-sessions`}
                  role="tabpanel"
                  aria-labelledby={`${mobileNavId}-tab-sessions`}
                  className="mt-2 flex shrink-0 flex-col"
                >
                  <PrimaryNav />
                  {layout}
                  <SessionList />
                </div>
              ) : (
                <div
                  id={`${mobileNavId}-panel-workspace`}
                  role="tabpanel"
                  aria-labelledby={`${mobileNavId}-tab-workspace`}
                  className="mt-2 flex shrink-0 flex-col border-t border-border pt-2"
                >
                  {mobileWorkspacePanel}
                </div>
              )}
            </>
          ) : (
            <>
              {/* Sessions are the primary object. Workspace administration remains
              secondary on desktop and becomes its own screen on phones. */}
              <PrimaryNav />
              {rail.collapsed ? null : layout}
              <div className="mt-2 flex shrink-0 flex-col">
                {rail.collapsed ? <CollapsedSessionsButton /> : <SessionList />}
              </div>
            </>
          )}
        </div>
      </div>
      {/* Keep the persistent controls above the scroll viewport, including
          session-row actions with their own stacking levels. The footer is a
          sibling of the clipped viewport, so it can stay transparent and let
          the rail glow run to the bottom edge. */}
      {railFooter ? (
        <div data-rail-footer className="relative z-10 shrink-0 border-t border-border">
          {railFooter}
        </div>
      ) : null}
    </RailSurface>
  );
}

/**
 * The drag handle on the expanded rail's right edge. A quiet, wide-ish hit area
 * straddling the border: at rest it's invisible (the border is the only line);
 * on hover it thickens into a stronger line, and while dragging it wears the
 * brand tint. Double-click snaps back to the default width. Keyboard users get
 * the collapse toggle elsewhere; this is a pointer affordance (hidden from the
 * a11y tree beyond its separator role + label).
 */
function RailResizeHandle({
  onStart,
  active,
}: {
  onStart: (event: ReactPointerEvent) => void;
  active: boolean;
}) {
  const rail = useRail();
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      onPointerDown={onStart}
      onDoubleClick={() => rail.setWidth(RAIL_DEFAULT_WIDTH)}
      className="group absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize touch-none select-none"
    >
      <span
        className={cn(
          "absolute inset-y-0 right-1 w-px transition-[width,background-color] duration-150",
          active
            ? "w-0.5 bg-brand/70"
            : "bg-transparent group-hover:w-0.5 group-hover:bg-border-strong",
        )}
      />
    </div>
  );
}

const NO_SLOTS: SessionShellSlots = {};

export function SessionShell({
  children,
  slots = NO_SLOTS,
}: {
  children: ReactNode;
  slots?: SessionShellSlots | undefined;
}) {
  return (
    <SessionShellSlotsContext.Provider value={slots}>
      <SessionShellFrame>{children}</SessionShellFrame>
    </SessionShellSlotsContext.Provider>
  );
}

/**
 * In the macOS app a chat's header is the window bar's row, as in native Mac
 * apps: its title and actions sit beside the traffic lights and the sidebar
 * toggle, and the canvas, the rounded panel, starts under the bar as on every
 * other page (the `[data-window-bar-row]` rules in the app's stylesheet).
 */
function SessionShellFrame({ children }: { children: ReactNode }) {
  const rail = useRail();
  const chatList = useSessionUiFeature("chatList");
  const context = useAppContext();
  const { canvasBanners, windowBarSection } = useContext(SessionShellSlotsContext);
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const headerInWindowBar = chatHeaderInWindowBar({
    platform: desktopPlatform,
    mobile: rail.isMobile,
    session: Boolean(context.session),
    pathname,
  });
  const canvasRef = useRef<HTMLDivElement | null>(null);
  // Every other page's title line is the bar's row instead, as on a chat.
  const pageTitleInWindowBar =
    windowBarRowActive({ platform: desktopPlatform, mobile: rail.isMobile }) &&
    !isSessionRoutePath(pathname);
  // Focus returns here when the mobile drawer closes (D9.1): the drawer is a
  // controlled Sheet with no in-tree trigger, so radix can't restore focus on
  // its own — we point it back at the hamburger that opened it.
  const hamburgerRef = rail.drawerTriggerRef;

  // Live width while the reader drags the resize handle. Held locally (not in
  // context) so we don't write localStorage on every pointer move — the chosen
  // width is committed once on pointer-up. `null` means "not resizing".
  const [liveWidth, setLiveWidth] = useState<number | null>(null);
  const resizing = liveWidth !== null;
  // Teardown for an in-progress drag (remove window listeners + reset body
  // styles). Held in a ref so an unmount / route change MID-DRAG can run it —
  // otherwise the listeners and the col-resize cursor / no-select body styles
  // linger until an unrelated pointer release elsewhere.
  const endResizeRef = useRef<(() => void) | null>(null);
  const startResize = useCallback(
    (event: ReactPointerEvent) => {
      // Ignore anything but a primary-button / touch drag.
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = rail.width;
      const clamp = (w: number) =>
        Math.min(RAIL_MAX_WIDTH, Math.max(RAIL_MIN_WIDTH, Math.round(w)));
      setLiveWidth(startWidth);
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
      const onMove = (moveEvent: PointerEvent) =>
        setLiveWidth(clamp(startWidth + (moveEvent.clientX - startX)));
      const teardown = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        endResizeRef.current = null;
      };
      const onUp = (upEvent: PointerEvent) => {
        rail.setWidth(clamp(startWidth + (upEvent.clientX - startX)));
        setLiveWidth(null);
        teardown();
      };
      endResizeRef.current = teardown;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [rail],
  );
  // Unmount / route-change mid-drag: run the drag teardown so listeners and
  // body styles never leak.
  useEffect(() => () => endResizeRef.current?.(), []);

  // Close the mobile drawer on route change.
  useEffect(() => {
    if (rail.drawerOpen) {
      rail.setDrawerOpen(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  // Chats side by side (lib/workbench.tsx), where the host has room for them.
  const workbenchFeature = useSessionUiFeature("workbench");
  const workbenchContext = useWorkbench();
  const workbench = workbenchFeature && chatList && !rail.isMobile ? workbenchContext : null;
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [rowWidth, setRowWidth] = useState(0);
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row || !workbench) return;
    setRowWidth(row.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setRowWidth(row.clientWidth));
    observer.observe(row);
    return () => observer.disconnect();
  }, [workbench !== null]); // eslint-disable-line react-hooks/exhaustive-deps
  const railWidth =
    chatList && !rail.isMobile ? (rail.collapsed ? 56 : (liveWidth ?? rail.width)) : 0;
  const roomBesideRail = rowWidth - railWidth;
  const routeChatId = /\/sessions\/([^/]+)/.exec(pathname)?.[1] ?? null;
  const side = workbench?.layout.side ?? null;
  // A chat page wide enough for two chats has room for one to the side.
  const sideRoom =
    workbench !== null &&
    routeChatId !== null &&
    roomBesideRail >= MAIN_PANE_MIN_WIDTH + SIDE_PANE_MIN_WIDTH;
  const sideChat =
    workbench &&
    side &&
    sideRoom &&
    side.workspaceId === rail.workspaceId &&
    side.sessionId !== routeChatId
      ? side
      : null;
  const setSideShown = workbenchContext?.setSideShown;
  const setSideRoom = workbenchContext?.setSideRoom;
  // Opening the chat beside on its own page ends the pair: kept in the
  // layout, it would come back beside whatever page opens next.
  const sideIsPageChat =
    workbench !== null &&
    side !== null &&
    side.workspaceId === rail.workspaceId &&
    side.sessionId === routeChatId;
  useSideArrival({ workbench, workspaceId: rail.workspaceId, routeChatId, sideIsPageChat });
  useEffect(() => {
    setSideShown?.(sideChat !== null);
  }, [setSideShown, sideChat !== null]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setSideRoom?.(sideRoom);
  }, [setSideRoom, sideRoom]);
  useEffect(
    () => () => {
      setSideShown?.(false);
      setSideRoom?.(false);
    },
    [setSideRoom, setSideShown],
  );
  // A chat dragged from the sidebar opens beside the page's chat, or in an
  // app's own chat panel.
  const dropTarget = workbench !== null && canOpenToSide(workbench);
  // In the macOS app the page chat's header, lifted into the window bar,
  // stays over its own pane: it follows the canvas's edges as the panes
  // resize or swap.
  const windowBarRow = useWindowBarRow(canvasRef, headerInWindowBar || pageTitleInWindowBar, {
    reserveRight: sideChat !== null,
    layoutKey: sideChat && workbench?.layout.swapped ? "swapped" : "",
  });

  const canvas = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{children}</div>
  );

  return (
    <TooltipProvider delayDuration={300}>
      <div
        ref={rowRef}
        className="flex h-full min-h-0 w-full flex-1 overflow-hidden"
        // Lets page chrome and host styles follow the rail without a
        // document-wide `:has()` selector.
        data-rail-collapsed={chatList && !rail.isMobile && rail.collapsed ? "true" : undefined}
      >
        {/* Fixed desktop rail — user-resizable when expanded. */}
        {chatList && !rail.isMobile ? (
          <ShellRail
            as="nav"
            aria-label="Primary"
            data-collapsed={rail.collapsed}
            style={rail.collapsed ? undefined : { width: resizing ? liveWidth! : rail.width }}
            className={cn(
              // Animate the collapse/expand toggle, but never while dragging — a
              // transition there would lag the handle behind the pointer.
              !resizing && "motion-safe:transition-[width] motion-safe:duration-150",
              rail.collapsed && "w-[56px]",
            )}
          >
            <RailBody />
            {/* The drag handle only exists on the expanded desktop rail; the
                collapsed strip and the mobile drawer are fixed-width. */}
            {!rail.collapsed ? <RailResizeHandle onStart={startResize} active={resizing} /> : null}
          </ShellRail>
        ) : null}

        {/* Mobile overlay drawer. */}
        {chatList && rail.isMobile ? (
          <Sheet open={rail.drawerOpen} onOpenChange={rail.setDrawerOpen}>
            <SheetContent
              side="left"
              showCloseButton={false}
              aria-label="Session navigation"
              className="w-screen max-w-none gap-0 p-0 sm:w-[380px] sm:max-w-[90vw]"
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                rail.restoreDrawerFocus();
              }}
            >
              <SheetTitle className="sr-only">Session navigation</SheetTitle>
              <SheetDescription className="sr-only">
                Browse workspace sessions or open Workspace.
              </SheetDescription>
              <nav aria-label="Primary" className="h-full">
                <RailBody />
              </nav>
            </SheetContent>
          </Sheet>
        ) : null}

        {/* Main canvas. */}
        <div
          ref={canvasRef}
          data-canvas
          {...windowBarRow}
          data-pane-unfocused={sideChat && workbench?.focused === "side" ? "" : undefined}
          style={sideChat && workbench ? { order: 2 } : undefined}
          className="group/pane relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          onPointerDownCapture={workbench ? () => workbench.focusPane("main") : undefined}
          onFocusCapture={workbench ? () => workbench.focusPane("main") : undefined}
        >
          <WindowBarPageTitle
            enabled={pageTitleInWindowBar}
            section={pageTitleInWindowBar ? (windowBarSection?.(pathname) ?? null) : null}
          >
            <SessionStartupProvider session={context.session}>
              {/* Always the same element, so crossing the phone width never
                  remounts the page; without a workbench it passes through. */}
              <PaneUiEvents
                pane="main"
                enabled={workbench !== null}
                focusedPane={workbench?.focusedPaneRef ?? mainPaneFocused}
              >
                <CanvasTopStrip hamburgerRef={hamburgerRef} />
                {canvasBanners ? (
                  <CoveredByWindowLayer>{canvasBanners}</CoveredByWindowLayer>
                ) : null}
                {canvas}
              </PaneUiEvents>
            </SessionStartupProvider>
          </WindowBarPageTitle>
          {dropTarget ? (
            <SideDropZone
              workbench={workbench}
              workspaceId={rail.workspaceId}
              pageChatId={routeChatId}
              canvasRef={canvasRef}
            />
          ) : null}
        </div>
        {sideChat && workbench ? (
          <Suspense fallback={null}>
            <SideChatPane
              chat={sideChat}
              workbench={workbench}
              maxWidth={roomBesideRail - MAIN_PANE_MIN_WIDTH}
            />
          </Suspense>
        ) : null}
      </div>
    </TooltipProvider>
  );
}

/** Without a workbench, the page's chat is the only pane. */
const mainPaneFocused = () => "main" as const;

/**
 * A drag that leaves the page or is dropped elsewhere (another window, a row
 * that vanished mid-drag) may never send this page `dragend` or `drop`; with
 * no `dragover` for this long the cover lifts, so it never blocks clicks.
 */
const SIDE_DROP_IDLE_MS = 1000;

/**
 * While a chat from the sidebar is dragged, the page's right half offers to
 * open it there, beside the page's chat (or in an app's own chat panel).
 * During the drag a clear cover lies over the page, so an app's frame or a
 * preview never takes the drop; the composer's file drops are untouched,
 * since no chat is being dragged then.
 */
export function SideDropZone({
  workbench,
  workspaceId,
  pageChatId = null,
  canvasRef,
}: {
  workbench: Workbench;
  workspaceId: string;
  /** The chat already on the page, which a drop leaves where it is. */
  pageChatId?: string | null | undefined;
  canvasRef: RefObject<HTMLDivElement | null>;
}) {
  const [dragging, setDragging] = useState(false);
  const [over, setOver] = useState(false);
  const pageChat = useRef(pageChatId);
  pageChat.current = pageChatId;
  useEffect(() => {
    let idle: ReturnType<typeof setTimeout> | undefined;
    // A drag of the page's own chat, which has nowhere to go, so offers no side.
    let pageChatDrag = false;
    const reset = () => {
      clearTimeout(idle);
      pageChatDrag = false;
      setDragging(false);
      setOver(false);
    };
    const keepAlive = () => {
      clearTimeout(idle);
      idle = setTimeout(reset, SIDE_DROP_IDLE_MS);
    };
    // The row marks the drag as a chat's only in its own handler, after this
    // capture listener, so the row itself says a chat is being dragged.
    const onDragStart = (event: DragEvent) => {
      const target = event.target;
      const row =
        target instanceof Element ? target.closest("[data-session-row][draggable=true]") : null;
      if (!row) return;
      pageChatDrag = row.getAttribute("data-session-row") === pageChat.current;
      if (pageChatDrag) return;
      setDragging(true);
      keepAlive();
    };
    const onDragEnter = (event: DragEvent) => {
      if (pageChatDrag || !dragCarriesChat(event.dataTransfer)) return;
      setDragging(true);
      keepAlive();
    };
    const onDragOver = (event: DragEvent) => {
      if (!pageChatDrag && dragCarriesChat(event.dataTransfer)) keepAlive();
    };
    // Reset once the drop has been handled: a capture listener would
    // re-render (and remove the cover) before the cover's own drop handler.
    window.addEventListener("dragstart", onDragStart, true);
    window.addEventListener("dragenter", onDragEnter, true);
    window.addEventListener("dragover", onDragOver, true);
    window.addEventListener("dragend", reset);
    window.addEventListener("drop", reset);
    window.addEventListener("blur", reset);
    return () => {
      clearTimeout(idle);
      window.removeEventListener("dragstart", onDragStart, true);
      window.removeEventListener("dragenter", onDragEnter, true);
      window.removeEventListener("dragover", onDragOver, true);
      window.removeEventListener("dragend", reset);
      window.removeEventListener("drop", reset);
      window.removeEventListener("blur", reset);
    };
  }, []);
  if (!dragging) return null;
  const overRightHalf = (event: ReactDragEvent) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    return rect ? event.clientX >= rect.left + rect.width / 2 : false;
  };
  return (
    <div
      data-side-drop-cover=""
      className="absolute inset-0 z-40"
      onDragOver={(event) => {
        const right = overRightHalf(event);
        setOver(right);
        if (!right) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        setOver(false);
      }}
      onDrop={(event) => {
        const dragged = readSessionDrag(event.dataTransfer);
        const right = overRightHalf(event);
        setDragging(false);
        setOver(false);
        if (!dragged || !right) return;
        event.preventDefault();
        // A chat from another workspace (dragged in from another window)
        // can't sit beside this one.
        if (dragged.workspaceId && dragged.workspaceId !== workspaceId) return;
        // The page's own chat is already open; dropping it keeps the chat beside.
        if (dragged.sessionId === pageChatId) return;
        workbench.openToSide({ workspaceId, sessionId: dragged.sessionId }, { at: "right" });
      }}
    >
      {over ? (
        <div
          data-side-drop-zone=""
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-2 right-2 flex w-[calc(50%-0.75rem)] items-center justify-center rounded-lg border border-brand/40 bg-brand/5 text-sm text-fg-muted motion-safe:animate-in motion-safe:fade-in-0"
        >
          Open to the side
        </div>
      ) : null}
    </div>
  );
}

/**
 * The host's banners sit under the top strip, outside the workspace dock, so
 * like the strip they take no tap or focus while a full-window layer covers
 * them. `contents` keeps the wrapper out of the layout.
 */
function CoveredByWindowLayer({ children }: { children: ReactNode }) {
  const covered = useWindowLayerIsOpen();
  return (
    <div className="contents" aria-hidden={covered || undefined} {...inertProps(covered)}>
      {children}
    </div>
  );
}

/**
 * The slim canvas top strip. On mobile it always shows (hamburger + brand). On
 * session routes it also carries the session title/status, the connection and
 * lock pills, and the inspector toggle — moved here from the old top header.
 */
function CanvasTopStrip({ hamburgerRef }: { hamburgerRef: RefObject<HTMLButtonElement | null> }) {
  const rail = useRail();
  const chatList = useSessionUiFeature("chatList");
  const brand = useSessionUiFeature("brand");
  const context = useAppContext();
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const showSessionActions = Boolean(context.session) && isSessionRoutePath(pathname);
  const sharedFeed = useSyncExternalStore(
    context.sessionEventFeedStore.subscribe,
    context.sessionEventFeedStore.getSnapshot,
    context.sessionEventFeedStore.getSnapshot,
  );
  const sessionEvents =
    sharedFeed && sharedFeed.sessionId === context.session?.id ? sharedFeed.events : [];
  // The route owns the only session stream. An empty shared feed is still an
  // authoritative shared feed, so this header can never fall back to self-streaming.
  const lineage = useSessionLineage(context.session?.id ?? null, {
    events: sessionEvents,
    pollIntervalMs: 30_000,
    viewer: appViewerKey(context),
  });
  const ancestors = lineage.lineage?.ancestors ?? [];
  // Under a full-window layer the phone strip takes no tap or focus either.
  const coveredByWindowLayer = useWindowLayerIsOpen();

  // On desktop, the strip only renders when there is something to show.
  if (!rail.isMobile && !showSessionActions) {
    return null;
  }

  const hamburger =
    chatList && rail.isMobile ? (
      <Button
        ref={hamburgerRef}
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Open navigation"
        onClick={() => {
          // On phones the workspace inspector is also a full-screen surface.
          // Make the two overlays mutually exclusive instead of stacking one
          // modal beneath another and trapping the navigation out of sight.
          context.setInspectorOpen(false);
          rail.setDrawerOpen(true);
        }}
        className="size-11"
      >
        <MenuIcon className="size-4" />
      </Button>
    ) : null;

  // Session route: the full identity + status header (its own bar). The live
  // sandbox switcher and codex indicator flow in as slots so the header stays a
  // pure, screenshot-testable component.
  if (showSessionActions && context.session) {
    return (
      <SessionRouteHeader
        session={withLineageAutomationFacts(context.session, lineage.lineage)}
        ancestors={ancestors}
        lineageLoading={lineage.loading}
        lineageError={lineage.error}
        events={sessionEvents}
        hamburger={hamburger}
      />
    );
  }

  // Mobile, off a session route: the slim brand strip. A host without
  // Opengeni's brand keeps only the menu button, or no strip at all.
  if (!brand && !hamburger) return null;
  return (
    <header
      aria-hidden={coveredByWindowLayer || undefined}
      {...inertProps(coveredByWindowLayer)}
      className="flex h-12 shrink-0 items-center gap-3 border-b border-border bg-canvas/75 px-3 backdrop-blur sm:px-4"
    >
      {hamburger}
      {brand ? (
        <Link
          to="/workspaces/$workspaceId/sessions"
          params={{ workspaceId: rail.workspaceId }}
          className="flex items-center gap-2 text-fg"
        >
          <WordmarkMark className="w-5" tileClassName="size-6" />
          <Wordmark className="text-[17px]" />
        </Link>
      ) : null}
      {/* A page's own controls at the strip's end (an app page's chat button). */}
      <div data-canvas-strip-end="" className="ml-auto flex items-center empty:hidden" />
    </header>
  );
}

/** Session-route header: last-admitted model·effort, not the composer next pick. */
function SessionRouteHeader({
  session,
  ancestors,
  lineageLoading,
  lineageError,
  events,
  hamburger,
}: {
  session: Session;
  ancestors: SessionSummary[];
  lineageLoading: boolean;
  lineageError: Error | null;
  events: import("@opengeni/sdk").SessionEvent[];
  hamburger: ReactNode;
}) {
  const uiEvents = useUiEventTarget("document");
  const rail = useRail();
  const context = useAppContext();
  const lastStarted = useLastStartedTurnPolicy(session.id, {
    events,
    pollIntervalMs: 15_000,
    includeServingModel: true,
  });
  const lastStartedModel = lastStarted.policy?.model;
  const lastStartedReasoningEffort = isIntelligenceEffort(lastStarted.policy?.reasoningEffort)
    ? lastStarted.policy.reasoningEffort
    : undefined;
  const lastStartedLatencyMode = lastStarted.policy?.latencyMode;
  // Wait for last-started fetch before trusting session.model — creation default
  // can be a different rail than the newest admitted turn.
  const policyReady = !lastStarted.loading;
  const displayModelId = policyReady ? lastStartedModel || session.model : session.model;
  const navigate = useNavigate();
  const catalog = useWorkspaceModelCatalog(session.workspaceId);
  const selectedRow = findPickerRow(catalog.rows, displayModelId);
  const policyLoading = lastStarted.loading || catalog.loading;
  const accountProvider = subscriptionAccountProvider(displayModelId, selectedRow?.catalog);
  const repliesMute = useSessionRepliesMute(session);
  const sessionAdminAccess = useSessionAdminAccess(session);
  const adminAccess = useSessionUiFeature("adminAccess") ? sessionAdminAccess : null;
  const dock = useSessionUiFeature("dock");
  const archiveInFlight = useRef(false);
  const onArchiveRef = useRef<((target: Session, archived: boolean) => Promise<void>) | null>(null);
  const onArchive = useCallback(
    async (target: Session, archived: boolean) => {
      if (archiveInFlight.current) return;
      const accepted = context.captureWorkspaceInvocation(target.workspaceId);
      if (!accepted) return;
      archiveInFlight.current = true;
      try {
        const updated = await requestSessionArchive(
          context,
          target,
          archived,
          sessionDisplayTitle(target),
          (next) => void onArchiveRef.current?.(target, next),
        );
        if (!updated) return;
        if (!context.ownsWorkspaceInvocation(target.workspaceId, accepted)) return;
        context.setSession((current) =>
          current?.id === updated.id && current.workspaceId === updated.workspaceId
            ? applySessionArchiveProjection(current, updated)
            : current,
        );
        notifySessionListChanged({
          workspaceId: target.workspaceId,
          sessionId: target.id,
          archived: updated.archived,
        });
      } catch (error) {
        if (!context.ownsWorkspaceInvocation(target.workspaceId, accepted)) return;
        toast.error(archived ? "Couldn't archive the chat." : "Couldn't undo the archive.", {
          description: userErrorText(error),
        });
      } finally {
        archiveInFlight.current = false;
      }
    },
    [context],
  );
  onArchiveRef.current = onArchive;

  return (
    <SessionHeader
      session={session}
      ancestors={ancestors}
      onOpenAutomations={
        session.hasSchedules
          ? () =>
              void navigate({
                to: "/workspaces/$workspaceId/automations",
                params: { workspaceId: session.workspaceId },
                search: { targetSessionId: session.id },
              })
          : null
      }
      lineageLoading={lineageLoading}
      lineageError={lineageError}
      connectionState={context.connectionState}
      status={session.status}
      keyAuthRequired={context.keyAuthRequired}
      onForgetAccessKey={context.forgetAccessKey}
      inspectorOpen={context.inspectorOpen}
      inspectorHint={context.inspectorHint === true}
      onToggleInspector={
        dock
          ? () => {
              if (!context.inspectorOpen && rail.isMobile) rail.setDrawerOpen(false);
              context.setInspectorOpen((open) => !open);
            }
          : undefined
      }
      onRename={context.updateSessionTitle}
      onPin={(target, pinned) =>
        context.updateSessionPin(target.workspaceId, target.id, pinned, target.pinVersion ?? 0)
      }
      onUpdateProfile={context.updateSessionProfile}
      onMakeAgent={() =>
        void navigate({
          to: "/workspaces/$workspaceId/agents/new",
          params: { workspaceId: session.workspaceId },
          search: { sourceSessionId: session.id },
        })
      }
      onArchive={onArchive}
      repliesMute={repliesMute}
      adminAccess={adminAccess}
      onOpenUsageLimit={
        // The editor lives in the session panel's Settings tab.
        sessionUsageLimitCapability(context.clientConfig) === "absent" || !dock
          ? null
          : () => requestSessionUsageLimitEditor(uiEvents)
      }
      leading={hamburger}
      lastStartedModel={lastStartedModel}
      lastStartedReasoningEffort={lastStartedReasoningEffort}
      lastStartedLatencyMode={lastStartedLatencyMode}
      billingClass={selectedRow?.billingClass}
      modelLabel={selectedRow?.label}
      modelLogoUrl={selectedRow?.catalog.logoUrl}
      policyLoading={policyLoading}
      accessSlot={<SessionAccessSlot session={session} events={events} />}
      sandboxSlot={
        <SessionComputeIndicator sessionId={session.id} sandboxBackend={session.sandboxBackend} />
      }
      accountSlot={
        policyReady && accountProvider ? (
          <SubscriptionAccountIndicator
            workspaceId={session.workspaceId}
            sessionId={session.id}
            organizationId={
              context.workspaces.find((candidate) => candidate.id === session.workspaceId)
                ?.accountId ?? null
            }
            provider={accountProvider}
            servingTurnId={lastStarted.policy?.turnId}
            events={events}
          />
        ) : null
      }
    />
  );
}
