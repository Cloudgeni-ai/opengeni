import { useCallback, useContext, useEffect, useLayoutEffect, useRef } from "react";
import { prefersReducedMotion } from "../../lib/motion";
import type { OlderHistoryLoader } from "../../older-history";
import { timelineGroupIndexAtSequence } from "../../timeline/focus-sequence";
import { QUESTION_NAV_MARGIN_PX } from "../../timeline/question-nav-model";
import {
  TIP_FOLLOW_SHRINK_EPS_PX,
  tipFollowCompensateViewportShrink,
  tipFollowObserveContentShrink,
  tipFollowStep,
} from "../tip-follow";
import { JUMP_TO_LATEST_CATCHUP_DEBT_PX } from "./chrome";
import type { LiveFolds } from "./live-folds";
import type { TimelinePin } from "./pin";
import type { ReaderInput } from "./reader-input";
import { TimelineReadingPlaceContext, readTimelinePlace } from "./reading-place";
import type { ReadingState } from "./reading-state";
import {
  type OlderLoadAttempt,
  cancelFrame,
  contentTopOf,
  cssEscapeAttribute,
  invokeOlderLoad,
  maxScrollOf,
  readQuestionNav,
  requestFrame,
  sameQuestionNav,
} from "./scroll-geometry";
import type { TimelineSource } from "./source";

