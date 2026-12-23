import type {
  ChatLineageNode as LineageNode,
  McpElicitationAnswer,
  SessionRealtimeModel,
} from "@opengeni/sdk";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalSurfaceProps } from "../../../components/approval-surface";
import type { AuthNeededRecoveryHandler } from "../../../components/auth-needed-row";
import type { InitialComposerDraft } from "../../../hooks/use-composer/draft-shadow";
import type { CreditRefusalKind } from "../../../lib/format";
import type {
  OlderHistoryLoader,
  PendingApproval,
  TimelineItem,
  useGoal,
  useHumanInputRequests,
  useSessionEvents,
  useTurnQueue,
} from "../../../session";
import type { LearningRefusalPlace, TimelineSearchTarget } from "../../../session-ui";
import type { ComposerLaunchSearch } from "../../lib/composer-launch";
import type { ConnectionLogos } from "../../lib/connection-logos";
import { OPEN_CONVERSATION_FIND_EVENT } from "../../lib/conversation-find-event";
import type { summarizeSessionFailure } from "../../lib/events";
import { useFindShortcut } from "../../lib/find-shortcut";
import { PaneEventTarget } from "../../lib/pane-ui-events";
import type { SessionRoutePlacement } from "../../lib/session-route-placement";
import type { SessionSearchRoute } from "../../lib/session-search-route";
import { PAGE_PANE_ID } from "../../lib/workbench";
import type { Session, SessionEvent } from "../../types";

export type SessionChatPaneProps = {
  session: Session;
  /** A narrow panel beside another view gets narrower gutters. */
  placement: SessionRoutePlacement;
  followOwnSend: boolean | undefined;
  /** The host view's per-message model context, beside the embedding host's. */
  messageContext: (() => string | undefined) | undefined;
  /** What the person typed while the host view created this chat. */
  initialDraft: InitialComposerDraft | undefined;
  /** Keep the raw detail snapshot: the general route projection prefers queue control. */
  admissionSessionControl: Session["effectiveControl"];
  events: SessionEvent[];
  timeline: TimelineItem[];
  searchTarget: SessionSearchRoute;
  onJumpToSequence: (sequence: number, options?: { signal?: AbortSignal }) => Promise<boolean>;
  initialLoading: boolean;
  /**
   * This visit's history read has settled. A chat seen before draws its kept
   * copy first (`initialLoading` is already false then), so a check against
   * the loaded window waits for this.
   */
  historyReady: boolean;
  /**
   * Who can see the chat comes from this visit's own read and hasn't changed
   * since, so a long paste may upload as a file; until then it stays text.
   */
  pasteScopeCurrent: boolean;
  /** Reading the chat on this visit failed, so who can see it isn't confirmed. */
  pasteScopeReadFailed: boolean;
  historyReloadFailed: boolean;
  launch?: ComposerLaunchSearch | undefined;
  realtimeAutostartModel?: SessionRealtimeModel | undefined;
  onRealtimeAutostartConsumed: () => void;
  onSearchOriginConsumed: () => void;
  approvals: PendingApproval[];
  humanInput: ReturnType<typeof useHumanInputRequests>;
  failure: ReturnType<typeof summarizeSessionFailure> | null;
  /** The last turn ended budget_exhausted — the workspace is out of credits. */
  creditExhausted: boolean;
  /** The one-fix refusal (own-key fee or API use) the last turn ended on, if any. */
  creditRefusal: CreditRefusalKind | null;
  goal: ReturnType<typeof useGoal>;
  queue: ReturnType<typeof useTurnQueue>;
  /** Spawned-worker lineage children — feeds SessionChrome agents segment. */
  agentNodes: LineageNode[];
  /** Something will wake this session on its own (a timed wait or an automation). */
  pendingWake: boolean;
  /** Bumped when a sub-session in this tree changed; open request cards re-read. */
  descendantRefreshSignal: number;
  /** A sub-session's request was settled from this page: re-read the tree. */
  onDescendantResolved: () => void;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: OlderHistoryLoader;
  hasNewer: boolean;
  loadingNewer: boolean;
  onLoadNewer: () => Promise<boolean>;
  loadingOldest: boolean;
  onJumpToStart: () => Promise<boolean>;
  onJumpToLatest: () => Promise<void>;
  /** Reset the local timeline view (the /clear-view command target). */
  onClearView: () => void;
  onOpenSession: (sessionId: string) => void;
  /** Current titles for the agents this session spawns, messages, and hears from. */
  resolveSessionTitle: (sessionId: string) => string | null;
  /** Deep-link a timeline memory step to its first-class workspace Memory record. */
  onMemoryClick: (memoryId: string) => void;
  /** Opens where a person can make a refused Skill, instruction, or Knowledge change. */
  onLearningRefusalOpen: (place: LearningRefusalPlace) => void;
  /** The decision cards waiting for the person, so a line about one opens it. */
  waitingDecisionCards?: readonly { id: string }[] | undefined;
  onDecisionCardOpen?: ((cardId: string) => void) | undefined;
  onNewSession: () => void;
  /** Starts a new chat that continues this archived chat's work. */
  onContinueInNewSession: () => void;
  /**
   * Restores this archived chat so it can continue here; absent when this
   * person can't, or for a sub-chat. Resolves whether a restore started.
   */
  onRestoreArchived?: (() => Promise<boolean>) | undefined;
  onApprove: (approvalId: string, answer?: McpElicitationAnswer) => Promise<void>;
  onReject: (approvalId: string) => Promise<void>;
  onReconnect: AuthNeededRecoveryHandler;
  /** Asks a provider for access an action's account lacks, before approving it. */
  onAllowAccess: NonNullable<ApprovalSurfaceProps["onAllowAccess"]>;
  /** Opens workspace GitHub App setup in the route-level Connect dialog. */
  onConnectGitHubApp: () => void;
  /** Every connection logo on this page, resolved the same way. */
  connectionLogos: ConnectionLogos;
  onReloadSession: () => Promise<void>;
  onOpenSandboxFile: ((path: string, line?: number) => void) | undefined;
  /** Composer + > Chat settings: open this chat's Settings tab. */
  onOpenAgentSettings: (() => void) | undefined;
  /** The usage limit notice's Change limit: open the Settings tab at Usage limit. */
  onOpenUsageLimit: (() => void) | undefined;
  connectionState: ReturnType<typeof useSessionEvents>["connectionState"];
  /** The stream's reconnects are answered with the maintenance marker. */
  serviceUpdating: boolean;
};

