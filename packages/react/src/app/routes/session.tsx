// The session view — live timeline plus one compact prompt queue above the
// composer. Enter queues and Cmd/Ctrl+Enter steers; failed sessions stay
// honest (reason + retry history) and revivable from the same composer.
import type { McpElicitationAnswer, SessionRealtimeModel, ToolReviewEdits } from "@opengeni/sdk";
import { OpenGeniApiError } from "@opengeni/sdk/browser";
import { Suspense, useCallback, useMemo } from "react";
import { LazyPart } from "../../components/lazy-part";
import { TimelineReadingPlaceContext } from "../../components/message-timeline/reading-place";
import type { InitialComposerDraft } from "../../hooks/use-composer/draft-shadow";
import { sessionUploadScopeCurrent } from "../../hooks/use-file-attachments";
import { SessionStartupProvider } from "../../lib/session-startup";
import { sessionHasPendingWake, withLineageAutomationFacts } from "../../session-list-model";
import { userErrorText } from "../../ui/api-error";
import { Button } from "../../ui/button";
import {
  type AppContextValue,
  type SessionCreationHandoff,
  type SessionEventFeedStore,
  useAppContext,
} from "../app-context";
import { ChatPaymentPages } from "../components/chat-payment-pages";
import { LoadingPanel, ProblemPanel } from "../components/common";
import { useRail } from "../components/rail/rail-context";
import { canArchiveChat } from "../lib/archive-session";
import { type ComposerLaunchSearch, EMPTY_COMPOSER_LAUNCH } from "../lib/composer-launch";
import { DecisionCardLinkProvider } from "../../timeline/decision-card-link";
import { useDecisionCards, useReadSessionInbox } from "../lib/inbox";
import { useNavigate, usePage } from "../lib/navigation";
import { useShowPurchasePrompts } from "../lib/purchase-presentation";
import { useRestoredHistory, useSessionReadingPlace } from "../lib/reading-place";
import type { SessionRoutePlacement } from "../lib/session-route-placement";
import type { SessionSearchRoute } from "../lib/session-search-route";
import { useSessionUiFeature } from "../lib/session-ui-features";
import { toast } from "../lib/toast";
import { useUiEventTarget } from "../lib/ui-events";
import type { SessionEvent } from "../types";
import { SESSION_DOCK_KEY, SessionDock, useRouteDock } from "./session/dock";
import {
  EMPTY_SEARCH_TARGET,
  LazySessionRouteAuxiliary,
  NativeConnectSetup,
} from "./session/lazy-parts";
import { SessionChatPane } from "./session/pane";
import { useRouteAttention } from "./session/route-attention";
import { useRouteConnections } from "./session/route-connections";
import { useRouteSession } from "./session/route-session";
import { useRouteTimeline } from "./session/route-timeline";

// The rail reads a chat's newest window ahead through this module, so it
// loads with the page it warms (see session-open-prefetch).
export { prefetchLatestSessionWindow } from "../../hooks/use-session-events/prefetch";

