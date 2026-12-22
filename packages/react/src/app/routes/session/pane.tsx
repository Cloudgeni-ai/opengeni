import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { browserInteractiveAnswerStore } from "../../../interactive-answer-model";
import {
  FLOATING_CONTROLS_MIN_VIEWPORT_PX,
  usePhoneTouchLayout,
  useShortOfRoom,
} from "../../../lib/phone-touch";
import { MACHINES_SESSION_POLL_MS } from "../../../machines";
import { sessionComputeLabel } from "../../../sandbox-label-model";
import {
  createSessionRetainedScreenshotLoader,
  createWorkspaceRetainedArtifactLoader,
  createWorkspaceRetainedVideoLoader,
} from "../../../timeline";
import { usePortalContainer } from "../../../ui/portal-container";
import { useAppContext } from "../../app-context";
import { sessionReadOnlyArchive } from "../../components/session/session-retention";
import { useAppApi } from "../../lib/app-api";
import { useHostMessageContext } from "../../lib/app-host";
import { t } from "../../lib/console-text";
import { isTerminalSessionStatus } from "../../lib/events";
import { useMessageRepositoriesShown } from "../../lib/message-repositories-shown";
import type { CreditRefusalRecord } from "../../lib/model-access";
import { useNavigate, usePage } from "../../lib/navigation";
import { PaneEventTarget } from "../../lib/pane-ui-events";
import { useWorkspaceAppLinkResolver } from "../../lib/session-artifact-navigation";
import {
  FOCUS_SESSION_COMPOSER_EVENT,
  type SessionComposerFocusIntent,
  consumeSessionComposerFocusIntent,
  focusSessionComposerWhenReady,
  sessionComposerFocusIntentIsEligible,
} from "../../lib/session-focus";
import { useSimplifiedInterface } from "../../lib/simplified-interface";
import { useUiEventTarget } from "../../lib/ui-events";
import { useWorkspaceMachines } from "../../lib/use-workspace-machines";
import { useWorkspaceModelCatalog } from "../../lib/use-workspace-model-catalog";
import { usePaneChrome } from "../../lib/workbench-pane";
import { usePaneApprovals } from "./pane-approvals";
import { usePaneDelivery } from "./pane-delivery";
import { usePaneLaunch } from "./pane-launch";
import { usePaneMessageRendering } from "./pane-messages";
import { usePaneModelChoice } from "./pane-model-choice";
import { usePaneNotices } from "./pane-notices";
import { type SessionChatPaneProps, usePaneSearch } from "./pane-search";
import { usePaneSending } from "./pane-sending";
import { usePaneTools } from "./pane-tools";
import { usePaneUsage } from "./pane-usage";
import { SessionChatPaneView } from "./pane-view";

