// The app on screen or kept open behind another page (see app-page.tsx).
import { MessageSquareIcon } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useRef, useState, type ReactElement } from "react";

import { SiteView } from "../../components/artifacts/site-view";
import { Button } from "../../ui/button";
import { Skeleton } from "../../ui/skeleton";
import { useAppContext } from "../app-context";
import {
  SiteActionsMenu,
  SiteTitleMenu,
  useSiteFullScreen,
} from "../components/artifacts/site-header-controls";
import {
  SitePublicationControl,
  useSitePublicationLink,
} from "../components/artifacts/site-public-link";
import { SiteVersionMenu } from "../components/artifacts/site-version-menu";
import { WindowBarEndControls } from "../components/window-bar";
import { useAppearance } from "../lib/appearance";
import { useConsoleSiteToolBridge, useConsoleSiteViewer } from "../lib/console-site";
import { useNavigate } from "../lib/navigation";
import { hasWorkspacePermission } from "../lib/permissions";
import { useSiteChatPanelLayout, useSiteChatStacked } from "../lib/site-chat-panel";
import { useRecordSiteOpened } from "../lib/site-opened";
import { useSiteLiveVersion } from "../lib/site-live-version";
import { cn } from "../lib/utils";
import { PaneChromeContext, paneDragProps, usePaneChrome } from "../lib/workbench-pane";
import { PaneCloseButton } from "../components/rail/pane-close-button";
import { PANE_TITLE_CLASS } from "../components/rail/pane-title-header";
import { AppAvatar } from "../components/artifacts/app-avatar";
import { useWindowBarTitle } from "../../ui/window-bar-title";
import { appPageLocation } from "../lib/workbench-layout";

// The Site view's chat, loaded the first time someone opens it here.
const AppPageChat = /* @__PURE__ */ lazy(() =>
  import("./site-view").then((module) => ({ default: module.AppPageChat })),
);

