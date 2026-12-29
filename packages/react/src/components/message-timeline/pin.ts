import { useCallback, useEffect, useRef } from "react";
import {
  type TipFollowContentShrinkBaseline,
  type TipFollowState,
  createTipFollowState,
  supportsScrollEndEvent,
  tipFollowCancel,
} from "../tip-follow";
import type { LiveFolds } from "./live-folds";
import type { ReadingState } from "./reading-state";
import {
  OLDER_PREFETCH_MARGIN_PX,
  cancelFrame,
  isNearBottom,
  maxScrollOf,
  requestFrame,
} from "./scroll-geometry";
import type { TimelineSource } from "./source";

/** Pinning to the newest message, and letting go when the reader scrolls away. */
export function useTimelinePin({
  source,
  reading,
  folds,
  autoFollow,
}: {
  source: TimelineSource;
  reading: ReadingState;
  folds: LiveFolds;
  autoFollow: boolean;
}) {
  const { scrollRef, stopSettlement, olderPageBudgetRef, setOlderDemand, readableTurns } = source;
  const {
    setPinned,
    olderPrefetchArmedRef,
    setOlderPrefetchArmed,
    olderLoadAttemptRef,
    revealed,
    pinnedRef,
    hasNewerRef,
    wantPinRef,
    lastScrollTopRef,
    lastMaxScrollRef,
    lastScrollHeightRef,
    lastClientHeightRef,
    readerIntentArmRef,
    readerIntentStartRef,
    programmaticScrollRef,
    disclosureKeepsUnpinnedRef,
    disclosureToggleRef,
    pendingReaderLeaveRef,
    leaveFallbackRafRef,
    writeScrollTopRef,
  } = reading;
  const { applyCanSkipTipCatchup } = folds;

  // The ONLY writer of the pinned flag. Ref and state move together, so
  // behavior (refs read by rAF callbacks) and rendering (the anchor class,
  // the Jump-to-latest button) can never desync.
  const applyPinned = useCallback(
    (value: boolean) => {
      if (pinnedRef.current !== value) {
        pinnedRef.current = value;
        setPinned(value);
      }
      if (!value) {
        applyCanSkipTipCatchup(false);
      }
    },
    [applyCanSkipTipCatchup, pinnedRef, setPinned],
  );

  const rearmOlderPrefetchAfterLeavingTop = useCallback(
    (node: HTMLElement) => {
      if (node.scrollTop > OLDER_PREFETCH_MARGIN_PX) {
        const state = olderLoadAttemptRef.current?.[1];
        if (state === 2 || state === 3) {
          olderLoadAttemptRef.current = null;
        }
      }
    },
    [olderLoadAttemptRef],
  );

  const revealedRef = useRef(revealed);
  revealedRef.current = revealed;

  // Pure tip-follow camera. Pin intent uses clamp conservation, not timers.
  const followRef = useRef<TipFollowState>(createTipFollowState());
  const followFrameRef = useRef<number | null>(null);
  const contentShrinkBaselineRef = useRef<TipFollowContentShrinkBaseline | null>(null);

  const syncScrollBaseline = useCallback(
    (node: HTMLElement) => {
      lastScrollTopRef.current = node.scrollTop;
      lastMaxScrollRef.current = maxScrollOf(node);
      lastScrollHeightRef.current = node.scrollHeight;
      lastClientHeightRef.current = node.clientHeight;
    },
    [lastScrollTopRef, lastMaxScrollRef, lastScrollHeightRef, lastClientHeightRef],
  );

  const writeScrollTop = useCallback(
    (node: HTMLElement, top: number) => {
      const next = Math.max(0, top);
      const before = node.scrollTop;
      if (before === next) {
        return;
      }
      // Unpinned camera/anchor writes invalidate return intent. A pinned
      // pointer gesture still needs its cumulative leave budget across writes.
      if (!pinnedRef.current || !readerIntentArmRef.current) readerIntentStartRef.current = null;
      programmaticScrollRef.current += 1;
      node.scrollTop = next;
      if (node.scrollTop === before) {
        // The engine floored a sub-device-pixel write to a no-op: no scroll echo
        // will ever fire. Counting it would leak the echo count and silently eat
        // a later REAL reader scroll as programmatic.
        programmaticScrollRef.current -= 1;
      }
    },
    [pinnedRef, readerIntentArmRef, readerIntentStartRef, programmaticScrollRef],
  );
  writeScrollTopRef.current = writeScrollTop;

  const cancelLeaveFallback = useCallback(() => {
    if (leaveFallbackRafRef.current != null) {
      cancelFrame(leaveFallbackRafRef.current);
      leaveFallbackRafRef.current = null;
    }
  }, [leaveFallbackRafRef]);

  const clearPendingReaderLeave = useCallback(() => {
    pendingReaderLeaveRef.current = false;
    cancelLeaveFallback();
  }, [cancelLeaveFallback, pendingReaderLeaveRef]);

  const clearReaderIntent = useCallback(() => {
    readerIntentArmRef.current = false;
    readerIntentStartRef.current = null;
  }, [readerIntentArmRef, readerIntentStartRef]);

  const stopFollow = useCallback(() => {
    contentShrinkBaselineRef.current = null;
    followRef.current = tipFollowCancel(followRef.current);
    if (followFrameRef.current != null) {
      cancelFrame(followFrameRef.current);
      followFrameRef.current = null;
    }
  }, []);

  /** Reader left the tip — wheel, keyboard, pointer-armed scroll-up, or scrollend. */
  const releasePinFromReader = useCallback(() => {
    if (!autoFollow || !pinnedRef.current || hasNewerRef.current) {
      return;
    }
    clearReaderIntent();
    clearPendingReaderLeave();
    stopFollow();
    applyPinned(false);
    if (wantPinRef.current) {
      wantPinRef.current = false;
    }
    if (!olderPrefetchArmedRef.current) {
      olderPrefetchArmedRef.current = true;
      setOlderPrefetchArmed(true);
    }
  }, [
    autoFollow,
    applyPinned,
    clearPendingReaderLeave,
    clearReaderIntent,
    stopFollow,
    pinnedRef,
    hasNewerRef,
    wantPinRef,
    olderPrefetchArmedRef,
    setOlderPrefetchArmed,
  ]);

  useEffect(() => {
    if (!readableTurns) return;
    const node = scrollRef.current;
    if (!node) return;
    const onSelection = () => {
      const selection = node.ownerDocument.getSelection();
      if (
        selection &&
        !selection.isCollapsed &&
        node.contains(selection.anchorNode) &&
        node.contains(selection.focusNode)
      ) {
        stopSettlement();
        releasePinFromReader();
        disclosureKeepsUnpinnedRef.current = true;
        disclosureToggleRef.current = null;
      }
    };
    node.ownerDocument.addEventListener("selectionchange", onSelection);
    return () => node.ownerDocument.removeEventListener("selectionchange", onSelection);
  }, [
    readableTurns,
    releasePinFromReader,
    stopSettlement,
    scrollRef,
    disclosureKeepsUnpinnedRef,
    disclosureToggleRef,
  ]);

  /**
   * Settled away from the tip after a scroll the reader made without a wheel,
   * key or pointer on the timeline — Vimium / unfocused PageUp. `onScroll`
   * marks that movement. Without it, the distance is content that grew after
   * the camera's last write (a narrower chat wraps its text to more lines, an
   * image finishes loading), which tip-follow recovers in the next frame.
   */
  const releasePinAfterScrollSettled = useCallback(
    (node: HTMLElement) => {
      if (!autoFollow || !pinnedRef.current || hasNewerRef.current) {
        return;
      }
      if (programmaticScrollRef.current > 0) {
        return;
      }
      if (isNearBottom(node) || maxScrollOf(node) <= 1) {
        clearPendingReaderLeave();
        return;
      }
      if (!pendingReaderLeaveRef.current) {
        return;
      }
      releasePinFromReader();
      rearmOlderPrefetchAfterLeavingTop(node);
    },
    [
      autoFollow,
      clearPendingReaderLeave,
      rearmOlderPrefetchAfterLeavingTop,
      releasePinFromReader,
      pinnedRef,
      hasNewerRef,
      programmaticScrollRef,
      pendingReaderLeaveRef,
    ],
  );

  const scheduleLeaveFallback = useCallback(() => {
    // Prefer scrollend when the engine supports it.
    if (supportsScrollEndEvent()) {
      return;
    }
    cancelLeaveFallback();
    leaveFallbackRafRef.current = requestFrame(() => {
      leaveFallbackRafRef.current = null;
      const current = scrollRef.current;
      if (current) {
        releasePinAfterScrollSettled(current);
      }
    });
  }, [cancelLeaveFallback, releasePinAfterScrollSettled, leaveFallbackRafRef, scrollRef]);

  const requestEarlierFromReader = () => {
    // Upward navigation replaces any earlier downward gesture, even when
    // already unpinned and the engine never delivered scrollend.
    clearReaderIntent();
    releasePinFromReader();
    wantPinRef.current = false;
    // A stationary upward gesture is still demand. Successful short/folded
    // pages may never create enough range to leave the prefetch band.
    olderPageBudgetRef.current = 8;
    if (olderLoadAttemptRef.current?.[1] === 2) {
      olderLoadAttemptRef.current = null;
      setOlderDemand((value) => value + 1);
    }
  };
  const touchPositionRef = useRef<{ x: number; y: number } | null>(null);

  return {
    applyPinned,
    rearmOlderPrefetchAfterLeavingTop,
    revealedRef,
    followRef,
    followFrameRef,
    contentShrinkBaselineRef,
    syncScrollBaseline,
    writeScrollTop,
    cancelLeaveFallback,
    clearPendingReaderLeave,
    clearReaderIntent,
    stopFollow,
    releasePinFromReader,
    releasePinAfterScrollSettled,
    scheduleLeaveFallback,
    requestEarlierFromReader,
    touchPositionRef,
  };
}

export type TimelinePin = ReturnType<typeof useTimelinePin>;