/** Finding text in the open chat, and jumping to a search result. */
export function usePaneSearch({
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
}: {
  props: SessionChatPaneProps;
  findEvents: EventTarget;
  paneWindow: EventTarget;
  findKeyEvents: PaneEventTarget | (Window & typeof globalThis);
  portalContainer: Element | DocumentFragment | null;
  panelRoot: HTMLDivElement | null;
  momentSequence: number | undefined;
  loadedMoment: RefObject<number | null>;
  onJumpToSequence: (
    sequence: number,
    options?: { signal?: AbortSignal } | undefined,
  ) => Promise<boolean>;
  historyLoading: boolean;
  historyReady: boolean;
}) {
  const firstLoadedSequence = props.events[0]?.sequence;
  useEffect(() => {
    if (
      !momentSequence ||
      historyLoading ||
      !historyReady ||
      loadedMoment.current === momentSequence
    )
      return;
    loadedMoment.current = momentSequence;
    if (firstLoadedSequence !== undefined && firstLoadedSequence > momentSequence) {
      void onJumpToSequence(momentSequence);
    }
  }, [
    momentSequence,
    historyLoading,
    historyReady,
    firstLoadedSequence,
    onJumpToSequence,
    loadedMoment,
  ]);
  const [findOpen, setFindOpen] = useState(!!props.searchTarget.find);
  const [findMounted, setFindMounted] = useState(!!props.searchTarget.find);
  const [findFocusRevision, setFindFocusRevision] = useState(0);
  const [activeSearchTarget, setActiveSearchTarget] = useState<TimelineSearchTarget | null>(null);
  // Find opens from the session header (or Ctrl/Cmd+F); closing returns focus
  // to whatever opened it.
  const findReturnFocus = useRef<HTMLElement | null>(null);
  const openFind = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) findReturnFocus.current = active;
    setFindMounted(true);
    setFindOpen(true);
    setFindFocusRevision((value) => value + 1);
  }, []);
  // The back link follows the URL's session-search origin, which closing the
  // bar removes, so Ctrl/Cmd+F and the Find button then open a plain bar.
  const { onSearchOriginConsumed } = props;
  const closeFind = useCallback(() => {
    setFindOpen(false);
    setActiveSearchTarget(null);
    onSearchOriginConsumed();
    requestAnimationFrame(() => {
      // Back to whatever opened Find, else the header's Find button when shown.
      const opener = findReturnFocus.current;
      findReturnFocus.current = null;
      const trigger = document.querySelector<HTMLElement>("[data-conversation-find-trigger]");
      const target = opener?.isConnected
        ? opener
        : trigger && trigger.getClientRects().length > 0
          ? trigger
          : null;
      target?.focus({ preventScroll: true });
    });
  }, [onSearchOriginConsumed]);
  useEffect(() => {
    findEvents.addEventListener(OPEN_CONVERSATION_FIND_EVENT, openFind);
    return () => findEvents.removeEventListener(OPEN_CONVERSATION_FIND_EVENT, openFind);
  }, [findEvents, openFind]);
  useEffect(() => {
    if (props.searchTarget.find) openFind();
  }, [
    props.searchTarget.find,
    props.searchTarget.matchSequence,
    props.searchTarget.matchOffset,
    openFind,
  ]);
  // A chat in a workbench pane is a pane of its own: it takes the find
  // shortcut while it is the focused pane, wherever focus sits in it (its
  // header included). A chat beside an app keeps the element-scoped find.
  // Each pane takes the key only while it is the focused one, also where
  // both listen on an embed's root.
  const sidePane = paneWindow instanceof PaneEventTarget && paneWindow.pane !== PAGE_PANE_ID;
  const findHears = useMemo(
    () =>
      paneWindow instanceof PaneEventTarget ? (event: Event) => paneWindow.hears(event) : undefined,
    [paneWindow],
  );
  useFindShortcut(
    props.placement === "panel" && !sidePane
      ? { scope: panelRoot, hears: findHears }
      : { scope: portalContainer ?? findKeyEvents, hears: findHears },
    openFind,
  );

  return {
    findOpen,
    findMounted,
    findFocusRevision,
    activeSearchTarget,
    setActiveSearchTarget,
    closeFind,
  };
}

export type PaneSearch = ReturnType<typeof usePaneSearch>;