/** Following new messages down, and returning to the newest one. */
export function useTimelineFollow({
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
}: {
  source: TimelineSource;
  reading: ReadingState;
  folds: LiveFolds;
  pin: TimelinePin;
  input: ReaderInput;
  focusSequence: number | null | undefined;
  autoFollow: boolean;
  followOwnSend: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: OlderHistoryLoader | undefined;
  hasNewer: boolean;
  onJumpToLatest: (() => void | Promise<void>) | undefined;
}) {
  const { scrollRef, resolvedItems, olderBoundaryKey, readableTurns } = source;
  const {
    olderLoadAttemptRef,
    setUnderfillSettledAttempt,
    questionNavFrameRef,
    setQuestionNav,
    questionNavMinViewportRef,
    scheduleQuestionNavRef,
    setRevealed,
    pinnedRef,
    hasNewerRef,
    wantPinRef,
    pendingJumpToStartRef,
    jumpToStartSeqRef,
    jumpToStartLoadingRef,
    lastScrollTopRef,
    lastScrollHeightRef,
    disclosureKeepsUnpinnedRef,
    pendingReaderLeaveRef,
  } = reading;
  const { groups, applyCanSkipTipCatchup } = folds;
  const {
    applyPinned,
    revealedRef,
    followRef,
    followFrameRef,
    contentShrinkBaselineRef,
    syncScrollBaseline,
    writeScrollTop,
    cancelLeaveFallback,
    stopFollow,
    releasePinFromReader,
  } = pin;
  const { snapToBottom } = input;

  const requestOlderIfUnderfilled = useCallback(
    (node: HTMLElement, retry?: OlderLoadAttempt) => {
      let currentAttempt = olderLoadAttemptRef.current;
      if (retry && (currentAttempt !== retry || retry[0] !== olderBoundaryKey)) {
        // AnimatePresence may retain the exiting button briefly. Its stale
        // handler cannot replace a newer exact owner.
        return;
      }
      const underfilled = maxScrollOf(node) <= 1;
      if (!retry && underfilled && currentAttempt?.[1] === 3) {
        // A receipted prefetch already declined or failed while the viewport
        // was still scrollable. Collapse may later remove the scroll range;
        // promote that exact owner to Retry without issuing another request.
        currentAttempt[1] = 0;
        setUnderfillSettledAttempt(currentAttempt);
        return;
      }
      if (!retry && underfilled && currentAttempt?.[1] === 2) {
        // A settled ordinary prefetch owns only this visit to the top band.
        // If its resulting window cannot scroll, yield to automatic underfill
        // so the reader is not stranded behind a cooldown they cannot exit.
        currentAttempt = olderLoadAttemptRef.current = null;
      }
      // clientHeight=0 is pre-layout/headless, not evidence that the rendered
      // history underfills a real viewport.
      if (
        node.clientHeight <= 1 ||
        (!retry && !underfilled) ||
        !hasOlder ||
        loadingOlder ||
        !onLoadOlder ||
        (currentAttempt && !retry)
      ) {
        return;
      }
      const attempt: OlderLoadAttempt = (olderLoadAttemptRef.current = [olderBoundaryKey]);
      setUnderfillSettledAttempt(null);
      // Every underfill request owns the ordinary sentinel too, even if reader
      // intent had not armed it yet when this short-window request began.
      const noProgress = () => {
        if (scrollRef.current && olderLoadAttemptRef.current === attempt) {
          setUnderfillSettledAttempt(attempt);
        }
      };
      // Legacy fire-and-forget callbacks keep the one-shot behavior. Hosts
      // that return the real promise opt into safe rejection/no-progress retry;
      // exact `false` is the first-party request-not-accepted receipt.
      // All other fulfillment retains this exact owner until its prepend
      // boundary commits; promise settlement alone cannot prove progress.
      invokeOlderLoad(onLoadOlder, noProgress, attempt, !retry);
    },
    [
      hasOlder,
      loadingOlder,
      olderBoundaryKey,
      onLoadOlder,
      olderLoadAttemptRef,
      setUnderfillSettledAttempt,
      scrollRef,
    ],
  );
  const scheduleQuestionNav = useCallback(() => {
    if (!readableTurns || questionNavFrameRef.current != null) {
      return;
    }
    questionNavFrameRef.current = requestFrame(() => {
      questionNavFrameRef.current = null;
      const node = scrollRef.current;
      // A short viewport (a narrow embed above a decision card) has no room
      // for a floating pill that would cover the very rows being read.
      // clientHeight <= 1 is pre-layout/headless, not a short viewport.
      const roomy =
        node !== null &&
        (node.clientHeight <= 1 || node.clientHeight >= questionNavMinViewportRef.current);
      const next = node && roomy ? readQuestionNav(node) : null;
      setQuestionNav((current) => (sameQuestionNav(current, next) ? current : next));
    });
  }, [readableTurns, questionNavFrameRef, scrollRef, questionNavMinViewportRef, setQuestionNav]);
  scheduleQuestionNavRef.current = scheduleQuestionNav;
  useEffect(
    () => () => {
      if (questionNavFrameRef.current != null) {
        cancelFrame(questionNavFrameRef.current);
        questionNavFrameRef.current = null;
      }
    },
    [questionNavFrameRef],
  );
  const jumpToQuestion = (key: string) => {
    const node = scrollRef.current;
    const top = node ? contentTopOf(node, key) : null;
    if (!node || top === null) {
      return;
    }
    // Explicit reader navigation: leave the tip and park the question on top.
    releasePinFromReader();
    wantPinRef.current = false;
    disclosureKeepsUnpinnedRef.current = false;
    writeScrollTop(node, Math.max(0, top - QUESTION_NAV_MARGIN_PX));
    // Hand keyboard/accessibility focus to the actual destination. This also
    // gives native scroll anchoring the new question rather than an old work
    // row when the bounded context subsequently gains a later history page.
    node
      .querySelector<HTMLElement>(`[data-og-group-key="${cssEscapeAttribute(key)}"]`)
      ?.focus({ preventScroll: true });
    syncScrollBaseline(node);
    scheduleQuestionNav();
  };

  // Land once on the moment an inbox item or a notification points at.
  // Deliberately dependency-free: it retries after every commit until the
  // target row is laid out, and the ref guard makes the state update run once
  // per focus sequence, so it cannot chain renders.
  const focusedSequenceRef = useRef<number | null>(null);
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- retries each commit; ref-guarded to run once
  useLayoutEffect(() => {
    if (!focusSequence || focusedSequenceRef.current === focusSequence) return;
    const index = timelineGroupIndexAtSequence(
      groups.map((entry) => entry.group),
      focusSequence,
    );
    const key = index >= 0 ? groups[index]?.key : undefined;
    const node = scrollRef.current;
    if (!key || !node || contentTopOf(node, key) === null) return;
    focusedSequenceRef.current = focusSequence;
    setRevealed(true);
    jumpToQuestion(key);
  });

  // Reopened from Settings: put the row the reader was at back where it was,
  // before the first paint. Without that row (it was inside an opened step),
  // land on the group that holds the same moment. The page around the timeline
  // (its header, an open side panel) can still take its place in the commits
  // right after, so the place is held for two frames, as the tip is when a
  // chat opens there. Meanwhile it wins over anchoring to the screen.
  const readingPlace = useContext(TimelineReadingPlaceContext);
  const restoredPlaceRef = useRef<object | null>(null);
  const placeHeldRef = useRef(false);
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- retries each commit; ref-guarded to run once
  useLayoutEffect(() => {
    const place = readingPlace?.restore;
    const node = scrollRef.current;
    const arrived = restoredPlaceRef.current === place;
    if (readingPlace?.givenUp && restoredPlaceRef.current && node) {
      // The view that held the place is gone, and its row with it.
      restoredPlaceRef.current = null;
      placeHeldRef.current = false;
      applyPinned(true);
      snapToBottom(node);
      return;
    }
    if (!place || !node || (arrived && !placeHeldRef.current)) return;
    if (arrived && pinnedRef.current) {
      placeHeldRef.current = false;
      return;
    }
    const index = timelineGroupIndexAtSequence(
      groups.map((entry) => entry.group),
      place.sequence,
    );
    const group = index >= 0 ? groups[index]?.key : undefined;
    const row = contentTopOf(node, place.key);
    const top = row ?? (group === undefined ? null : contentTopOf(node, group));
    if (top === null) return;
    if (!arrived) releasePinFromReader();
    writeScrollTop(node, Math.max(0, top - (row === null ? QUESTION_NAV_MARGIN_PX : place.offset)));
    syncScrollBaseline(node);
    if (arrived) return;
    restoredPlaceRef.current = place;
    placeHeldRef.current = true;
    requestFrame(() => requestFrame(() => (placeHeldRef.current = false)));
    setRevealed(true);
    scheduleQuestionNav();
  });
  useLayoutEffect(() => {
    const reader = readingPlace?.reader;
    if (!reader) return;
    const read = () => {
      const node = scrollRef.current;
      if (!node || !revealedRef.current) return null;
      if (pinnedRef.current && !hasNewerRef.current) return "latest";
      return readTimelinePlace(
        node,
        groups.map((entry) => entry.group),
        resolvedItems,
      );
    };
    reader.current = read;
    return () => {
      if (reader.current === read) reader.current = null;
    };
  }, [readingPlace?.reader, groups, resolvedItems, scrollRef, revealedRef, pinnedRef, hasNewerRef]);

  const driveFollowRef = useRef<(node: HTMLElement, now?: number) => void>(
    requestOlderIfUnderfilled as (node: HTMLElement, now?: number) => void,
  );
  const driveFollow = useCallback(
    (node: HTMLElement, nowMs?: number) => {
      if (!pinnedRef.current || hasNewerRef.current) {
        stopFollow();
        return;
      }
      // Reader/extension leave in flight — do not yank back before scrollend.
      if (pendingReaderLeaveRef.current) {
        stopFollow();
        return;
      }
      cancelLeaveFallback();
      // Prefer the rAF timestamp so ease integrates against vsync (and tests
      // can advance a synthetic clock via requestAnimationFrame callbacks).
      const now =
        typeof nowMs === "number"
          ? nowMs
          : typeof performance !== "undefined"
            ? performance.now()
            : Date.now();
      let previousHeight = followRef.current.lastHeight;
      const previousObservedHeight = lastScrollHeightRef.current;
      if (
        contentShrinkBaselineRef.current &&
        previousObservedHeight > 0 &&
        node.scrollHeight > previousObservedHeight
      ) {
        // A reversal ends the collapse sequence. If it remains below the held
        // baseline, adopt the recovered height; if it grew beyond the baseline,
        // leave that baseline for tipFollowStep to observe as real growth.
        contentShrinkBaselineRef.current = null;
        if (node.scrollHeight < previousHeight) {
          followRef.current = {
            ...followRef.current,
            lastHeight: node.scrollHeight,
            cameraTop: null,
          };
          previousHeight = node.scrollHeight;
        }
      }
      const shrinkObservation = tipFollowObserveContentShrink(
        contentShrinkBaselineRef.current,
        previousHeight,
        lastScrollTopRef.current,
        node.scrollHeight,
        node.clientHeight,
      );
      contentShrinkBaselineRef.current = shrinkObservation.baseline;
      // Settle-collapse: compensate Δh from the pre-shrink baseline (browser
      // may already have clamped — don't double-subtract). Keep the follow rAF
      // alive so when collapse ends (or stream resumes) we ease instead of a
      // hard stop → flick. Do NOT tip-ease on the same frame as a real shrink
      // (that fight was the top-of-viewport flicker).
      if (shrinkObservation.compensatedScrollTop !== null) {
        let nextTop = shrinkObservation.compensatedScrollTop;
        // A chrome/composer dock can land on the same frame as a settle-fold
        // (the "turn blocked" moment). Compensate BOTH in one write — adopting
        // the shrunk clientHeight below without gluing left the chrome height
        // behind as cold tip debt.
        const previousClient = followRef.current.lastClientHeight;
        if (previousClient > 0 && node.clientHeight < previousClient - TIP_FOLLOW_SHRINK_EPS_PX) {
          nextTop = tipFollowCompensateViewportShrink(
            nextTop,
            previousClient,
            node.clientHeight,
            node.scrollHeight,
          );
        }
        writeScrollTop(node, nextTop);
        syncScrollBaseline(node);
        followRef.current = {
          ...followRef.current,
          lastHeight: node.scrollHeight,
          lastClientHeight: node.clientHeight,
          running: true,
          lastTs: now,
          // A direct glue write re-based the camera — drop any stale fraction.
          cameraTop: null,
        };
        if (followFrameRef.current == null) {
          followFrameRef.current = requestFrame((frameNow) => {
            followFrameRef.current = null;
            const current = scrollRef.current;
            if (current) {
              driveFollowRef.current(current, frameNow);
            }
          });
        }
        return;
      }
      const result = tipFollowStep(followRef.current, {
        scrollTop: node.scrollTop,
        scrollHeight: node.scrollHeight,
        clientHeight: node.clientHeight,
        now,
        pinned: true,
        reducedMotion: prefersReducedMotion(),
        revealed: revealedRef.current,
      });
      followRef.current = result.state;
      writeScrollTop(node, result.scrollTop);
      syncScrollBaseline(node);
      applyCanSkipTipCatchup(
        result.state.running &&
          maxScrollOf(node) - node.scrollTop >= JUMP_TO_LATEST_CATCHUP_DEBT_PX,
      );
      if (result.state.running) {
        cancelLeaveFallback();
        if (followFrameRef.current == null) {
          followFrameRef.current = requestFrame((frameNow) => {
            followFrameRef.current = null;
            const current = scrollRef.current;
            if (current) {
              driveFollowRef.current(current, frameNow);
            }
          });
        }
      } else if (followFrameRef.current != null) {
        cancelFrame(followFrameRef.current);
        followFrameRef.current = null;
      }
    },
    [
      applyCanSkipTipCatchup,
      cancelLeaveFallback,
      stopFollow,
      syncScrollBaseline,
      writeScrollTop,
      pinnedRef,
      hasNewerRef,
      pendingReaderLeaveRef,
      followRef,
      lastScrollHeightRef,
      contentShrinkBaselineRef,
      lastScrollTopRef,
      followFrameRef,
      scrollRef,
      revealedRef,
    ],
  );
  driveFollowRef.current = driveFollow;

  useEffect(() => stopFollow, [stopFollow]);
  useEffect(() => () => cancelLeaveFallback(), [cancelLeaveFallback]);

  // Back to the live tip and following it: the Jump to latest pill, and the
  // viewer's own new message.
  const returnToTip = useCallback(() => {
    // Returning to the tip explicitly releases reader-owned
    // prose. Clear only this timeline's selection before the
    // synchronous ownership check on the next commit.
    const viewport = scrollRef.current;
    const selection = viewport?.ownerDocument.getSelection();
    if (
      selection &&
      !selection.isCollapsed &&
      (viewport?.contains(selection.anchorNode) || viewport?.contains(selection.focusNode))
    )
      selection.removeAllRanges();
    disclosureKeepsUnpinnedRef.current = false;
    // The last press wins: a jump to start still loading must not scroll this
    // reader to the top when it settles, nor swap in its window. The tip on
    // screen is about to go, so only the host's own jump can replace it.
    const replacesJumpToStart =
      !!onJumpToLatest && (pendingJumpToStartRef.current || jumpToStartLoadingRef.current);
    jumpToStartSeqRef.current += 1;
    pendingJumpToStartRef.current = false;
    if (hasNewer || replacesJumpToStart) {
      // Do not pin against the current history page — its bottom
      // is not the tip. The pin + snap run when the tip window
      // actually lands (`hasNewer` flips false).
      wantPinRef.current = true;
      const node = scrollRef.current;
      if (onJumpToLatest) {
        void Promise.resolve(onJumpToLatest()).then(
          () => {
            // Covers a host that flipped hasNewer before
            // resolving; otherwise the tip-window commit
            // consumes the flag.
            const current = scrollRef.current;
            if (current && wantPinRef.current && !hasNewerRef.current) {
              wantPinRef.current = false;
              applyPinned(true);
              snapToBottom(current);
            }
          },
          () => {
            // The tip reload failed (ordinary network error):
            // an armed latch would fire a surprise snap when
            // the reader later pages to the tip themselves.
            wantPinRef.current = false;
          },
        );
      } else if (node) {
        // No tip reload available: jump within the in-memory
        // window so the newer sentinel can page forward; the
        // latch pins if the tip window eventually lands.
        snapToBottom(node);
      }
      return;
    }
    const node = scrollRef.current;
    if (node) {
      applyPinned(true);
      snapToBottom(node);
    }
  }, [
    applyPinned,
    hasNewer,
    onJumpToLatest,
    snapToBottom,
    scrollRef,
    disclosureKeepsUnpinnedRef,
    wantPinRef,
    hasNewerRef,
    pendingJumpToStartRef,
    jumpToStartSeqRef,
    jumpToStartLoadingRef,
  ]);

  // When the host opts in (the default), a new local send takes the reader back
  // to the live conversation. Track the keys even when disabled so changing the
  // setting does not replay old sends. A send already there at mount never counts.
  const ownSendKeysRef = useRef<ReadonlySet<string> | null>(null);
  useLayoutEffect(() => {
    const keys = new Set<string>();
    let sent = false;
    for (const item of resolvedItems) {
      if (item.kind !== "user-message" || !item.delivery || item.delivery.state === "failed") {
        continue;
      }
      const key = item.reconciliationKey ?? item.id;
      keys.add(key);
      if (ownSendKeysRef.current && !ownSendKeysRef.current.has(key)) sent = true;
    }
    ownSendKeysRef.current = keys;
    if (sent && autoFollow && followOwnSend) returnToTip();
  }, [autoFollow, followOwnSend, resolvedItems, returnToTip]);

  return {
    requestOlderIfUnderfilled,
    scheduleQuestionNav,
    jumpToQuestion,
    driveFollow,
    returnToTip,
    placeHeldRef,
  };
}

export type TimelineFollow = ReturnType<typeof useTimelineFollow>;
