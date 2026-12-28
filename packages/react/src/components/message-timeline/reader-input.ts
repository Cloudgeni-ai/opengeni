import { type ReactNode, useCallback, useMemo } from "react";
import type {
  AgentMessageItem,
  AuthNeededItem,
  RetainedArtifactLoader,
  RetainedScreenshotLoader,
  ToolRegistry,
  TurnSummaryFacetConfiguration,
  UserMessageItem,
  VideoArtifactPlaybackLoader,
} from "../../timeline";
import type { GenieLoadingOptions } from "../../timeline/genie-loading";
import type { AuthNeededRecoveryHandler } from "../auth-needed-row";
import { type TimelineSearchTarget, useTimelineSearchNavigation } from "../timeline-search";
import type {
  UserMessageDisclosureContextValue,
  UserMessageDisclosureLabels,
} from "../user-message-body";
import type { TimelineGroupEntryContext } from "./group";
import type { LiveFolds } from "./live-folds";
import type { TimelinePin } from "./pin";
import type { ReadingState } from "./reading-state";
import {
  eventFromScrollerDom,
  maxScrollOf,
  wheelConsumedByNestedScrollable,
} from "./scroll-geometry";
import type { TimelineSource } from "./source";

/** Wheel, touch and keys, and opening a long message without losing the place. */
export function useReaderInput({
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
}: {
  source: TimelineSource;
  reading: ReadingState;
  folds: LiveFolds;
  pin: TimelinePin;
  userMessageDisclosureLabels: UserMessageDisclosureLabels | undefined;
  searchTarget: TimelineSearchTarget | null | undefined;
  renderMessageActions: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  onOpenSession: ((sessionId: string) => void) | undefined;
  onMemoryClick: ((memoryId: string) => void) | undefined;
  onReconnect: AuthNeededRecoveryHandler | undefined;
  renderAuthNeeded: ((item: AuthNeededItem) => ReactNode) | undefined;
  resolveProviderLogo: ((providerDomain: string) => string | null | undefined) | undefined;
  toolRegistry: ToolRegistry;
  loadRetainedScreenshot: RetainedScreenshotLoader | undefined;
  loadRetainedArtifact: RetainedArtifactLoader | undefined;
  loadVideoArtifactPlayback: VideoArtifactPlaybackLoader | undefined;
  genieLoading: GenieLoadingOptions | undefined;
  turnSummary:
    | Readonly<{
        rolling?: boolean;
        facets?: TurnSummaryFacetConfiguration;
        renderLiveMark?:
          | ((
              state: Readonly<{
                kind: "paused" | "waiting" | "working";
                waitingOn?: "you" | undefined;
              }>,
            ) => ReactNode)
          | undefined;
      }>
    | undefined;
  autoFollow: boolean;
}) {
  const { scrollRef, resolvedItems, searchItem, renderSearchableMessageText, stopSettlement } =
    source;
  const {
    setRevealed,
    pinnedRef,
    hasNewerRef,
    readerIntentArmRef,
    readerIntentStartRef,
    programmaticScrollRef,
    disclosureKeepsUnpinnedRef,
  } = reading;
  const { userMessageDisclosureMemoryRef, applyCanSkipTipCatchup } = folds;
  const {
    applyPinned,
    followRef,
    syncScrollBaseline,
    writeScrollTop,
    cancelLeaveFallback,
    clearReaderIntent,
    stopFollow,
    requestEarlierFromReader,
  } = pin;

  const onWheel = (event: {
    deltaY: number;
    deltaX: number;
    target: EventTarget | null;
    currentTarget: EventTarget | null;
  }) => {
    // Nested overflow (code / notice pre) or mostly-horizontal pan: not
    // timeline reader intent. A real timeline wheel in either direction
    // releases the disclosure fence; downward movement may then re-pin
    // naturally when it reaches the bottom.
    if (!eventFromScrollerDom(event)) {
      return;
    }
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
      return;
    }
    if (wheelConsumedByNestedScrollable(event)) {
      return;
    }
    stopSettlement();
    disclosureKeepsUnpinnedRef.current = false;
    programmaticScrollRef.current = 0;
    if (event.deltaY >= 0) {
      const node = scrollRef.current;
      readerIntentStartRef.current = node
        ? { scrollTop: node.scrollTop, maxScroll: maxScrollOf(node) }
        : null;
      return;
    }
    requestEarlierFromReader();
  };

  /** Touch / stylus / mouse drag on the scroller — explicit leave (not layout). */
  const onPointerDown = (event: {
    button: number;
    pointerType: string;
    target: EventTarget | null;
    currentTarget: EventTarget | null;
  }) => {
    // Primary button / touch / pen only. Ignore right-click etc.
    if ((event.button && event.pointerType === "mouse") || !eventFromScrollerDom(event)) {
      return;
    }
    stopSettlement();
    // Clicks on chips/buttons/links must not arm — their settle collapse
    // also drops scrollTop and would false-unpin. Drag on prose/scroller may.
    if (
      event.target instanceof Element &&
      event.target.closest("button, a, input, textarea, select, [role='button']")
    ) {
      return;
    }
    disclosureKeepsUnpinnedRef.current = false;
    programmaticScrollRef.current = 0;
    const node =
      event.currentTarget instanceof HTMLElement ? event.currentTarget : scrollRef.current;
    readerIntentArmRef.current = true;
    readerIntentStartRef.current = node
      ? { scrollTop: node.scrollTop, maxScroll: maxScrollOf(node) }
      : null;
  };

  const onKeyDown = (event: {
    key: string;
    target: EventTarget | null;
    currentTarget: EventTarget | null;
  }) => {
    if (!eventFromScrollerDom(event)) {
      return;
    }
    if (
      event.key === "ArrowUp" ||
      event.key === "ArrowDown" ||
      event.key === "PageUp" ||
      event.key === "PageDown" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      stopSettlement();
      disclosureKeepsUnpinnedRef.current = false;
      // Reader navigation supersedes a pending camera/anchor scroll echo,
      // including downward keys that do not explicitly release the pin.
      programmaticScrollRef.current = 0;
      const node = scrollRef.current;
      readerIntentStartRef.current = node
        ? { scrollTop: node.scrollTop, maxScroll: maxScrollOf(node) }
        : null;
    }
    if (event.key !== "ArrowUp" && event.key !== "PageUp" && event.key !== "Home") {
      return;
    }
    requestEarlierFromReader();
  };

  const snapToBottom = useCallback(
    (node: HTMLElement) => {
      clearReaderIntent();
      stopFollow();
      cancelLeaveFallback();
      writeScrollTop(node, Math.max(0, node.scrollHeight - node.clientHeight));
      syncScrollBaseline(node);
      followRef.current = {
        ...followRef.current,
        lastHeight: node.scrollHeight,
        lastClientHeight: node.clientHeight,
        cameraTop: null,
      };
      applyCanSkipTipCatchup(false);
    },
    [
      applyCanSkipTipCatchup,
      cancelLeaveFallback,
      clearReaderIntent,
      stopFollow,
      syncScrollBaseline,
      writeScrollTop,
      followRef,
    ],
  );

  const beginUserMessageDisclosureChange = useCallback(
    (messageBody: HTMLElement, disclosureControl: HTMLElement) => {
      const node = scrollRef.current;
      if (!node || !node.contains(messageBody)) {
        return null;
      }
      const keepBottom = autoFollow && pinnedRef.current && !hasNewerRef.current;
      if (keepBottom) {
        return () => {
          const current = scrollRef.current;
          if (current) {
            snapToBottom(current);
          }
        };
      }

      disclosureKeepsUnpinnedRef.current = true;

      const scrollerRect = node.getBoundingClientRect();
      const group = messageBody.closest<HTMLElement>("[data-og-timeline-group-anchor]");
      const groupRect = group?.getBoundingClientRect();
      // Expanding from a visible message top keeps the beginning in place.
      // Collapsing after reading deep in the message keeps the disclosure
      // control in place because the message top is already above the viewport.
      const anchor =
        group &&
        groupRect &&
        groupRect.top >= scrollerRect.top - 1 &&
        groupRect.top < scrollerRect.bottom
          ? group
          : disclosureControl;
      const beforeTop = anchor.getBoundingClientRect().top - scrollerRect.top;

      return () => {
        const current = scrollRef.current;
        if (!current || !current.contains(anchor)) {
          return;
        }
        const currentScrollerTop = current.getBoundingClientRect().top;
        const afterTop = anchor.getBoundingClientRect().top - currentScrollerTop;
        const delta = afterTop - beforeTop;
        if (Math.abs(delta) > 0.5) {
          writeScrollTop(current, current.scrollTop + delta);
        }
        applyPinned(false);
        syncScrollBaseline(current);
      };
    },
    [
      applyPinned,
      autoFollow,
      snapToBottom,
      syncScrollBaseline,
      writeScrollTop,
      scrollRef,
      pinnedRef,
      hasNewerRef,
      disclosureKeepsUnpinnedRef,
    ],
  );

  const userMessageDisclosureContext = useMemo<UserMessageDisclosureContextValue>(
    () => ({
      expandedByMessageId: userMessageDisclosureMemoryRef.current,
      beginChange: beginUserMessageDisclosureChange,
      labels: {
        showMore: userMessageDisclosureLabels?.showMore,
        showLess: userMessageDisclosureLabels?.showLess,
      },
    }),
    [
      beginUserMessageDisclosureChange,
      userMessageDisclosureLabels?.showMore,
      userMessageDisclosureLabels?.showLess,
      userMessageDisclosureMemoryRef,
    ],
  );
  const timelineGroupEntryContext = useMemo<TimelineGroupEntryContext>(
    () => ({
      userMessageDisclosureContext,
      behavior: {
        renderMessageActions,
        renderMessageText: renderSearchableMessageText,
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
      },
    }),
    [
      loadRetainedArtifact,
      loadRetainedScreenshot,
      loadVideoArtifactPlayback,
      onMemoryClick,
      onOpenSession,
      onReconnect,
      renderAuthNeeded,
      renderMessageActions,
      renderSearchableMessageText,
      resolveProviderLogo,
      toolRegistry,
      genieLoading,
      turnSummary,
      userMessageDisclosureContext,
    ],
  );

  const releaseSearchPin = useCallback(() => {
    applyPinned(false);
    stopFollow();
    setRevealed(true);
  }, [applyPinned, stopFollow, setRevealed]);
  useTimelineSearchNavigation(
    scrollRef,
    searchItem?.id,
    searchTarget,
    releaseSearchPin,
    resolvedItems,
  );

  return { onWheel, onPointerDown, onKeyDown, snapToBottom, timelineGroupEntryContext };
}

export type ReaderInput = ReturnType<typeof useReaderInput>;
