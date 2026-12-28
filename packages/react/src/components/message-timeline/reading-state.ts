import { useRef, useState } from "react";
import { FLOATING_CONTROLS_MIN_VIEWPORT_PX } from "../../lib/phone-touch";
import type { FoldRestingState } from "../../timeline";
import { isOwnSendItem } from "../../timeline/own-send";
import { useReadingProgress } from "../timeline-reading-progress";
import { END_ROOM_PX, FLOATING_ROOM_PX } from "./contexts";
import { timelineGroupKey } from "./group-identity";
import type { OlderLoadAttempt, QuestionNav } from "./scroll-geometry";
import type { TimelineSource } from "./source";

/** Where the reader is: pinned to the newest message or reading further up. */
export function useReadingState({
  source,
  autoFollow,
  questionNavMinViewportHeight,
  floatingControls,
  hasNewer,
}: {
  source: TimelineSource;
  autoFollow: boolean;
  questionNavMinViewportHeight: number;
  floatingControls: boolean;
  hasNewer: boolean;
}) {
  const { scrollRef, resolvedItems, projectedGroups } = source;

  const topSentinelRef = useRef<HTMLDivElement | null>(null);
  const bottomSentinelRef = useRef<HTMLDivElement | null>(null);
  const previousBulkFirstKeyRef = useRef<string | null | undefined>(undefined);
  const [pinned, setPinned] = useState(true);
  const { groups: allGroups, release: releaseProgress } = useReadingProgress(
    projectedGroups,
    autoFollow && pinned && !hasNewer,
    scrollRef.current,
  );
  const [canSkipTipCatchup, setCanSkipTipCatchup] = useState(false);
  const canSkipTipCatchupRef = useRef(false);
  const [bulkActive, setBulkActive] = useState(true);
  // Older history prefetch is user-driven: a window shorter than the viewport
  // + rootMargin would otherwise keep the top sentinel intersecting and fetch
  // history forever while the reader sits at the tip. Arm on first scroll-up.
  const olderPrefetchArmedRef = useRef(false);
  const [olderPrefetchArmed, setOlderPrefetchArmed] = useState(false);
  // A collapsed history tail can be shorter than the viewport. In that state
  // there is no upward scroll range, so reader intent can never arm the top
  // sentinel. Request one older page per loaded window until history either
  // fills the viewport or the host reports that no older rows remain. Each
  // attempt owns the oldest loaded item boundary across BOTH the automatic
  // underfill and reader-driven sentinel paths. Live-tail appends do not
  // advance older pagination or release that exact owner.
  const olderLoadAttemptRef = useRef<OlderLoadAttempt | null>(null);
  const [underfillSettledAttempt, setUnderfillSettledAttempt] = useState<OlderLoadAttempt | null>(
    null,
  );
  const underfillRetryReadyRef = useRef(false);
  const resizeFollowRafRef = useRef<number | null>(null);
  const questionNavFrameRef = useRef<number | null>(null);
  const [questionNav, setQuestionNav] = useState<QuestionNav | null>(null);
  const questionNavMinViewportRef = useRef(questionNavMinViewportHeight);
  questionNavMinViewportRef.current = floatingControls
    ? Math.max(questionNavMinViewportHeight, FLOATING_CONTROLS_MIN_VIEWPORT_PX)
    : questionNavMinViewportHeight;
  const scheduleQuestionNavRef = useRef<() => void>(() => {});
  // Unpinned is not the same as away from the tip: selecting text or opening a
  // disclosure hands the view to the reader while they are still at the
  // bottom. Offer the jump only once there is something below them, or a newer
  // window / catch-up to skip.
  const [awayFromTip, setAwayFromTip] = useState(false);
  const jumpPillShown = autoFollow && ((!pinned && awayFromTip) || hasNewer || canSkipTipCatchup);
  const firstGroupKey = allGroups[0] ? timelineGroupKey(allGroups[0]) : null;
  // Content stays invisible until the tip is hard-parked across a short
  // post-commit settle (two rAFs). That absorbs sync late layout while hidden
  // so load/remount does not ease into the tip — live tip-follow is unchanged
  // once revealed. A flash of the window's TOP is still structurally impossible.
  // A timeline that opens with a message the person just sent here (the
  // accepted-create handoff, a prompt shown while its chat is created or
  // loaded, a send into an empty chat) has no history to settle, so it shows
  // in its first frame; loaded histories still park first.
  const opensWithOwnSend = isOwnSendItem(resolvedItems[0]);
  const [revealed, setRevealed] = useState(opensWithOwnSend);
  // Mirror `pinned` into a ref, written ONLY by applyPinned, so the
  // ResizeObserver rAF (a stable closure) reads the live value and a snap can
  // never race a just-unpinned reader across a pending React commit.
  const pinnedRef = useRef(true);
  // History windows (`hasNewer`) have a bottom that is not the live tip.
  // Pin/follow must ignore that floor — otherwise loadNewer appends yank the
  // reader to the new page bottom. LoadOlder prepends already stay put because
  // the reader is unpinned and scroll anchoring / delta correction owns place.
  const hasNewerRef = useRef(hasNewer);
  hasNewerRef.current = hasNewer;
  // Jump-to-latest pressed while a history window is showing: the pin must
  // wait for the tip window to actually land (`hasNewer` → false) — pinning
  // immediately would snap to the bottom of the CURRENT history page and
  // page-crawl forward through the gap.
  const wantPinRef = useRef(false);
  // Jump-to-start pressed: consume on the commit that swaps the window so the
  // scroll-to-top write races neither the old DOM nor the prepend correction.
  const pendingJumpToStartRef = useRef(false);
  // Identifies the newest Jump-to-start click so a settling promise callback
  // from an earlier click can never clear a re-click's pending flag.
  const jumpToStartSeqRef = useRef(0);
  /** Whether the last commit showed the start of the chat as loading. */
  const jumpToStartLoadingRef = useRef(false);
  // "Jump to start" sits above the oldest row, so older rows landing would carry
  // it out from under a reader about to press it. When that happens it keeps its
  // place in the viewport (px from the scrollport's top) until the scroll
  // position next moves away from `scrollTop`.
  const heldStartRef = useRef<{ top: number; scrollTop: number } | null>(null);
  const [heldStartTop, setHeldStartTop] = useState<number | null>(null);
  const topBeforeCommitRef = useRef<number | null>(null);
  // Prepend detection: the oldest loaded item's id changes exactly when older
  // history lands (including the merge-into-first-group case where the first
  // GROUP key is retained). Item ids, not group keys, are the durable signal.
  const previousFirstItemIdRef = useRef<string | null>(null);
  const previousScrollHeightRef = useRef(0);
  // Per-commit place memory for unpinned prepend restore (see layout effect).
  // Paired with max/height/client for clamp-conservation reader-intent math.
  const lastScrollTopRef = useRef(0);
  const lastMaxScrollRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const lastClientHeightRef = useRef(0);
  /**
   * Armed by pointerdown on the scroller. Immediate geometric scroll-up unpins
   * while armed (scrollbar / touch drag). Wheel/keys unpin directly. Extension
   * jumps (Vimium) settle via scrollend while the camera is idle.
   */
  const readerIntentArmRef = useRef(false);
  /** Gesture-start geometry survives commits before the native scroll event. */
  const readerIntentStartRef = useRef<{ scrollTop: number; maxScroll: number } | null>(null);
  /**
   * Count of camera/snap scrollTop writes whose scroll echoes are not yet
   * consumed. A boolean was wrong when the browser coalesced two writes into
   * one scroll event (or fired two) — use a count, and clear to 0 on echo.
   */
  const programmaticScrollRef = useRef(0);
  /**
   * Disclosure height changes are not reader navigation. While an unpinned
   * Show more/less state is active, its clamp/native-anchor scroll echoes must
   * never geometrically re-enable bottom-follow. A later real reader navigation
   * or explicit Jump to latest releases this fence.
   */
  const disclosureKeepsUnpinnedRef = useRef(false);
  /**
   * The in-place disclosure the reader last toggled while that fence holds,
   * with its `aria-expanded` at the click. The click's own commit can land
   * before the disclosure's open state does, so "closed" is judged against
   * that receipt, never the attribute alone.
   */
  const disclosureToggleRef = useRef<{ element: Element; expandedAtClick: string | null } | null>(
    null,
  );
  /** Distance from the end measured on the DOM right before this commit. */
  const tipGapBeforeCommitRef = useRef<number | null>(null);
  /**
   * Unarmed scroll-away observed; waiting for scrollend (or rAF fallback).
   * Blocks layout tip-follow so a stream token cannot yank before leave settles.
   */
  const pendingReaderLeaveRef = useRef(false);
  /** Fallback leave check when `scrollend` is missing (one rAF, not a timer). */
  const leaveFallbackRafRef = useRef<number | null>(null);
  // Resting fold state per durable group id (see fold-memory.ts). Outlives the
  // deliberate chip remounts (activity→turn wrap, nested key flips) so a fold
  // that already settled closed — or that the reader closed — never reopens.
  const foldMemoryRef = useRef<Map<string, FoldRestingState>>(new Map());
  // Live work disclosures that are open. While open, that turn's progress
  // notes read inside the disclosure, so their copies above it fold away.
  const [openLiveFolds, setOpenLiveFolds] = useState<ReadonlySet<string>>(() => new Set());
  const openLiveFoldsRef = useRef<ReadonlySet<string>>(openLiveFolds);
  const liveNoteIdsByWorkRef = useRef<ReadonlyMap<string, readonly string[]>>(new Map());
  const liveFoldMotionRef = useRef<{ frame: number | null; finish: () => void } | null>(null);
  // The bottom-space loan currently on the scroller, by owner.
  const liveFoldReserveRef = useRef<object | null>(null);
  // writeScrollTop is declared further down; the fold reaches it through this.
  const writeScrollTopRef = useRef<(node: HTMLElement, top: number) => void>(() => {});
  // Room below the last row at the true end, read by the stable fold callback.
  const endRoomRef = useRef(END_ROOM_PX);
  endRoomRef.current = END_ROOM_PX + (floatingControls ? FLOATING_ROOM_PX : 0);

  return {
    topSentinelRef,
    bottomSentinelRef,
    previousBulkFirstKeyRef,
    pinned,
    setPinned,
    allGroups,
    releaseProgress,
    setCanSkipTipCatchup,
    canSkipTipCatchupRef,
    bulkActive,
    setBulkActive,
    olderPrefetchArmedRef,
    olderPrefetchArmed,
    setOlderPrefetchArmed,
    olderLoadAttemptRef,
    underfillSettledAttempt,
    setUnderfillSettledAttempt,
    underfillRetryReadyRef,
    resizeFollowRafRef,
    questionNavFrameRef,
    questionNav,
    setQuestionNav,
    questionNavMinViewportRef,
    scheduleQuestionNavRef,
    setAwayFromTip,
    jumpPillShown,
    firstGroupKey,
    opensWithOwnSend,
    revealed,
    setRevealed,
    pinnedRef,
    hasNewerRef,
    wantPinRef,
    pendingJumpToStartRef,
    jumpToStartSeqRef,
    jumpToStartLoadingRef,
    heldStartRef,
    heldStartTop,
    setHeldStartTop,
    topBeforeCommitRef,
    previousFirstItemIdRef,
    previousScrollHeightRef,
    lastScrollTopRef,
    lastMaxScrollRef,
    lastScrollHeightRef,
    lastClientHeightRef,
    readerIntentArmRef,
    readerIntentStartRef,
    programmaticScrollRef,
    disclosureKeepsUnpinnedRef,
    disclosureToggleRef,
    tipGapBeforeCommitRef,
    pendingReaderLeaveRef,
    leaveFallbackRafRef,
    foldMemoryRef,
    openLiveFolds,
    setOpenLiveFolds,
    openLiveFoldsRef,
    liveNoteIdsByWorkRef,
    liveFoldMotionRef,
    liveFoldReserveRef,
    writeScrollTopRef,
    endRoomRef,
  };
}

export type ReadingState = ReturnType<typeof useReadingState>;