export function SessionChatPane(props: SessionChatPaneProps) {
  const chatPaneNavigate = useNavigate();
  const showMessageRepositories = useMessageRepositoriesShown();
  const findEvents = useUiEventTarget("document");
  // Beside another chat, the page's key events reach this chat only while
  // it is the pane the person works in (lib/ui-events.tsx).
  const paneWindow = useUiEventTarget("window");
  const findKeyEvents = paneWindow instanceof PaneEventTarget ? paneWindow : window;
  const portalContainer = usePortalContainer();
  // A chat in a panel beside another view takes the find shortcut only while
  // focus is inside it, so the view (or the browser) keeps its own find.
  const [panelRoot, setPanelRoot] = useState<HTMLDivElement | null>(null);
  const context = useAppContext();
  const api = useAppApi();
  const page = usePage();
  const navigate = useNavigate();
  // `session:` chat links in agent text open the chat here; ⌘/Ctrl-click opens its page.
  const openSession = useCallback(
    (workspaceId: string, sessionId: string) =>
      void navigate({
        to: "/workspaces/$workspaceId/sessions/$sessionId",
        params: { workspaceId, sessionId },
      }),
    [navigate],
  );
  // `meeting:` links open the meeting page in this workspace the same way.
  const openMeeting = useCallback(
    (workspaceId: string, recordingId: string) =>
      void navigate({
        to: "/workspaces/$workspaceId/meetings/$recordingId",
        params: { workspaceId, recordingId },
      }),
    [navigate],
  );
  const resolveLink = useWorkspaceAppLinkResolver(
    props.session.workspaceId,
    openSession,
    openMeeting,
  );
  const hostMessageContext = useHostMessageContext();
  // A chat in a workbench pane is laid out as on its own page, so every pane
  // reads the same; a narrow panel beside another view gets narrower gutters.
  const workbenchPane = usePaneChrome() !== null;
  const narrowPanel = props.placement === "panel" && !workbenchPane;
  const gutter = narrowPanel ? "px-3" : "px-4 sm:px-6";
  // On a phone the jump buttons and the goal and Activity chips float over the
  // conversation instead of taking rows above the composer.
  const phoneTouch = usePhoneTouchLayout();
  // A conversation too short for them (a phone held sideways with the keyboard
  // and a panel open) keeps the chips in the row, clear of a pinned work row.
  const [timelineBoxRef, statusRowRef, shortOfRoom] = useShortOfRoom(
    FLOATING_CONTROLS_MIN_VIEWPORT_PX,
    phoneTouch,
  );
  // Live voice starts only from the current build: a tab opened before a
  // deploy reloads onto it once and resumes voice via `?realtime=`.
  const realtimeClient = useMemo(
    () => api.voiceRealtimeClient(context.client, () => page.href()),
    [api, context.client, page],
  );
  // Opened on a moment (an inbox item, a notification): when it is older than
  // the loaded tail, load the window around it; the timeline then lands on it.
  const momentSequence = props.searchTarget.find ? undefined : props.searchTarget.at;
  const loadedMoment = useRef<number | null>(null);
  const { onJumpToSequence, initialLoading: historyLoading, historyReady } = props;
  const search = usePaneSearch({
    props,
    findEvents,
    paneWindow,
    findKeyEvents,
    portalContainer,
    panelRoot,
    momentSequence,
    loadedMoment,
    onJumpToSequence,
    historyLoading,
    historyReady,
  });
  const fundingRevision = useMemo(() => {
    for (let index = props.events.length - 1; index >= 0; index -= 1) {
      const event = props.events[index]!;
      if (event.type === "agent.model.usage") return event.sequence;
    }
    return 0;
  }, [props.events]);
  const modelCatalog = useWorkspaceModelCatalog(
    props.session.workspaceId,
    `${props.session.id}:${props.session.status}:${fundingRevision}`,
  );
  const fleet = useWorkspaceMachines({
    sessionId: props.session.id,
    pollIntervalMs: MACHINES_SESSION_POLL_MS,
  });
  const computeLabel = sessionComputeLabel(t, fleet.machines);
  const loadRetainedScreenshot = useMemo(
    () =>
      createSessionRetainedScreenshotLoader(
        context.client,
        props.session.workspaceId,
        props.session.id,
      ),
    [context.client, props.session.id, props.session.workspaceId],
  );
  const loadRetainedArtifact = useMemo(
    () => createWorkspaceRetainedArtifactLoader(context.client, props.session.workspaceId),
    [context.client, props.session.workspaceId],
  );
  const loadVideoArtifactPlayback = useMemo(
    () => createWorkspaceRetainedVideoLoader(context.client, props.session.workspaceId),
    [context.client, props.session.workspaceId],
  );
  // Archived (moving to or in long-term storage): readable, not continuable.
  const readOnlyArchive = sessionReadOnlyArchive(props.session);
  // Archiving a chat cancels its running work, so an archived chat often has
  // the `cancelled` status too: it still reads as archived, never cancelled.
  const cancelled = readOnlyArchive === null && isTerminalSessionStatus(props.session.status);
  const terminal = cancelled || readOnlyArchive !== null;
  const answerStore = useMemo(() => browserInteractiveAnswerStore(), []);
  const composerRegionRef = useRef<HTMLDivElement | null>(null);
  const [composerFocusSignal, setComposerFocusSignal] = useState(0);
  const focusEvents = useUiEventTarget("window");
  const [modelPickerSession, setModelPickerSession] = useState<string | null>(null);
  const { simplified: simplifiedInterface } = useSimplifiedInterface();
  // The API's authoritative "model is not available" refusal for this session,
  // which also covers connection-owned models the catalog cannot judge.
  const [refusedModel, setRefusedModel] = useState<{ sessionId: string; model: string } | null>(
    null,
  );
  // The API's credit refusal of a Send: no remaining credit pays for that model.
  // It stays above the composer until a message is accepted or it is dismissed.
  const [creditRefusal, setCreditRefusal] = useState<CreditRefusalRecord<{
    sessionId: string;
  }> | null>(null);
  useEffect(() => {
    const onFocusRequest = (event: Event) => {
      const detail = (event as CustomEvent<SessionComposerFocusIntent>).detail;
      if (
        detail?.workspaceId === props.session.workspaceId &&
        detail.sessionId === props.session.id
      ) {
        setComposerFocusSignal(detail.nonce);
      }
    };
    focusEvents.addEventListener(FOCUS_SESSION_COMPOSER_EVENT, onFocusRequest);
    return () => focusEvents.removeEventListener(FOCUS_SESSION_COMPOSER_EVENT, onFocusRequest);
  }, [focusEvents, props.session.id, props.session.workspaceId]);
  // Opening a chat (a sidebar click, ⌘K, Control+Tab, a link or a reload)
  // puts the cursor in its composer, since typing is what comes next. Without
  // an explicit intent, only the first effect run for a chat may do this, and
  // only while nothing else has focus.
  const loadFocusSessionRef = useRef<string | null>(null);
  // The wait outlives effect re-runs (status, approvals) but not the chat.
  const composerFocusWaitRef = useRef<{ sessionId: string; cancel: () => void } | null>(null);
  useEffect(
    () => () => {
      composerFocusWaitRef.current?.cancel();
      composerFocusWaitRef.current = null;
    },
    [],
  );
  useEffect(() => {
    if (
      composerFocusWaitRef.current &&
      composerFocusWaitRef.current.sessionId !== props.session.id
    ) {
      composerFocusWaitRef.current.cancel();
      composerFocusWaitRef.current = null;
    }
    const intent = consumeSessionComposerFocusIntent(
      focusEvents,
      props.session.workspaceId,
      props.session.id,
    );
    const firstRunForChat = loadFocusSessionRef.current !== props.session.id;
    loadFocusSessionRef.current = props.session.id;
    const source = intent?.source ?? (firstRunForChat ? "load" : null);
    if (!source) return;
    if (
      !sessionComposerFocusIntentIsEligible({
        viewportWidth: globalThis.innerWidth,
        coarsePointer: globalThis.matchMedia?.("(pointer: coarse)").matches ?? false,
        terminal,
        requiresAction: props.session.status === "requires_action",
        pendingHumanInput: props.humanInput.requests.length > 0,
        pendingApproval: props.approvals.length > 0,
      })
    ) {
      return;
    }
    composerFocusWaitRef.current?.cancel();
    composerFocusWaitRef.current = {
      sessionId: props.session.id,
      cancel: focusSessionComposerWhenReady({
        textarea: () => composerRegionRef.current?.querySelector("textarea"),
        sessionId: props.session.id,
        source,
      }),
    };
  }, [
    composerFocusSignal,
    focusEvents,
    props.approvals.length,
    props.humanInput.requests.length,
    props.session.id,
    props.session.status,
    props.session.workspaceId,
    terminal,
  ]);
  const approvals = usePaneApprovals({ props, context, timelineBoxRef, modelCatalog });
  const tools = usePaneTools({ props, context });
  const launchSetup = usePaneLaunch({ tools, props, context });
  const sending = usePaneSending({
    tools,
    props,
    context,
    hostMessageContext,
    modelCatalog,
    terminal,
    setModelPickerSession,
    setRefusedModel,
    setCreditRefusal,
  });
  const modelChoice = usePaneModelChoice({
    tools,
    sending,
    props,
    context,
    page,
    gutter,
    modelCatalog,
    terminal,
    refusedModel,
  });
  const delivery = usePaneDelivery({
    tools,
    launchSetup,
    sending,
    modelChoice,
    props,
    context,
    navigate,
    terminal,
  });
  const usage = usePaneUsage({
    tools,
    sending,
    modelChoice,
    delivery,
    props,
    context,
    readOnlyArchive,
    terminal,
    setModelPickerSession,
  });
  const rendering = usePaneMessageRendering({ usage, props, context });
  const notices = usePaneNotices({
    approvals,
    tools,
    sending,
    modelChoice,
    delivery,
    usage,
    props,
    context,
    phoneTouch,
    modelCatalog,
    readOnlyArchive,
    terminal,
    creditRefusal,
    setCreditRefusal,
  });
  return (
    <SessionChatPaneView
      search={search}
      approvals={approvals}
      tools={tools}
      launchSetup={launchSetup}
      sending={sending}
      modelChoice={modelChoice}
      delivery={delivery}
      usage={usage}
      rendering={rendering}
      notices={notices}
      props={props}
      chatPaneNavigate={chatPaneNavigate}
      showMessageRepositories={showMessageRepositories}
      setPanelRoot={setPanelRoot}
      context={context}
      navigate={navigate}
      resolveLink={resolveLink}
      narrowPanel={narrowPanel}
      gutter={gutter}
      phoneTouch={phoneTouch}
      statusRowRef={statusRowRef}
      shortOfRoom={shortOfRoom}
      realtimeClient={realtimeClient}
      momentSequence={momentSequence}
      modelCatalog={modelCatalog}
      computeLabel={computeLabel}
      loadRetainedScreenshot={loadRetainedScreenshot}
      loadRetainedArtifact={loadRetainedArtifact}
      loadVideoArtifactPlayback={loadVideoArtifactPlayback}
      readOnlyArchive={readOnlyArchive}
      cancelled={cancelled}
      terminal={terminal}
      answerStore={answerStore}
      composerRegionRef={composerRegionRef}
      modelPickerSession={modelPickerSession}
      setModelPickerSession={setModelPickerSession}
      simplifiedInterface={simplifiedInterface}
    />
  );
}