export function SessionRoute({
  workspaceId,
  sessionId,
  launch = EMPTY_COMPOSER_LAUNCH,
  realtimeAutostartModel,
  searchTarget = EMPTY_SEARCH_TARGET,
  placement = "page",
  followOwnSend,
  onEvent,
  messageContext,
  creationHandoff: givenCreationHandoff,
  initialDraft,
  onNewSession,
  onRealtimeAutostartConsumed,
  onSessionChange,
  eventFeed,
}: {
  workspaceId: string;
  sessionId: string;
  launch?: ComposerLaunchSearch | undefined;
  realtimeAutostartModel?: SessionRealtimeModel | undefined;
  searchTarget?: SessionSearchRoute | undefined;
  /**
   * `panel`: this chat sits beside another view (the Site view) in a narrow
   * panel, so it uses narrower gutters and is not remembered as the last
   * session route. Whatever else differs is the host's: it turns off the
   * session panel with `SessionUiFeaturesOff` and passes the callbacks below.
   */
  placement?: SessionRoutePlacement | undefined;
  /** Return to the latest message on the viewer's own send. Defaults to true. */
  followOwnSend?: boolean | undefined;
  /** Each event newer than the loaded history, in order. */
  onEvent?: ((event: SessionEvent) => void) | undefined;
  /** The host view's per-message model context, read at send time. */
  messageContext?: (() => string | undefined) | undefined;
  /** A conversation the host view just created, shown at once with its first prompt. */
  creationHandoff?: SessionCreationHandoff | null | undefined;
  /** What the person typed in the host view's new-chat composer while it was created. */
  initialDraft?: InitialComposerDraft | undefined;
  /** Start a new chat; defaults to the new-chat page. */
  onNewSession?: (() => void) | undefined;
  /** The voice call a new chat asked for has started; defaults to dropping it from the address. */
  onRealtimeAutostartConsumed?: (() => void) | undefined;
  /**
   * With `placement="panel"`: receives this chat's session as the route reads
   * it (the page's chat state otherwise), so a side pane can name its chat.
   */
  onSessionChange?: AppContextValue["setSession"] | undefined;
  /**
   * With `placement="panel"`: where this chat's events go (its own store
   * otherwise), so a side pane's header can follow them too.
   */
  eventFeed?: SessionEventFeedStore | undefined;
}) {
  const uiEvents = useUiEventTarget("document");
  const showPurchasePrompts = useShowPurchasePrompts();
  const dockEnabled = useSessionUiFeature("dock");
  useReadSessionInbox(sessionId);
  const context = useAppContext();
  const routed = placement === "page";
  const rail = useRail();
  const navigate = useNavigate();
  const waitingCards = useDecisionCards().stack?.everywhere;
  const openDecisionCard = useCallback(
    (card: string) =>
      void navigate({
        to: "/workspaces/$workspaceId/inbox",
        params: { workspaceId },
        search: { card },
      }),
    [navigate, workspaceId],
  );
  const page = usePage();
  const consumeRealtimeAutostart = useCallback(() => {
    if (onRealtimeAutostartConsumed) {
      onRealtimeAutostartConsumed();
      return;
    }
    void navigate({
      to: "/workspaces/$workspaceId/sessions/$sessionId",
      params: { workspaceId, sessionId },
      search: {},
      replace: true,
    });
  }, [navigate, onRealtimeAutostartConsumed, sessionId, workspaceId]);
  // The session-search origin only labels the navigation that opened the find
  // bar. Drop it once the bar closes so a reload or shared link starts plain.
  const hasSearchOrigin = searchTarget.searchOrigin === "session-search";
  const consumeSearchOrigin = useCallback(() => {
    if (!hasSearchOrigin) return;
    void navigate({
      to: "/workspaces/$workspaceId/sessions/$sessionId",
      params: { workspaceId, sessionId },
      search: ({ searchOrigin: _searchOrigin, ...rest }) => rest,
      replace: true,
    });
  }, [hasSearchOrigin, navigate, sessionId, workspaceId]);
  // Every message's renderer holds these two, so they change only with the
  // workspace; a new function would redraw the whole conversation.
  const openLinkedSession = useCallback(
    (nextSessionId: string) =>
      void navigate({
        to: "/workspaces/$workspaceId/sessions/$sessionId",
        params: { workspaceId, sessionId: nextSessionId },
      }),
    [navigate, workspaceId],
  );
  const openMemory = useCallback(
    (memoryId: string) =>
      void navigate({
        to: "/workspaces/$workspaceId/memory",
        params: { workspaceId },
        search: { memory: memoryId },
      }),
    [navigate, workspaceId],
  );
  const openSession = useRouteSession({
    workspaceId,
    sessionId,
    onEvent,
    givenCreationHandoff,
    context,
    routed,
    navigate,
  });
  const {
    events,
    connectionState,
    initialLoading,
    initialHistoryReady,
    hasOlder,
    loadingOlder,
    loadOlder,
    hasNewer,
    loadingNewer,
    loadNewer,
    loadingOldest,
    loadOldest,
    jumpToLatest,
    jumpToSequence,
    streamError,
    streamServiceUpdating,
    dockHistoryReady,
    fetchedSession,
    loadError,
    sessionOwnReadRevision,
    refreshSession,
    leavingRestoredSession,
    queue,
    goal,
    humanInput,
    sessionSeed,
    session,
    restoredSessionId,
  } = openSession;
  const {
    restoreArchived,
    clearView,
    opened,
    hasObservedHistory,
    timeline,
    approvals,
    creditExhausted,
    creditRefusal,
    failure,
  } = useRouteTimeline({ openSession, workspaceId, sessionId, showPurchasePrompts, context });
  // Back from Settings: the chat opens where its reader was.
  const { reading, reader } = useSessionReadingPlace({
    sessionId,
    restoredSessionId,
    enabled: routed,
  });
  const readerPlace = reading === "latest" ? null : reading;
  const history = useRestoredHistory({
    place: readerPlace,
    current: { events, timeline, hasOlder, hasNewer },
    ready: initialHistoryReady && !initialLoading,
    jumpToSequence,
  });
  const readingPlace = useMemo(
    () => ({
      reader,
      restore: history.restore,
      restoring: history.restoring,
      givenUp: history.givenUp,
    }),
    [reader, history.restore, history.restoring, history.givenUp],
  );
  const attention = useRouteAttention({
    openSession,
    workspaceId,
    sessionId,
    placement,
    onSessionChange,
    eventFeed,
    context,
  });
  const {
    reconnectTransport,
    reconnectRequest,
    setReconnectRequest,
    reconnectCardConnections,
    connectGitHubApp,
    onReconnect,
    allowAccessForApproval,
    settleWaitingApproval,
  } = useRouteConnections({ attention, workspaceId, sessionId, context, page });
  const {
    logos,
    lineage,
    agentNodes,
    descendantRefreshSignal,
    resolveSessionTitle,
    sandboxFileRequest,
    agentSettingsRequest,
    openAgentSettings,
    openUsageLimit,
    openSandboxFile,
  } = useRouteDock({ openSession, workspaceId, sessionId, uiEvents, context });

  // Keep the same pending canvas through detail and the first history read.
  // A freshly sent creation handoff already has visible conversation truth.
  // Never paint the genesis message or mount a second loading treatment first.
  if (!session || !opened) {
    if (leavingRestoredSession) return <LoadingPanel />;
    if (!session && loadError) {
      return (
        <Suspense fallback={<LoadingPanel />}>
          <LazySessionRouteAuxiliary
            workspaceId={workspaceId}
            sessionId={sessionId}
            loadError={loadError}
            onRetry={() => void refreshSession()}
          />
        </Suspense>
      );
    }
    // The same dock element (by key, and under the same wrapper) as the loaded
    // view below, so opening a chat mounts the dock and its reads once.
    const loadingView = (
      <div className="flex min-h-0 w-full min-w-0 flex-1 overflow-hidden">
        <SessionDock
          key={SESSION_DOCK_KEY}
          workspaceId={workspaceId}
          sessionId={sessionId}
          session={null}
          events={events}
          historyReady={dockHistoryReady}
          connectionState={connectionState}
          primary={
            session && streamError && !initialLoading ? (
              <ProblemPanel
                title="Conversation couldn't be loaded"
                description="Your saved messages are unchanged. Try loading them again."
                action={
                  <Button variant="outline" onClick={() => void jumpToLatest()}>
                    Retry conversation
                  </Button>
                }
              />
            ) : (
              <LoadingPanel />
            )
          }
          onReloadSession={refreshSession}
          dockCollapsed={!context.inspectorOpen}
          onDockCollapsedChange={(collapsed) => context.setInspectorOpen(!collapsed)}
          openFileRequest={sandboxFileRequest}
          onOpenNavigation={() => {
            context.setInspectorOpen(false);
            rail.setDrawerOpen(true);
          }}
        />
      </div>
    );
    return routed ? (
      loadingView
    ) : (
      <SessionStartupProvider session={null}>{loadingView}</SessionStartupProvider>
    );
  }

  const chatPane = (
    <TimelineReadingPlaceContext.Provider value={readingPlace}>
      <SessionChatPane
        key={session.id}
        session={session}
        admissionSessionControl={sessionSeed?.effectiveControl ?? session.effectiveControl}
        events={history.window.events}
        timeline={history.window.timeline}
        // The place wins over the message or search the address once opened on.
        searchTarget={
          reading && restoredSessionId === sessionId ? EMPTY_SEARCH_TARGET : searchTarget
        }
        onJumpToSequence={jumpToSequence}
        initialLoading={initialLoading}
        historyReady={dockHistoryReady}
        pasteScopeCurrent={sessionUploadScopeCurrent(
          sessionId,
          { session: fetchedSession, ownReadRevision: sessionOwnReadRevision },
          events,
        )}
        pasteScopeReadFailed={Boolean(loadError)}
        historyReloadFailed={hasObservedHistory && events.length === 0 && !!streamError}
        launch={launch}
        realtimeAutostartModel={realtimeAutostartModel}
        onRealtimeAutostartConsumed={consumeRealtimeAutostart}
        onSearchOriginConsumed={consumeSearchOrigin}
        placement={placement}
        followOwnSend={followOwnSend}
        messageContext={messageContext}
        initialDraft={initialDraft}
        approvals={approvals}
        humanInput={humanInput}
        failure={failure}
        creditExhausted={creditExhausted}
        creditRefusal={creditRefusal}
        goal={goal}
        queue={queue}
        agentNodes={agentNodes}
        pendingWake={sessionHasPendingWake(withLineageAutomationFacts(session, lineage.lineage))}
        descendantRefreshSignal={descendantRefreshSignal}
        onDescendantResolved={() => void lineage.refresh()}
        hasOlder={history.window.hasOlder}
        loadingOlder={loadingOlder}
        onLoadOlder={loadOlder}
        hasNewer={history.window.hasNewer}
        loadingNewer={loadingNewer}
        onLoadNewer={loadNewer}
        loadingOldest={loadingOldest}
        onJumpToStart={loadOldest}
        onJumpToLatest={jumpToLatest}
        onClearView={clearView}
        resolveSessionTitle={resolveSessionTitle}
        onOpenSession={openLinkedSession}
        onMemoryClick={openMemory}
        onLearningRefusalOpen={(place) => {
          switch (place.kind) {
            case "skill":
              // The Skills page opens one Skill from its raw `open` parameter.
              void navigate({
                href: `/workspaces/${encodeURIComponent(workspaceId)}/plugins?section=skills&open=${encodeURIComponent(`skill:${place.skillId}`)}`,
              });
              return;
            case "skills":
              void navigate({
                to: "/workspaces/$workspaceId/plugins",
                params: { workspaceId },
                search: { section: "skills" },
              });
              return;
            case "instructions":
              void navigate({
                to: "/workspaces/$workspaceId/state",
                params: { workspaceId },
                search: { view: "instructions" },
              });
              return;
            case "knowledge":
              void navigate({ to: "/workspaces/$workspaceId/state", params: { workspaceId } });
              return;
            case "learning-settings":
              void navigate({
                to: "/workspaces/$workspaceId/settings",
                params: { workspaceId },
                search: { section: "learning" },
              });
          }
        }}
        onNewSession={
          onNewSession ??
          (() =>
            void navigate({
              to: "/workspaces/$workspaceId/sessions",
              params: { workspaceId },
            }))
        }
        onContinueInNewSession={() =>
          void navigate({
            to: "/workspaces/$workspaceId/sessions",
            params: { workspaceId },
            search: { continueSessionId: sessionId },
          })
        }
        onRestoreArchived={
          session && session.parentSessionId === null && canArchiveChat(context, workspaceId)
            ? restoreArchived
            : undefined
        }
        onApprove={(approvalId, answer, edits) => approve(approvalId, "approve", answer, edits)}
        onReject={(approvalId) => approve(approvalId, "reject")}
        onReconnect={onReconnect}
        onAllowAccess={allowAccessForApproval}
        onConnectGitHubApp={connectGitHubApp}
        connectionLogos={logos}
        onReloadSession={refreshSession}
        // A file link opens the session panel's Files tab; without the panel it is plain text.
        onOpenSandboxFile={dockEnabled ? openSandboxFile : undefined}
        // Both open the session panel's Settings tab; without the panel, neither shows.
        onOpenAgentSettings={dockEnabled ? openAgentSettings : undefined}
        onOpenUsageLimit={dockEnabled ? openUsageLimit : undefined}
        connectionState={connectionState}
        serviceUpdating={streamServiceUpdating === true}
      />
    </TimelineReadingPlaceContext.Provider>
  );

  const routeView = (
    <div className="flex min-h-0 w-full min-w-0 flex-1 overflow-hidden">
      {reconnectRequest && (
        <LazyPart fallback={<LoadingPanel label="Opening connection setup" />}>
          <NativeConnectSetup
            transport={reconnectTransport}
            // The account's own workspace, which can be another than the chat's.
            workspaceId={reconnectRequest.scope.workspaceId}
            request={reconnectRequest}
            onClose={() => {
              setReconnectRequest(null);
              settleWaitingApproval(reconnectRequest, false);
            }}
            onComplete={() => {
              settleWaitingApproval(reconnectRequest, true);
              // Setup can finish after its dialog closed: leave a newer one open.
              setReconnectRequest((current) => (current === reconnectRequest ? null : current));
              if (reconnectRequest.providerId === "github-app") {
                toast.success("GitHub connected");
                void context.refreshGitHub(workspaceId, undefined, {
                  sync: true,
                  userInitiated: true,
                });
                return;
              }
              // Same continuation as after a first setup from a card: the
              // server checks the account now has what its card asked for,
              // wakes the agent at most once per card, and not at all once
              // the person has written since. Never fails the finished setup.
              const connectionId = reconnectCardConnections.current.get(reconnectRequest);
              if (connectionId)
                void Promise.resolve()
                  .then(() =>
                    context.client.continueAfterCapabilitySetup(workspaceId, sessionId, {
                      connectionId,
                    }),
                  )
                  .catch(() => undefined);
              toast.success("Connection updated", {
                description: "New tool calls can use the updated connection.",
              });
            }}
          />
        </LazyPart>
      )}
      <SessionDock
        key={SESSION_DOCK_KEY}
        workspaceId={workspaceId}
        sessionId={sessionId}
        session={session}
        events={events}
        historyReady={dockHistoryReady}
        connectionState={connectionState}
        primary={
          <ChatPaymentPages
            accountId={
              session?.accountId ??
              context.workspaces.find((candidate) => candidate.id === workspaceId)?.accountId
            }
          >
            <DecisionCardLinkProvider waiting={waitingCards} onOpen={openDecisionCard}>
              {chatPane}
            </DecisionCardLinkProvider>
          </ChatPaymentPages>
        }
        onReloadSession={refreshSession}
        dockCollapsed={!context.inspectorOpen}
        onDockCollapsedChange={(collapsed) => context.setInspectorOpen(!collapsed)}
        openFileRequest={sandboxFileRequest}
        openAgentSettingsRequest={
          agentSettingsRequest?.sessionId === sessionId ? agentSettingsRequest : null
        }
        onOpenNavigation={() => {
          context.setInspectorOpen(false);
          rail.setDrawerOpen(true);
        }}
      />
    </div>
  );
  // The shell times the page's open chat; a panel chat times its own start, so
  // its "starting" and "retrying" rows show too.
  return routed ? (
    routeView
  ) : (
    <SessionStartupProvider session={session}>{routeView}</SessionStartupProvider>
  );

  async function approve(
    approvalId: string,
    decision: "approve" | "reject",
    answer?: McpElicitationAnswer,
    edits?: ToolReviewEdits,
  ) {
    try {
      await context.client.sendApprovalDecision(workspaceId, sessionId, {
        approvalId,
        decision,
        ...answer,
        ...(edits ? { edits } : {}),
      });
    } catch (error) {
      // Already decided (elsewhere, or by an earlier Approve all): no news.
      if (!(error instanceof OpenGeniApiError && error.status === 409))
        toast.error("Couldn't submit the decision", {
          description: userErrorText(error),
        });
      throw error instanceof Error ? error : new Error(String(error));
    }
  }
}