export function AppPage({
  workspaceId,
  appId,
  siteHref,
  active,
  inPane = false,
  onPaneLocationChange,
}: {
  workspaceId: string;
  appId: string;
  siteHref: string;
  active: boolean;
  /**
   * Shown in a workbench pane of its own, off the route: on screen, but its
   * own moves never change the page's address.
   */
  inPane?: boolean;
  /** In a pane, where the app's own moves go instead of the address. */
  onPaneLocationChange?: (href: string) => void;
}) {
  const onScreen = active || inPane;
  // In a split, the header is the pane's: the same as a chat pane's, with close.
  const pane = usePaneChrome();
  const { client, accessContext } = useAppContext();
  const navigate = useNavigate();
  const viewer = useConsoleSiteViewer();
  const { resolvedTheme } = useAppearance();
  const consoleToolBridge = useConsoleSiteToolBridge(workspaceId);
  const live = useSiteLiveVersion(client, workspaceId, appId);
  const subscribeDataChanges = live.subscribeDataChanges;
  const toolBridge = useCallback<typeof consoleToolBridge>(
    (site) => {
      const bridge = consoleToolBridge(site);
      return bridge && site?.artifactId === appId ? { ...bridge, subscribeDataChanges } : bridge;
    },
    [appId, consoleToolBridge, subscribeDataChanges],
  );
  const artifact = live.detail?.artifact;
  const archived = artifact?.status === "archived";
  const canPublish = hasWorkspacePermission(accessContext, workspaceId, "artifacts:publish");
  const publication = useSitePublicationLink({ client, workspaceId, siteId: appId });
  const [reloadToken, setReloadToken] = useState(0);
  const reload = useCallback(() => setReloadToken((value) => value + 1), []);
  const screen = useSiteFullScreen(onScreen && artifact?.status === "active");
  const { fullScreen, setFullScreen } = screen;
  const openPublishing = useCallback(() => {
    setFullScreen(false);
    void navigate({
      to: "/workspaces/$workspaceId/sites/$siteId",
      params: { workspaceId, siteId: appId },
      search: { publishing: true },
    });
  }, [appId, navigate, setFullScreen, workspaceId]);
  // The app's chat, for people who can start one with a live app: one icon
  // button opens it beside the app (under it on a narrow screen), where it
  // can be hidden again. The button is never drawn over the app, so it can't
  // cover the app's own controls: it sits in the app's header row (in the
  // macOS app, the window bar).
  const canChat =
    hasWorkspacePermission(accessContext, workspaceId, "sessions:create") &&
    artifact?.status === "active" &&
    Boolean(artifact.currentVersion);
  const { layout, update: updateLayout } = useSiteChatPanelLayout(accessContext.subjectId);
  const [chatOpen, setChatOpen] = useState(false);
  // Mounted on first open, then kept (hidden) so its conversation stays.
  const [chatMounted, setChatMounted] = useState(false);
  const page = useRef<HTMLDivElement>(null);
  // In a narrow pane the chat goes below the app, as in a narrow window.
  const stacked = useSiteChatStacked(page);
  const [focus, setFocus] = useState<"show" | "hide" | null>(null);
  const openChat = useCallback(() => {
    setChatMounted(true);
    setChatOpen(true);
    setFocus("hide");
  }, []);
  const hideChat = useCallback(() => {
    setChatOpen(false);
    setFocus("show");
  }, []);
  const onChatOpen = useCallback((open: boolean) => setChatOpen(open), []);
  // Showing and hiding move focus to the control that undoes it, once it is there.
  useEffect(() => {
    if (!focus) return;
    let frame = 0;
    let tries = 0;
    const attempt = () => {
      const target =
        focus === "show"
          ? document.querySelector<HTMLElement>(`[data-app-page-chat-show="${appId}"]`)
          : page.current?.querySelector<HTMLElement>("[data-site-chat-hide]");
      if (target) {
        target.focus();
        setFocus(null);
      } else if ((tries += 1) < 60) frame = requestAnimationFrame(attempt);
      else setFocus(null);
    };
    attempt();
    return () => cancelAnimationFrame(frame);
  }, [appId, focus]);
  // Only the app on the page names the window bar.
  const inWindowBar = useWindowBarTitle(active ? (artifact?.title ?? null) : null, !active, {
    copyable: true,
  });
  const activeRef = useRef(active);
  activeRef.current = active;
  const paneLocationRef = useRef(inPane ? onPaneLocationChange : undefined);
  paneLocationRef.current = inPane ? onPaneLocationChange : undefined;
  const onSiteLocationChange = useCallback(
    (href: string, options: { replace: boolean }) => {
      // An app kept open behind another page never moves the page; one in a
      // pane of its own moves only its pane.
      if (!activeRef.current) {
        paneLocationRef.current?.(href);
        return;
      }
      void navigate({
        ...appPageLocation(workspaceId, appId, href),
        ...(options.replace ? { replace: true } : {}),
      });
    },
    [appId, navigate, workspaceId],
  );
  const chatButton =
    canChat && !chatOpen ? (
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Open chat"
        title="Chat"
        aria-expanded={false}
        data-app-page-chat-show={appId}
        className="text-og-fg-muted hover:text-og-fg pointer-coarse:size-11"
        onClick={openChat}
      >
        <MessageSquareIcon aria-hidden="true" className="size-4" />
      </Button>
    ) : null;
  // The frame carries the header in full screen. Chat stays on the page.
  const versionMenu =
    live.detail && !archived ? (
      <SiteVersionMenu
        workspaceId={workspaceId}
        siteId={appId}
        detail={live.detail}
        canPublish={canPublish}
        onRestored={live.check}
      />
    ) : null;
  const siteControls =
    artifact && !archived ? (
      <>
        <span data-site-publication-slot="" className="contents">
          <SitePublicationControl
            load={publication.load}
            canPublish={canPublish}
            onOpenPublishing={openPublishing}
          />
        </span>
        <SiteActionsMenu
          workspaceId={workspaceId}
          origin={{ siteId: appId, title: artifact.title }}
          pinned={artifact.pinned}
          hasVersion={Boolean(artifact.currentVersion)}
          onReload={reload}
          screen={screen}
        />
      </>
    ) : null;
  const controls = siteControls ? (
    <>
      {versionMenu}
      {siteControls}
      {chatButton}
    </>
  ) : null;
  const renderTitle = artifact
    ? (title: ReactElement) => (
        <SiteTitleMenu workspaceId={workspaceId} origin={{ siteId: appId, title: artifact.title }}>
          {title}
        </SiteTitleMenu>
      )
    : undefined;
  // Only the app on screen places its header in the window bar.
  const inBar = active && inWindowBar;
  return (
    <div
      ref={page}
      data-app-page-layout=""
      className={cn(
        "flex min-h-0 min-w-0 flex-1 max-lg:flex-col",
        stacked ? "flex-col" : layout.position === "left" && "lg:flex-row-reverse",
      )}
    >
      {/* Each time the app comes back on screen counts as opening it (Recent apps). */}
      {onScreen ? <RecordAppOpened workspaceId={workspaceId} appId={appId} /> : null}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Kept while the chat is open, so opening it doesn't resize the app. */}
        {/* In a split the header shows from the start, so a pane whose app
            can't load (deleted, no longer shared) can still be closed. */}
        {!fullScreen && !inBar && pane ? (
          <div
            data-app-page-header=""
            {...paneDragProps(pane)}
            className="flex min-h-14 shrink-0 items-center gap-1 border-b border-og-border bg-og-canvas/80 px-[clamp(0.5rem,2.5vw,1.25rem)] pt-1.5 pb-1"
          >
            {artifact ? (
              <AppAvatar app={artifact} workspaceId={workspaceId} size="sm" className="mr-1" />
            ) : null}
            {artifact ? (
              renderTitle?.(
                <span
                  tabIndex={0}
                  className={cn(
                    PANE_TITLE_CLASS,
                    "rounded-og-sm focus-visible:ring-2 focus-visible:ring-og-accent focus-visible:outline-hidden",
                  )}
                  title={artifact.title}
                >
                  {artifact.title}
                </span>,
              )
            ) : live.failed ? (
              <span className={PANE_TITLE_CLASS}>App</span>
            ) : (
              <Skeleton className="h-3.5 w-40" aria-label="Loading app" />
            )}
            <span className="ml-auto flex shrink-0 items-center gap-1">
              {controls}
              <PaneCloseButton onClose={pane.close} />
            </span>
          </div>
        ) : !fullScreen && !inBar && artifact ? (
          <div
            data-app-page-header=""
            className="flex h-10 shrink-0 items-center gap-1 bg-og-canvas px-3"
          >
            <AppAvatar app={artifact} workspaceId={workspaceId} size="sm" className="mr-1" />
            {/* Focusable, so the menu key or Shift+F10 opens its menu. */}
            {renderTitle?.(
              <span
                tabIndex={0}
                className="min-w-0 truncate rounded-og-sm text-sm font-medium text-og-fg focus-visible:ring-2 focus-visible:ring-og-accent focus-visible:outline-hidden"
                title={artifact.title}
              >
                {artifact.title}
              </span>,
            )}
            <span className="ml-auto flex shrink-0 items-center gap-1">{controls}</span>
          </div>
        ) : null}
        {!fullScreen && inBar && controls ? (
          <WindowBarEndControls>{controls}</WindowBarEndControls>
        ) : null}
        {/* What the app shows isn't the pane's header. */}
        <PaneChromeContext.Provider value={null}>
          <SiteView
            client={client}
            workspaceId={workspaceId}
            siteId={appId}
            toolBridge={toolBridge}
            viewer={viewer}
            siteLocation={siteHref}
            onSiteLocationChange={onSiteLocationChange}
            theme={resolvedTheme}
            showToolbar={false}
            renderTitle={fullScreen ? renderTitle : undefined}
            liveStatus={fullScreen ? siteControls : null}
            versionControl={fullScreen ? versionMenu : null}
            fullScreen={fullScreen}
            onFullScreenChange={setFullScreen}
            reloadToken={reloadToken}
            versionId={artifact ? (artifact.currentVersion?.id ?? null) : undefined}
            watch={live.watch}
            archivedMessage="This app is archived."
            loadingLabel="Opening app…"
            instant
          />
        </PaneChromeContext.Provider>
      </div>
      {canChat && chatMounted ? (
        <Suspense fallback={null}>
          <PaneChromeContext.Provider value={null}>
            <AppPageChat
              workspaceId={workspaceId}
              siteId={appId}
              live={live}
              layout={layout}
              updateLayout={updateLayout}
              stacked={stacked}
              open={chatOpen}
              onOpen={onChatOpen}
              onHide={hideChat}
            />
          </PaneChromeContext.Provider>
        </Suspense>
      ) : null}
    </div>
  );
}

function RecordAppOpened({ workspaceId, appId }: { workspaceId: string; appId: string }) {
  const { client } = useAppContext();
  useRecordSiteOpened(client, workspaceId, appId);
  return null;
}
