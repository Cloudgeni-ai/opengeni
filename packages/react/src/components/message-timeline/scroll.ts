import { useEffect } from "react";
import {
  TIP_FOLLOW_READER_UP_EPS_PX,
  TIP_FOLLOW_SHRINK_EPS_PX,
  readerScrollUpPx,
} from "../tip-follow";
import type { TimelineFollow } from "./follow";
import type { TimelinePin } from "./pin";
import type { ReadingState } from "./reading-state";
import { isNearBottom, maxScrollOf } from "./scroll-geometry";
import type { TimelineSource } from "./source";

/** What a scroll means: reading, leaving the newest message or asking for earlier history. */
export function useTimelineScroll({
  source,
  reading,
  pin,
  follow,
  autoFollow,
  hasNewer,
}: {
  source: TimelineSource;
  reading: ReadingState;
  pin: TimelinePin;
  follow: TimelineFollow;
  autoFollow: boolean;
  hasNewer: boolean;
}) {
  const { scrollRef } = source;
  const {
    olderPrefetchArmedRef,
    setOlderPrefetchArmed,
    setAwayFromTip,
    pinnedRef,
    wantPinRef,
    lastScrollTopRef,
    lastMaxScrollRef,
    readerIntentArmRef,
    readerIntentStartRef,
    programmaticScrollRef,
    disclosureKeepsUnpinnedRef,
    pendingReaderLeaveRef,
    heldStartRef,
    setHeldStartTop,
  } = reading;
  const {
    applyPinned,
    rearmOlderPrefetchAfterLeavingTop,
    followRef,
    syncScrollBaseline,
    cancelLeaveFallback,
    clearPendingReaderLeave,
    clearReaderIntent,
    stopFollow,
    releasePinAfterScrollSettled,
    scheduleLeaveFallback,
    requestEarlierFromReader,
  } = pin;
  const { scheduleQuestionNav, driveFollow } = follow;

  // Pinned: layout/camera recover tip debt; wheel/keys/pointer-arm unpin
  // immediately; extension jumps settle via scrollend (or one-rAF fallback).
  // Do not tip-follow-yank an in-flight unarmed scroll-away — that ate Vimium.
  const onScroll = () => {
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    // Only an unpinned reader's distance matters for the jump.
    if (!pinnedRef.current) setAwayFromTip(!isNearBottom(node));
    if (heldStartRef.current && Math.abs(node.scrollTop - heldStartRef.current.scrollTop) > 2) {
      heldStartRef.current = null;
      setHeldStartTop(null);
    }
    scheduleQuestionNav();
    const previousTop = lastScrollTopRef.current;
    const previousMaxScroll = lastMaxScrollRef.current;
    const nextTop = node.scrollTop;
    const nextMaxScroll = maxScrollOf(node);
    const nextHeight = node.scrollHeight;
    const readerUp = readerScrollUpPx(previousTop, nextTop, previousMaxScroll, nextMaxScroll);
    const maxFell = nextMaxScroll < previousMaxScroll - 1;
    const readerArmed = readerIntentArmRef.current;
    const readerIntentStart = readerIntentStartRef.current;
    const cumulativeReaderUp =
      readerArmed && readerIntentStart
        ? readerScrollUpPx(
            readerIntentStart.scrollTop,
            nextTop,
            readerIntentStart.maxScroll,
            nextMaxScroll,
          )
        : readerUp;
    const heightShrunk =
      followRef.current.lastHeight > 0 &&
      nextHeight < followRef.current.lastHeight - TIP_FOLLOW_SHRINK_EPS_PX;
    // Consume all pending camera-write echoes (browsers may coalesce writes).
    const programmatic = programmaticScrollRef.current > 0;
    if (programmatic) {
      programmaticScrollRef.current = 0;
    }
    if (disclosureKeepsUnpinnedRef.current) {
      stopFollow();
      applyPinned(false);
      syncScrollBaseline(node);
      return;
    }

    if (programmatic && !pinnedRef.current) {
      // Restore/camera writes while reading history are not a return to the tip.
      // Still expire a pending Jump-to-latest latch: the in-window jump itself
      // is a programmatic snap, and a later reader scroll-away can arrive
      // before that echo is consumed. Skipping this left the latch armed and
      // snapped the reader when hasNewer later flipped false.
      syncScrollBaseline(node);
      if (wantPinRef.current && !isNearBottom(node)) {
        wantPinRef.current = false;
      }
      return;
    }

    if (autoFollow && pinnedRef.current && !hasNewer) {
      // Fold / composer / SessionChrome: viewport shrink raises maxScroll without
      // growing content. Must hit tipFollow before we adopt the new clientHeight
      // (the near-bottom branch used to poison lastClientHeight and skip glue).
      const previousClient = followRef.current.lastClientHeight;
      const viewportShrunk =
        previousClient > 0 && node.clientHeight < previousClient - TIP_FOLLOW_SHRINK_EPS_PX;
      const nearBottomPinned = isNearBottom(node);
      // Movement up that neither a shrinking range nor the camera explains.
      const readerLeaving =
        !nearBottomPinned &&
        (pendingReaderLeaveRef.current || readerUp > TIP_FOLLOW_READER_UP_EPS_PX);
      // Fold / composer content shrink: compensate before baseline sync so
      // driveFollow still sees the pre-shrink scrollTop (avoid double-subtract).
      // A reader who leaves while the content gets shorter (a wider chat) is
      // still a reader who leaves.
      if ((heightShrunk || maxFell || viewportShrunk) && !readerLeaving) {
        clearReaderIntent();
        clearPendingReaderLeave();
        driveFollow(node);
        return;
      }
      // The browser reports the camera's write and a reader's movement right
      // after it as one scroll. What the write doesn't explain is the reader.
      if (programmatic && (nearBottomPinned || readerUp <= TIP_FOLLOW_READER_UP_EPS_PX)) {
        // Camera-write echo: consume it, sync the SHELL baselines only. The
        // camera's growth baselines (lastHeight / lastClientHeight) belong to
        // tipFollowStep — adopting them here made every echo "consume" growth
        // that arrived without a commit (motion/Radix height animations of
        // nested tools, late layout). Echoes fire before rAF callbacks, so the
        // step saw frameGrowth=0, never heated, and the cold ~42px/s settle
        // let bursty growth park the tip under the chrome.
        syncScrollBaseline(node);
        return;
      }
      syncScrollBaseline(node);
      if (nearBottomPinned) {
        clearPendingReaderLeave();
      }
      // Pointer-dragged scroll-up away from tip. Layout churn never arms this.
      if (readerArmed && cumulativeReaderUp > TIP_FOLLOW_READER_UP_EPS_PX && !nearBottomPinned) {
        clearReaderIntent();
        requestEarlierFromReader();
        rearmOlderPrefetchAfterLeavingTop(node);
        return;
      }
      // Tip grew under a still viewport (no reader-up): track the new growth
      // immediately and ease only any debt that already existed.
      // Reader/extension scroll-up in progress: do not yank — scrollend decides.
      // Near-bottom with tipDebt≈0 stays the quiet path (do not broaden follow
      // inside PIN_THRESHOLD — that fights small intentional scroll-ups).
      if (!nearBottomPinned && readerUp <= TIP_FOLLOW_READER_UP_EPS_PX) {
        if (!pendingReaderLeaveRef.current) {
          driveFollow(node);
        }
      } else if (!nearBottomPinned && readerUp > TIP_FOLLOW_READER_UP_EPS_PX) {
        pendingReaderLeaveRef.current = true;
        scheduleLeaveFallback();
      }
      // Near-bottom reader jiggle: stay quiet, and leave the camera's growth
      // baselines alone — adopting them here stole the heat of growth the
      // step had not seen yet (the next driveFollow then settled cold and
      // parked short inside the pin band).
      return;
    }

    syncScrollBaseline(node);
    if (programmatic) {
      // Anchor restoration is never permission to resume tip-follow.
      return;
    }
    const nearBottom = isNearBottom(node);

    // Re-pin only when the reader moved toward/at the tip. Prepend restore
    // and overflow-anchor raise scrollTop by roughly the same amount as
    // maxScroll; treating that as a scroll-down
    // re-pinned a compact-tail history reader (their preserved gap falls
    // inside PIN_THRESHOLD once the window is tall) and snapped them back.
    // A commit may already have adopted this scroll position into the layout
    // baseline. Explicit wheel/key/pointer intent retains its own start so
    // returning to the tip still re-pins after that interleaving.
    // Passive wheel handlers may run after compositor scrolling; retain the
    // earlier layout baseline when it still contains that reader movement.
    const returnStart =
      readerIntentStart && readerIntentStart.scrollTop <= previousTop ? readerIntentStart : null;
    const inserted = Math.max(0, nextMaxScroll - (returnStart?.maxScroll ?? previousMaxScroll));
    const towardTip = nextTop - (returnStart?.scrollTop ?? previousTop) - inserted;
    // Explicit intent may reach the exact live bottom despite intervening
    // streaming growth. Keep subtracting that growth: native anchoring alone
    // conserves the gap and must never qualify as reader movement.
    const explicitReturnToBottom = returnStart !== null && nextMaxScroll - nextTop <= 1;
    const nextPinned =
      !hasNewer && nearBottom && towardTip > 0.5 && (inserted <= 1 || explicitReturnToBottom);
    if (!nextPinned) {
      stopFollow();
    }
    const focused = node.ownerDocument.activeElement;
    if (
      nextPinned &&
      focused instanceof HTMLElement &&
      focused.hasAttribute("data-og-prompt") &&
      node.contains(focused)
    ) {
      // Question navigation focuses its destination. Returning to the live
      // tip releases that stale reader ownership before the commit snapshot.
      node.focus({ preventScroll: true });
    }
    applyPinned(nextPinned);
    // A far-from-bottom scroll while a Jump-to-latest is pending is the reader
    // changing their mind: drop the latch, or a stale one (host rejected or
    // never flipped hasNewer) would fire a surprise pin + snap whenever the
    // reader later pages to the tip themselves. Our own snaps land AT the
    // bottom, so their echoes read nearBottom and keep a live latch.
    if (wantPinRef.current && !nearBottom) {
      wantPinRef.current = false;
    }
    if (nextPinned) {
      clearReaderIntent();
      return;
    }
    if (readerIntentStart) {
      // This scroll already accounted for the gesture's movement. Retain a
      // fresh start for continuous input across the next commit, not stale
      // movement that could turn a later native clamp into a return to tip.
      readerIntentStartRef.current = { scrollTop: nextTop, maxScroll: nextMaxScroll };
    }
    if (!olderPrefetchArmedRef.current) {
      olderPrefetchArmedRef.current = true;
      setOlderPrefetchArmed(true);
    }
    // Re-arm older prefetch only after leaving the top band (scroll down into
    // content). Never re-arm/load from continued scroll toward y=0.
    rearmOlderPrefetchAfterLeavingTop(node);
  };

  const onScrollEnd = () => {
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    cancelLeaveFallback();
    // Engines can emit scrollend between tiny pointer steps. Keep the pinned
    // gesture's cumulative leave budget until it actually leaves the tip.
    if (!pinnedRef.current || !readerIntentArmRef.current) clearReaderIntent();
    if (disclosureKeepsUnpinnedRef.current) {
      programmaticScrollRef.current = 0;
      stopFollow();
      applyPinned(false);
      syncScrollBaseline(node);
      return;
    }
    if (programmaticScrollRef.current > 0) {
      programmaticScrollRef.current = 0;
      syncScrollBaseline(node);
      return;
    }
    releasePinAfterScrollSettled(node);
  };
  // React 18 has no `onScrollEnd` prop: it warns and never calls it, while
  // `supportsScrollEndEvent()` still makes the camera wait for scrollend. A
  // native listener (re-bound each commit, so it always sees this render's
  // handler and scroller) works on every supported React version.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    node.addEventListener("scrollend", onScrollEnd);
    return () => node.removeEventListener("scrollend", onScrollEnd);
  });

  return { onScroll };
}

export type TimelineScroll = ReturnType<typeof useTimelineScroll>;
