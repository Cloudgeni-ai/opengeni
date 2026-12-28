import { useContext, useEffect, useLayoutEffect } from "react";
import type { OlderHistoryLoader } from "../../older-history";
import { timelineAnchorCorrection, timelineHasSelection } from "../timeline-anchor";
import { animateTimelineSettlement } from "../timeline-settlement";
import type { TimelineFollow } from "./follow";
import type { LiveFolds } from "./live-folds";
import type { TimelinePin } from "./pin";
import type { ReaderInput } from "./reader-input";
import { TimelineReadingPlaceContext } from "./reading-place";
import type { ReadingState } from "./reading-state";
import {
  OLDER_PREFETCH_MARGIN_PX,
  OLDER_PREFETCH_ROOT_MARGIN,
  type OlderLoadAttempt,
  PIN_THRESHOLD_PX,
  cancelFrame,
  cssEscapeAttribute,
  invokeOlderLoad,
  isNearBottom,
  maxScrollOf,
  requestFrame,
} from "./scroll-geometry";
import { START_CONTROL_TOP_PX } from "./chrome";
import type { TimelineSource } from "./source";

/** Keeping the reader's place when content above or below changes height. */
export function useTimelineLayout({
  source,
  reading,
  folds,
  pin,
  input,
  follow,
  autoFollow,
  hasOlder,
  loadingOlder,
  loadingOldest,
  onLoadOlder,
  hasNewer,
  loadingNewer,
  onLoadNewer,
}: {
  source: TimelineSource;
  reading: ReadingState;
  folds: LiveFolds;
  pin: TimelinePin;
  input: ReaderInput;
  follow: TimelineFollow;
  autoFollow: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  loadingOldest: boolean;
  onLoadOlder: OlderHistoryLoader | undefined;
  hasNewer: boolean;
  loadingNewer: boolean;
  onLoadNewer: (() => unknown) | undefined;
}) {
  const {
    scrollRef,
    searchTargetRef,
    sourceItems,
    olderBoundaryKey,
    requestNewer,
    previousSourceIdsRef,
    previousSourceBoundaryRef,
    readingAnchorRef,
    settlementRef,
    settlementAnimationRef,
    olderPageBudgetRef,
    olderDemand,
    setOlderDemand,
    readableTurns,
  } = source;
  const {
    topSentinelRef,
    bottomSentinelRef,
    previousBulkFirstKeyRef,
    allGroups,
    setBulkActive,
    olderPrefetchArmedRef,
    olderPrefetchArmed,
    setOlderPrefetchArmed,
    olderLoadAttemptRef,
    setUnderfillSettledAttempt,
    resizeFollowRafRef,
    questionNavMinViewportRef,
    scheduleQuestionNavRef,
    setAwayFromTip,
    firstGroupKey,
    opensWithOwnSend,
    revealed,
    setRevealed,
    pinnedRef,
    hasNewerRef,
    wantPinRef,
    pendingJumpToStartRef,
    jumpToStartLoadingRef,
    previousFirstItemIdRef,
    previousScrollHeightRef,
    lastScrollTopRef,
    lastMaxScrollRef,
    lastScrollHeightRef,
    lastClientHeightRef,
    disclosureKeepsUnpinnedRef,
    disclosureToggleRef,
    tipGapBeforeCommitRef,
    pendingReaderLeaveRef,
    foldMemoryRef,
    heldStartRef,
    setHeldStartTop,
    topBeforeCommitRef,
  } = reading;
  const {
    userMessageDisclosureMemoryRef,
    seenActivityIdsRef,
    firstItemGroupKeyRef,
    firstItemGroupOffsetTopRef,
    firstItemContentTopRef,
    firstItemId,
    bulkRender,
    groups,
  } = folds;
  const {
    applyPinned,
    rearmOlderPrefetchAfterLeavingTop,
    revealedRef,
    contentShrinkBaselineRef,
    syncScrollBaseline,
    writeScrollTop,
    clearPendingReaderLeave,
    clearReaderIntent,
    stopFollow,
  } = pin;
  const { snapToBottom } = input;
  const { requestOlderIfUnderfilled, scheduleQuestionNav, driveFollow, placeHeldRef } = follow;

  // The single post-commit scroll authority. Runs after EVERY commit (no dep
  // list): any commit may change content height, and the decision is cheap.
  // Also the ONLY writer of the prepend-correction baselines
  // (previousFirstItemIdRef / previousScrollHeightRef / group offset maps).
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- Deliberately runs after every commit.
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    const previousFirstItemId = previousFirstItemIdRef.current;
    const previousFirstItemGroupKey = firstItemGroupKeyRef.current;
    const previousFirstItemGroupOffsetTop = firstItemGroupOffsetTopRef.current;
    const previousItemContentTop = firstItemContentTopRef.current;
    const previousScrollTop = lastScrollTopRef.current;
    const previousMaxScroll = lastMaxScrollRef.current;
    const wasAtLiveTailBeforeCommit =
      previousMaxScroll <= 1 ||
      previousMaxScroll - previousScrollTop < Math.min(PIN_THRESHOLD_PX, previousMaxScroll);
    const firstItemChanged = !!previousFirstItemId && firstItemId !== previousFirstItemId;
    const sourceChanged = olderBoundaryKey !== previousSourceBoundaryRef.current;
    const retainedSource =
      sourceItems?.some((item) => previousSourceIdsRef.current.has(item.id)) ?? false;
    const prepended = sourceChanged && retainedSource;
    previousSourceBoundaryRef.current = olderBoundaryKey;
    previousSourceIdsRef.current = new Set(sourceItems?.map((item) => item.id));
    const readingAnchor = readingAnchorRef.current;
    readingAnchorRef.current = null;
    const tipGapBeforeCommit = tipGapBeforeCommitRef.current;
    tipGapBeforeCommitRef.current = null;
    const settlement = settlementRef.current;
    settlementRef.current = null;
    const attempt = olderLoadAttemptRef.current;
    const committedZeroOverlapOlderReplacement = !!(
      attempt?.[2]?.committed &&
      sourceChanged &&
      !retainedSource
    );
    const restorePrependAnchor = () => {
      const correction = readingAnchor && timelineAnchorCorrection(node, readingAnchor);
      if (correction != null) {
        if (Math.abs(correction) > 1) writeScrollTop(node, node.scrollTop + correction);
        return;
      }
      // Keep the reader on the same retained rows. Prefer the exact first-item
      // content coordinate (needed when a prepend merges inside one group),
      // then the retained group offset, then scrollHeight as a final fallback.
      // If native anchoring already applied the same shift, leave scrollTop.
      let delta: number | null = null;
      if (previousFirstItemId && previousItemContentTop != null) {
        const itemEl = node.querySelector(
          `[data-og-item="${cssEscapeAttribute(previousFirstItemId)}"]`,
        );
        if (itemEl instanceof HTMLElement) {
          const scrollerTop = node.getBoundingClientRect().top;
          const currentItemTop = itemEl.getBoundingClientRect().top - scrollerTop + node.scrollTop;
          delta = Math.round(currentItemTop - previousItemContentTop);
        }
      }
      const anchorKey = previousFirstItemGroupKey;
      const anchorEl =
        anchorKey != null
          ? node.querySelector(`[data-og-group-key="${cssEscapeAttribute(anchorKey)}"]`)
          : null;
      if (
        delta == null &&
        anchorEl instanceof HTMLElement &&
        previousFirstItemGroupOffsetTop != null
      ) {
        const moved = Math.round(anchorEl.offsetTop - previousFirstItemGroupOffsetTop);
        if (moved) {
          delta = moved;
        }
      }
      if (delta == null) {
        const heightDelta = Math.round(node.scrollHeight - previousScrollHeightRef.current);
        if (heightDelta > 0) {
          delta = heightDelta;
        }
      }
      if (delta != null) {
        const expected = previousScrollTop + delta;
        if (Math.abs(node.scrollTop - expected) > 2) {
          writeScrollTop(node, expected);
        }
      }
    };
    if (pendingJumpToStartRef.current && firstItemChanged && !loadingOldest) {
      // The oldest window landed — jump against the NEW DOM, and skip the
      // prepend correction (it would shift the reader away from the top).
      // While it is still loading, an older page fetched before the press can
      // still be drawn: that one is an ordinary prepend.
      pendingJumpToStartRef.current = false;
      stopFollow();
      writeScrollTop(node, 0);
    } else if (wantPinRef.current && !hasNewer) {
      // Jump-to-latest was pressed on a history window and the tip window is
      // in THIS commit — consume pre-paint so the first tip frame is already
      // at the bottom (post-paint consumption flashed one clamped frame).
      wantPinRef.current = false;
      if (autoFollow) {
        applyPinned(true);
        snapToBottom(node);
      }
    } else if (placeHeldRef.current && !pinnedRef.current) {
      // Just reopened where its reader was: that place is already set above.
    } else if (committedZeroOverlapOlderReplacement) {
      // An oldest-directed bounded page can replace every previously mounted
      // row. Its receipt is the only causal proof that this is backward
      // progress rather than live-tail forward eviction. Anchor at the bottom
      // seam before recording this window's scroll baselines so an unpinned
      // reader stays adjacent to the history they were reading.
      clearPendingReaderLeave();
      stopFollow();
      writeScrollTop(node, maxScrollOf(node));
      if (attempt?.[1] === 1 && pinnedRef.current) {
        applyPinned(false);
      }
    } else if (prepended) {
      const olderAttemptState = olderLoadAttemptRef.current?.[1];
      const underfillOwned =
        !!olderLoadAttemptRef.current &&
        olderAttemptState !== 1 &&
        olderAttemptState !== 2 &&
        olderAttemptState !== 3;
      if (
        autoFollow &&
        pinnedRef.current &&
        !hasNewer &&
        !pendingReaderLeaveRef.current &&
        (wasAtLiveTailBeforeCommit || underfillOwned)
      ) {
        // Still following the live tip: underfill, or a prefetch the reader
        // started and then returned from. Park at the new tip. A stale pin
        // while they are actually up in a short window (gap is not inside
        // PIN_THRESHOLD of maxScroll, so wasAtLiveTail is false) restores.
        clearPendingReaderLeave();
        snapToBottom(node);
      } else {
        restorePrependAnchor();
        if (autoFollow && pinnedRef.current && !hasNewer) {
          // Geometry or a pending extension/programmatic leave proves the
          // reader was browsing history even if the pin ref has not settled.
          stopFollow();
          clearPendingReaderLeave();
          applyPinned(false);
        }
      }
    } else if (
      autoFollow &&
      !pinnedRef.current &&
      !hasNewer &&
      disclosureKeepsUnpinnedRef.current &&
      tipGapBeforeCommit !== null &&
      tipGapBeforeCommit <= 1 &&
      disclosureToggleRef.current?.element.isConnected === true &&
      disclosureToggleRef.current.expandedAtClick === "true" &&
      disclosureToggleRef.current.element.getAttribute("aria-expanded") === "false" &&
      !timelineHasSelection(node)
    ) {
      // A toggle keeps the view where the reader left it, but once the
      // reader has closed it again and sits at the very end, nothing is open
      // for them to read: new content follows like any reader at the tip,
      // instead of growing out of view behind a Jump to latest.
      disclosureKeepsUnpinnedRef.current = false;
      disclosureToggleRef.current = null;
      applyPinned(true);
      snapToBottom(node);
    } else if (!pinnedRef.current && readingAnchor && readableTurns) {
      // A live work row moves behind newly streamed prose. Correct only the
      // residual movement native anchoring did not absorb, using the reader's
      // retained paragraph/control rather than the moving row's outer box.
      const correction = timelineAnchorCorrection(node, readingAnchor);
      if (correction !== null && Math.abs(correction) > 1) {
        writeScrollTop(node, node.scrollTop + correction);
      }
      const focused = readingAnchor.find((anchor) => anchor.focused)?.element;
      if (
        focused &&
        node.contains(focused) &&
        node.ownerDocument.activeElement === node.ownerDocument.body
      ) {
        focused.focus({ preventScroll: true });
      }
    } else if (autoFollow && pinnedRef.current && !hasNewer) {
      // Load/remount (still hidden): hard-park. Live tip after reveal: ease.
      // Pending unarmed leave: tip *growth* must not yank (Vimium during stream).
      // Flat/shrink commits (fold) still recover — height did not grow under us.
      if (!revealedRef.current) {
        snapToBottom(node);
      } else if (pendingReaderLeaveRef.current) {
        if (node.scrollHeight <= lastScrollHeightRef.current) {
          clearPendingReaderLeave();
          driveFollow(node);
        }
      } else {
        driveFollow(node);
      }
    }
    // After a prepend, if restore left us below the top prefetch band,
    // re-arm so a later approach can load again. Still cooling while parked
    // inside the band (short pages) — that stops the y=0 load loop.
    if (prepended && !pinnedRef.current && node.scrollTop > OLDER_PREFETCH_MARGIN_PX) {
      rearmOlderPrefetchAfterLeavingTop(node);
    }
    scheduleQuestionNav();
    previousFirstItemIdRef.current = firstItemId;
    previousScrollHeightRef.current = node.scrollHeight;
    syncScrollBaseline(node);
    // offsetTop queries are O(groups); skip while pinned at the live tip
    // (every stream token used to remeasure the whole timeline).
    firstItemGroupKeyRef.current = groups[0]?.key ?? null;
    const needOffsets =
      prepended ||
      firstItemChanged ||
      !pinnedRef.current ||
      hasNewer ||
      firstItemContentTopRef.current == null;
    if (needOffsets) {
      const committedFirstGroupKey = firstItemGroupKeyRef.current;
      const firstGroupEl = committedFirstGroupKey
        ? node.querySelector(`[data-og-group-key="${cssEscapeAttribute(committedFirstGroupKey)}"]`)
        : null;
      firstItemGroupOffsetTopRef.current =
        firstGroupEl instanceof HTMLElement ? firstGroupEl.offsetTop : null;
      const firstItemEl = firstItemId
        ? node.querySelector(`[data-og-item="${cssEscapeAttribute(firstItemId)}"]`)
        : null;
      firstItemContentTopRef.current =
        firstItemId && firstItemEl instanceof HTMLElement
          ? firstItemEl.getBoundingClientRect().top -
            node.getBoundingClientRect().top +
            node.scrollTop
          : null;
    }

    if (settlement) settlementAnimationRef.current = animateTimelineSettlement(settlement);

    if (jumpToStartLoadingRef.current && !loadingOldest) {
      // The commit that ends the load also carries its window: what is still
      // pending now found nothing to swap in.
      pendingJumpToStartRef.current = false;
    }
    jumpToStartLoadingRef.current = loadingOldest;
    const topBefore = topBeforeCommitRef.current;
    topBeforeCommitRef.current = null;
    if (sourceChanged && topBefore !== null) {
      const held = heldStartRef.current;
      const inView = held
        ? Math.abs(topBefore - held.scrollTop) <= 2
        : olderPrefetchArmedRef.current && topBefore < START_CONTROL_TOP_PX * 2;
      // At the very top the control is already where the reader saw it.
      const top =
        inView && node.scrollTop > 0 && (prepended || committedZeroOverlapOlderReplacement)
          ? (held?.top ?? START_CONTROL_TOP_PX - Math.max(0, topBefore))
          : null;
      heldStartRef.current = top === null ? null : { top, scrollTop: node.scrollTop };
      setHeldStartTop(top);
    }

    // Promise settlement is not itself permission to retry. A receipt-marked
    // accepted page retires its exact owner on this commit even when projection
    // is empty or merges into the same first item. Without that mark, retain
    // the compatibility fallback: a retained prior boundary proves prepend,
    // while a missing prior boundary is forward eviction and merely rebases.
    if (!attempt) {
      return;
    }
    if (!attempt[2]?.committed && attempt[0] === olderBoundaryKey) {
      return;
    }
    if (
      !attempt[2]?.committed &&
      attempt[0] &&
      !sourceItems?.find((entry) => entry.id === attempt[0])
    ) {
      attempt[0] = olderBoundaryKey;
      return;
    }
    if (!attempt[1] || !hasOlder) {
      setUnderfillSettledAttempt((olderLoadAttemptRef.current = null));
      return;
    }
    // Boundary progress retires the request owner. A late settlement from
    // that completed prefetch cannot mutate the new window's cooldown owner.
    olderLoadAttemptRef.current = [olderBoundaryKey, 2];
    // Bound automatic work, but let continued upward input replenish demand.
    // Only a committed first-party receipt proves that another page is safe.
    if (
      attempt[2]?.committed &&
      !pinnedRef.current &&
      hasOlder &&
      node.scrollTop <= OLDER_PREFETCH_MARGIN_PX &&
      olderPageBudgetRef.current > 0
    ) {
      olderPageBudgetRef.current -= 1;
      olderLoadAttemptRef.current = null;
      setOlderDemand((value) => value + 1);
    }
    rearmOlderPrefetchAfterLeavingTop(node);
    requestOlderIfUnderfilled(node);
  });

  // First paint / session remount: keep the scroller hidden, snap to tip for
  // two animation frames (late sync layout), then reveal. Does not change the
  // live tip-follow law used once `revealed` is true.
  // A timeline reopened where its reader was shows nothing else first: it is
  // revealed at that place, or here once the place turns out to be gone.
  const restoring = useContext(TimelineReadingPlaceContext)?.restoring === true;
  useLayoutEffect(() => {
    if (revealed || restoring || !allGroups.length) {
      return;
    }
    let cancelled = false;
    let frame2 = 0;
    const park = () => {
      const node = scrollRef.current;
      if (node && autoFollow && pinnedRef.current && !hasNewerRef.current) {
        snapToBottom(node);
      }
    };
    park();
    if (opensWithOwnSend) {
      // Revealed in this commit, before the browser paints it.
      setRevealed(true);
      return;
    }
    const frame1 = requestFrame(() => {
      if (cancelled) {
        return;
      }
      park();
      frame2 = requestFrame(() => {
        if (cancelled) {
          return;
        }
        park();
        setRevealed(true);
      });
    });
    return () => {
      cancelled = true;
      cancelFrame(frame1);
      if (frame2) {
        cancelFrame(frame2);
      }
    };
  }, [
    revealed,
    restoring,
    allGroups.length,
    autoFollow,
    snapToBottom,
    opensWithOwnSend,
    scrollRef,
    pinnedRef,
    hasNewerRef,
    setRevealed,
  ]);

  // A cleared timeline (stream identity change) re-arms the reveal + prefetch
  // gate and returns to bottom-follow for the next session's first paint.
  useLayoutEffect(() => {
    if (allGroups.length > 0) {
      return;
    }
    if (revealed) {
      setRevealed(false);
    }
    if (olderPrefetchArmedRef.current) {
      olderPrefetchArmedRef.current = false;
      setOlderPrefetchArmed(false);
    }
    wantPinRef.current = false;
    pendingJumpToStartRef.current = false;
    heldStartRef.current = null;
    setHeldStartTop(null);
    previousFirstItemIdRef.current = null;
    previousScrollHeightRef.current = 0;
    lastScrollTopRef.current = 0;
    lastMaxScrollRef.current = 0;
    lastScrollHeightRef.current = 0;
    lastClientHeightRef.current = 0;
    firstItemGroupKeyRef.current = null;
    firstItemGroupOffsetTopRef.current = null;
    firstItemContentTopRef.current = null;
    foldMemoryRef.current.clear();
    userMessageDisclosureMemoryRef.current.clear();
    disclosureKeepsUnpinnedRef.current = false;
    clearReaderIntent();
    contentShrinkBaselineRef.current = null;
    seenActivityIdsRef.current.clear();
    applyPinned(true);
  }, [
    allGroups.length,
    revealed,
    applyPinned,
    clearReaderIntent,
    setRevealed,
    olderPrefetchArmedRef,
    setOlderPrefetchArmed,
    wantPinRef,
    pendingJumpToStartRef,
    previousFirstItemIdRef,
    previousScrollHeightRef,
    lastScrollTopRef,
    lastMaxScrollRef,
    lastScrollHeightRef,
    lastClientHeightRef,
    firstItemGroupKeyRef,
    firstItemGroupOffsetTopRef,
    firstItemContentTopRef,
    foldMemoryRef,
    userMessageDisclosureMemoryRef,
    disclosureKeepsUnpinnedRef,
    contentShrinkBaselineRef,
    seenActivityIdsRef,
    heldStartRef,
    setHeldStartTop,
  ]);

  // Parent commits cover the initial/history-loading cases. Disclosure state
  // changes are child-local, so the ResizeObserver below owns dynamic collapse
  // and expansion after mount.
  useEffect(() => {
    const node = scrollRef.current;
    if (node) {
      requestOlderIfUnderfilled(node);
    }
  });

  // Clear the bulk-paint marker a frame after it renders, so rows appended
  // live (streams, new turns) animate exactly as before.
  useLayoutEffect(() => {
    previousBulkFirstKeyRef.current = firstGroupKey;
    if (!bulkRender) {
      return;
    }
    setBulkActive(true);
    const frame = requestFrame(() => setBulkActive(false));
    return () => cancelFrame(frame);
  }, [bulkRender, firstGroupKey, previousBulkFirstKeyRef, setBulkActive]);

  // Prefetch older history only after the reader scrolls up from the tip.
  // Once armed, the sentinel trips early so backfill is usually rendered
  // (and its scroll delta corrected) before the reader reaches it. Gated so
  // a short prepend that leaves the sentinel intersecting cannot loop.
  useEffect(() => {
    const root = scrollRef.current;
    const target = topSentinelRef.current;
    if (
      !root ||
      !target ||
      !olderPrefetchArmed ||
      !hasOlder ||
      loadingOlder ||
      !onLoadOlder ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const intersecting = entries.some((entry) => entry.isIntersecting);
        if (!intersecting) {
          // Left the top band. A settled ordinary prefetch releases its exact
          // owner here; a still-pending request remains cooling so a quick
          // leave/re-enter cannot overlap it.
          const attempt = olderLoadAttemptRef.current;
          if (attempt?.[1] === 2 || attempt?.[1] === 3) {
            olderLoadAttemptRef.current = null;
          }
          return;
        }
        // Both automatic underfill and ordinary prefetch use one boundary
        // owner. In particular, live growth cannot arm a second sentinel load
        // while the short-window request that preceded it is still pending.
        if (olderLoadAttemptRef.current) {
          return;
        }
        const attempt: OlderLoadAttempt = (olderLoadAttemptRef.current = [olderBoundaryKey, 1]);
        const noProgress = () => {
          if (!scrollRef.current || olderLoadAttemptRef.current !== attempt) {
            return;
          }
          attempt[1] = 3;
          if (root.scrollTop > OLDER_PREFETCH_MARGIN_PX) {
            olderLoadAttemptRef.current = null;
          } else if (maxScrollOf(root) <= 1) {
            attempt[1] = 0;
            setUnderfillSettledAttempt(attempt);
          }
        };
        // Preserve legacy fire-and-forget top-band retries: the callback has
        // synchronously returned, but this visit remains cooling until exit.
        // Only rejection/throw/exact `false` is a no-progress receipt. Other
        // fulfillment retains the pending owner until boundary commit;
        // otherwise a delayed prepend could overlap a same-boundary request.
        if (
          !invokeOlderLoad(onLoadOlder, noProgress, attempt) &&
          olderLoadAttemptRef.current === attempt
        ) {
          olderLoadAttemptRef.current[1] = 2;
          requestOlderIfUnderfilled(root);
        }
      },
      { root, rootMargin: OLDER_PREFETCH_ROOT_MARGIN },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [
    firstGroupKey,
    hasOlder,
    loadingOlder,
    olderBoundaryKey,
    olderPrefetchArmed,
    olderDemand,
    onLoadOlder,
    requestOlderIfUnderfilled,
    scrollRef,
    topSentinelRef,
    olderLoadAttemptRef,
    setUnderfillSettledAttempt,
  ]);

  // History view: page forward when the reader nears the bottom of the current
  // non-tip window. Does not pull the whole gap — one density-bounded page.
  useEffect(() => {
    const root = scrollRef.current;
    const target = bottomSentinelRef.current;
    if (
      !root ||
      !target ||
      !hasNewer ||
      loadingNewer ||
      !onLoadNewer ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        // An underfilled history window has both sentinels visible. Advancing
        // it automatically would undo an explicit older-page navigation.
        if (maxScrollOf(root) > 1 && entries.some((entry) => entry.isIntersecting)) {
          requestNewer();
        }
      },
      { root, rootMargin: "0px 0px 1200px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [
    hasNewer,
    loadingNewer,
    onLoadNewer,
    requestNewer,
    firstGroupKey,
    scrollRef,
    bottomSentinelRef,
  ]);

  // Late layout that React commits cannot see (images decoding, fonts, code
  // blocks) grows content without a commit. While pinned, soft-follow the tip;
  // unpinned: do nothing — chasing those shifts was the wobble. Coalesce RO
  // into one rAF.
  useEffect(() => {
    const node = scrollRef.current;
    const inner = node?.firstElementChild;
    if (!node || !inner || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      if (resizeFollowRafRef.current != null) {
        return;
      }
      resizeFollowRafRef.current = requestFrame(() => {
        resizeFollowRafRef.current = null;
        const current = scrollRef.current;
        if (!current) {
          return;
        }
        // A viewport that shrank below the pill's minimum hides it now, not
        // on the next scroll.
        if (questionNavMinViewportRef.current > 0) scheduleQuestionNavRef.current();
        requestOlderIfUnderfilled(current);
        if (!autoFollow || !pinnedRef.current || hasNewerRef.current) {
          return;
        }
        // Still unveiling the first tip frame: hard-park (no ease settle).
        if (!revealedRef.current) {
          snapToBottom(current);
          return;
        }
        driveFollow(current);
      });
    });
    observer.observe(inner);
    // The scroller's own box moves the bottom too (window resize, composer
    // growing): clientHeight changes with no inner resize and no commit.
    observer.observe(node);
    return () => {
      observer.disconnect();
      if (resizeFollowRafRef.current != null) {
        cancelFrame(resizeFollowRafRef.current);
        resizeFollowRafRef.current = null;
      }
    };
  }, [
    autoFollow,
    driveFollow,
    requestOlderIfUnderfilled,
    snapToBottom,
    scrollRef,
    resizeFollowRafRef,
    questionNavMinViewportRef,
    scheduleQuestionNavRef,
    pinnedRef,
    hasNewerRef,
    revealedRef,
  ]);

  // Entering a non-tip history window: drop any live pin so the page bottom
  // cannot re-stick follow across loadNewer. Leaving it (the tip window
  // landed): honor a pending Jump-to-latest, or re-pin a reader already parked
  // at what just became the live bottom — paging forward to the tip must not
  // strand them unpinned watching new content grow below.
  useEffect(() => {
    // Closing find is paint-only; it must not trigger this history-to-tip rule.
    if (searchTargetRef.current) return;
    if (hasNewer) {
      stopFollow();
      applyPinned(false);
      return;
    }
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    if (wantPinRef.current) {
      wantPinRef.current = false;
      if (autoFollow) {
        applyPinned(true);
        snapToBottom(node);
      }
      return;
    }
    if (autoFollow && !pinnedRef.current && isNearBottom(node)) {
      applyPinned(true);
    }
  }, [
    hasNewer,
    autoFollow,
    applyPinned,
    snapToBottom,
    stopFollow,
    searchTargetRef,
    scrollRef,
    wantPinRef,
    pinnedRef,
  ]);

  // After the scroll authority above has settled each commit, record whether
  // the reader is away from the tip (content can land below an unpinned
  // reader without any scroll event).
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- Deliberately runs after every commit.
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node && !pinnedRef.current) setAwayFromTip(!isNearBottom(node));
  });
}
