// The session shell every session surface renders: the left rail (fixed and
// resizable on desktop, an overlay drawer on phones), the canvas top strip with
// the session header on session routes, and the canvas itself. Surface-owned
// sections (workspace switcher, navigation extras, footer, banners) come in as
// slots, so the web app and embeds share one shell and differ only in what they
// put in it. Where the host has a workbench, the canvas holds the page's pane
// and, side by side, the panes the person opened beside it.
import { MenuIcon, MessagesSquareIcon, Settings2Icon } from "lucide-react";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  lazy,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  Suspense,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { withLineageAutomationFacts } from "../../../session-list-model";
import { useSessionLineage } from "../../../hooks/use-session-lineage";
import { Wordmark, WordmarkMark } from "../brand-mark";
import { SessionStartupProvider } from "../../../lib/session-startup";
import { inertProps } from "../../../lib/inert";
import { useWindowLayerIsOpen } from "../../../lib/window-layer";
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
import { Button } from "../../../ui/button";
import { segmentedOptionClassName, segmentedTrackClassName } from "../../../ui/segmented-styles";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "../../../ui/sheet";
import { TooltipProvider } from "../../../ui/tooltip";
import { Link, useNavigate, useRouterState } from "../../lib/navigation";
import { desktopPlatform } from "../../lib/desktop";
import { chatHeaderInWindowBar, isSessionRoutePath } from "../../lib/window-bar-row";
import { useWindowBarRow, WindowBarPageTitle, windowBarRowActive } from "../window-bar";
import { useAppContext } from "../../app-context";
import { appViewerKey } from "../../lib/viewer-key";
import { cn } from "../../lib/utils";
import { useSessionUiFeature } from "../../lib/session-ui-features";
import { PaneUiEvents } from "../../lib/pane-ui-events";
import {
  PAGE_PANE_ID,
  pageCanSplit,
  routeItemOf,
  useWorkbench,
  useWorkbenchRoute,
  type PaneItem,
  type Workbench,
} from "../../lib/workbench";
import {
  fits,
  isSingle,
  panesInPageOrder,
  SINGLE_PAGE,
  splitAppSiteHref,
  type PaneRect,
} from "../../lib/workbench-layout";
import { PaneChromeContext, type PaneChrome } from "../../lib/workbench-pane";
import { SessionRouteHeader } from "./session-route-header";
import {
  PaneDivider,
  paneFrameProps,
  useClosePane,
  useFocusPane,
  useWorkbenchRects,
  WorkbenchDropZone,
} from "./workbench-grid";

