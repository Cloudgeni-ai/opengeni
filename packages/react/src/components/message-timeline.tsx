import { useErrorMessage } from "../lib/error-message";
import { useShowPurchasePrompts } from "../lib/purchase-presentation";
import { useOpenGeniText } from "../messages/runtime";
import { resolveAgentSignals } from "../session-agents-model";
import { defaultToolRegistry } from "../timeline";
import { useTimelineFollow } from "./message-timeline/follow";
import { useTimelineLayout } from "./message-timeline/layout";
import { useLiveFolds } from "./message-timeline/live-folds";
import { useTimelinePin } from "./message-timeline/pin";
import { useReaderInput } from "./message-timeline/reader-input";
import { useReadingState } from "./message-timeline/reading-state";
import { useTimelineScroll } from "./message-timeline/scroll";
import { useTimelineSource } from "./message-timeline/source";
import type { MessageTimelineProps } from "./message-timeline/types";
import { MessageTimelineView } from "./message-timeline/view";

export { trailingAgentTextAfterTurn } from "./message-timeline/copy-text";
export * from "./message-timeline/row";
export * from "./message-timeline/types";

/**
 * The session timeline: chat messages with streaming deltas, collapsed
 * activity clusters (reasoning, tool calls, sandbox work), spawned-worker
 * cards, goal markers, and status transitions. Owns stick-to-bottom scrolling
 * with a "jump to latest" affordance when the reader scrolls back.
 */
export function MessageTimeline({
  resolveLink,
  artifactScope,
  renderInteractiveBlock,
  userMessageDisclosureLabels,
  searchTarget,
  focusSequence,
  events,
  items,
  status: _status,
  pause,
  renderMessageActions,
  renderMessageSender,
  renderMessageText,
  onOpenSession,
  resolveSessionTitle,
  onMemoryClick,
  onReconnect,
  renderAuthNeeded,
  renderAllowanceExhausted,
  allowanceExhaustedLabels,
  shouldRenderAuthNeeded,
  resolveProviderLogo,
  toolRegistry = defaultToolRegistry,
  loadRetainedScreenshot,
  loadRetainedArtifact,
  loadVideoArtifactPlayback,
  computeLabel = null,
  genieLoading,
  turnSummary,
  agentSignals: agentSignalsProp,
  autoFollow = true,
  followOwnSend = true,
  showMessageRepositories = false,
  onAnnotate,
  questionNavMinViewportHeight = 0,
  floatingControls = false,
  draftAnnotations,
  onDraftAnnotationSelect,
  hasOlder = false,
  loadingOlder = false,
  onLoadOlder,
  onJumpToStart,
  loadingOldest = false,
  hasNewer = false,
  loadingNewer = false,
  onLoadNewer,
  onJumpToLatest,
  trailingState,
  presentedFailureEventIds,
  emptyState,
  className,
}: MessageTimelineProps) {
  const t = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts();
  const formatError = useErrorMessage();
  const agentSignals = resolveAgentSignals(agentSignalsProp).turnDetail;
  const source = useTimelineSource({
    renderInteractiveBlock,
    searchTarget,
    events,
    items,
    pause,
    renderMessageText,
    shouldRenderAuthNeeded,
    turnSummary,
    loadingNewer,
    onLoadNewer,
    presentedFailureEventIds,
    t,
    showPurchasePrompts,
    formatError,
    agentSignals,
  });
  const reading = useReadingState({
    source,
    autoFollow,
    questionNavMinViewportHeight,
    floatingControls,
    hasNewer,
  });
  const folds = useLiveFolds({ source, reading, hasOlder, loadingOlder, onLoadOlder });
  const pin = useTimelinePin({ source, reading, folds, autoFollow });
  const input = useReaderInput({
    source,
    reading,
    folds,
    pin,
    userMessageDisclosureLabels,
    searchTarget,
    renderMessageActions,
    onOpenSession,
    onMemoryClick,
    onReconnect,
    renderAuthNeeded,
    resolveProviderLogo,
    toolRegistry,
    loadRetainedScreenshot,
    loadRetainedArtifact,
    loadVideoArtifactPlayback,
    genieLoading,
    turnSummary,
    autoFollow,
  });
  const follow = useTimelineFollow({
    source,
    reading,
    folds,
    pin,
    input,
    focusSequence,
    autoFollow,
    followOwnSend,
    hasOlder,
    loadingOlder,
    onLoadOlder,
    hasNewer,
    onJumpToLatest,
  });
  useTimelineLayout({
    source,
    reading,
    folds,
    pin,
    input,
    follow,
    autoFollow,
    hasOlder,
    loadingOlder,
    onLoadOlder,
    hasNewer,
    loadingNewer,
    onLoadNewer,
  });
  const scroll = useTimelineScroll({ source, reading, pin, follow, autoFollow, hasNewer });
  return (
    <MessageTimelineView
      source={source}
      reading={reading}
      folds={folds}
      pin={pin}
      input={input}
      follow={follow}
      scroll={scroll}
      resolveLink={resolveLink}
      artifactScope={artifactScope}
      renderMessageSender={renderMessageSender}
      onOpenSession={onOpenSession}
      resolveSessionTitle={resolveSessionTitle}
      renderAllowanceExhausted={renderAllowanceExhausted}
      allowanceExhaustedLabels={allowanceExhaustedLabels}
      resolveProviderLogo={resolveProviderLogo}
      computeLabel={computeLabel}
      autoFollow={autoFollow}
      showMessageRepositories={showMessageRepositories}
      onAnnotate={onAnnotate}
      floatingControls={floatingControls}
      draftAnnotations={draftAnnotations}
      onDraftAnnotationSelect={onDraftAnnotationSelect}
      hasOlder={hasOlder}
      loadingOlder={loadingOlder}
      onJumpToStart={onJumpToStart}
      loadingOldest={loadingOldest}
      hasNewer={hasNewer}
      loadingNewer={loadingNewer}
      trailingState={trailingState}
      emptyState={emptyState}
      className={className}
      t={t}
      agentSignals={agentSignals}
    />
  );
}