const WorkbenchItemPane = lazy(() => import("./workbench-item-pane"));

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
  // An app page's own rest (`?tab=2`), so an app moved into a pane keeps its page.
  const appAt = useRouterState({
    select: (state) => {
      const at = (state.location.search as Record<string, unknown> | undefined)?.at;
      return typeof at === "string" ? at : undefined;
    },
  });
  const headerInWindowBar = chatHeaderInWindowBar({
    platform: desktopPlatform,
    mobile: rail.isMobile,
    session: Boolean(context.session),
    pathname,
  });
  const canvasRef = useRef<HTMLDivElement | null>(null);
  // The page's own pane inside it: the whole canvas alone, one pane among others in a split.
  const pagePaneRef = useRef<HTMLDivElement | null>(null);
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

  // Chats and apps side by side (lib/workbench.tsx), where the host has room.
  const workbenchFeature = useSessionUiFeature("workbench");
  const workbenchContext = useWorkbench();
  const workbench = workbenchFeature && chatList && !rail.isMobile ? workbenchContext : null;
  const navigate = useNavigate();
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !workbench) {
      setCanvasSize(null);
      return;
    }
    const measure = () =>
      setCanvasSize((current) =>
        current?.width === canvas.clientWidth && current.height === canvas.clientHeight
          ? current
          : { width: canvas.clientWidth, height: canvas.clientHeight },
      );
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [workbench !== null]); // eslint-disable-line react-hooks/exhaustive-deps
  const routeItem = routeItemOf(pathname, appAt);
  // Chats and apps share the canvas with other panes; other pages fill it.
  const splitPage = workbench !== null && pageCanSplit(pathname);
  const layout = workbench?.layout ?? SINGLE_PAGE;
  const splitShown =
    splitPage &&
    canvasSize !== null &&
    !isSingle(layout) &&
    fits(layout, canvasSize.width, canvasSize.height);
  const { rects, live, setDraft } = useWorkbenchRects(layout, canvasSize, splitShown);
  const pageRect = rects?.panes.find((pane) => pane.id === PAGE_PANE_ID) ?? null;
  const setRoom = workbenchContext?.setRoom;
  const setSplitShown = workbenchContext?.setSplitShown;
  const room = splitPage ? canvasSize : null;
  useEffect(() => {
    setRoom?.(room);
  }, [setRoom, room?.width, room?.height]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setSplitShown?.(splitShown);
  }, [setSplitShown, splitShown]);
  useEffect(
    () => () => {
      setSplitShown?.(false);
      setRoom?.(null);
    },
    [setRoom, setSplitShown],
  );
  useWorkbenchRoute({ workbench, pathname, at: appAt });
  const workspaceId = rail.workspaceId;
  const openOnPage = useCallback(
    (item: PaneItem) => {
      if (item.kind === "chat")
        void navigate({
          to: "/workspaces/$workspaceId/sessions/$sessionId",
          params: { workspaceId, sessionId: item.sessionId },
        });
      else {
        // At the app's own page, if it has one.
        const { splat, at } = splitAppSiteHref(item.href ?? "/");
        void navigate({
          to: "/workspaces/$workspaceId/apps/$appId/$",
          params: { workspaceId, appId: item.appId, _splat: splat },
          search: at ? { at } : {},
        });
      }
    },
    [navigate, workspaceId],
  );
  const closePane = useClosePane(workbench, openOnPage);
  const pageChrome = useMemo<PaneChrome | null>(
    () => (splitShown ? { paneId: PAGE_PANE_ID, close: () => closePane(PAGE_PANE_ID) } : null),
    [closePane, splitShown],
  );
  // In the macOS app a page's header is the window bar's row, unless the
  // page shares the canvas: then every pane keeps its header, the same.
  const pageInWindowBar = (headerInWindowBar || pageTitleInWindowBar) && !splitShown;
  const windowBarRow = useWindowBarRow(pagePaneRef, pageInWindowBar);
  const pageFrame = paneFrameProps(pageRect);
  const focusPage = useFocusPane(workbench, PAGE_PANE_ID);

  const canvas = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{children}</div>
  );

  return (
    <TooltipProvider delayDuration={300}>
      <div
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

        {/* Main canvas: the page's pane and, side by side, the others. */}
        <div
          ref={canvasRef}
          data-canvas
          data-workbench-split={splitShown ? "" : undefined}
          className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          {/* Always the same element, so splitting never remounts the page. */}
          <div
            ref={pagePaneRef}
            data-pane={PAGE_PANE_ID}
            {...windowBarRow}
            data-pane-unfocused={splitShown && workbench?.focused !== PAGE_PANE_ID ? "" : undefined}
            style={pageFrame.style}
            className={cn(
              "group/pane relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
              pageFrame.className,
            )}
            {...focusPage}
          >
            <PaneChromeContext.Provider value={pageChrome}>
              <WindowBarPageTitle
                enabled={pageTitleInWindowBar && !splitShown}
                section={
                  pageTitleInWindowBar && !splitShown
                    ? (windowBarSection?.(pathname) ?? null)
                    : null
                }
              >
                <SessionStartupProvider session={context.session}>
                  {/* Always the same element, so crossing the phone width never
                      remounts the page; without a workbench it passes through. */}
                  <PaneUiEvents
                    pane={PAGE_PANE_ID}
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
            </PaneChromeContext.Provider>
          </div>
          {workbench && rects
            ? panesInPageOrder(live).map((leaf) => {
                const rect = rects.panes.find((pane) => pane.id === leaf.id);
                if (!leaf.item || !rect) return null;
                return (
                  <WorkbenchPaneFrame
                    key={leaf.id}
                    paneId={leaf.id}
                    item={leaf.item}
                    rect={rect}
                    workbench={workbench}
                    onClose={closePane}
                  />
                );
              })
            : null}
          {workbench && rects
            ? rects.dividers.map((divider) => (
                <PaneDivider
                  key={`${divider.splitId}:${divider.index}`}
                  divider={divider}
                  layout={layout}
                  onDraft={setDraft}
                  onCommit={workbench.resize}
                />
              ))
            : null}
          {workbench && splitPage ? (
            <WorkbenchDropZone
              workbench={workbench}
              layout={layout}
              rects={rects?.panes ?? null}
              canvasRef={canvasRef}
              routeItem={routeItem}
              splitShown={splitShown}
              onOpenOnPage={openOnPage}
            />
          ) : null}
        </div>
      </div>
    </TooltipProvider>
  );
}

/** Without a workbench, the page is the only pane. */
const mainPaneFocused = () => PAGE_PANE_ID;

/** A pane other than the page's: placed on the canvas, its header closing and moving it. */
function WorkbenchPaneFrame({
  paneId,
  item,
  rect,
  workbench,
  onClose,
}: {
  paneId: string;
  item: PaneItem;
  rect: PaneRect;
  workbench: Workbench;
  onClose: (id: string) => void;
}) {
  const frame = paneFrameProps(rect);
  const focus = useFocusPane(workbench, paneId);
  const chrome = useMemo<PaneChrome>(
    () => ({ paneId, close: () => onClose(paneId) }),
    [onClose, paneId],
  );
  return (
    <section
      aria-label={item.kind === "chat" ? "Chat" : "App"}
      data-pane={paneId}
      data-pane-unfocused={workbench.focused === paneId ? undefined : ""}
      style={frame.style}
      className={cn("group/pane flex min-h-0 min-w-0 flex-col overflow-hidden", frame.className)}
      {...focus}
    >
      <PaneChromeContext.Provider value={chrome}>
        <Suspense fallback={null}>
          <WorkbenchItemPane paneId={paneId} item={item} workbench={workbench} />
        </Suspense>
      </PaneChromeContext.Provider>
    </section>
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
