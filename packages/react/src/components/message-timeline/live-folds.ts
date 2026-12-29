import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { prefersReducedMotion } from "../../lib/motion";
import type { OlderHistoryLoader } from "../../older-history";
import { knownSkillTitles } from "../../timeline/tool-presentation/skills";
import {
  timelineTurnsWithOutput,
  timelineTurnsWithUnloadedSteps,
} from "../../timeline/work-presentation";
import { LIVE_NOTE_FOLD_MS, LIVE_NOTE_GAP_PX, LIVE_NOTE_RESERVE_MS } from "./contexts";
import { useStableTimelineGroupKeys } from "./group-keys";
import type { ReadingState } from "./reading-state";
import { cancelFrame, cssEscapeAttribute, requestFrame } from "./scroll-geometry";
import type { TimelineSource } from "./source";

/** Folding the notes and steps of a turn while it is still running. */
export function useLiveFolds({
  source,
  reading,
  hasOlder,
  loadingOlder,
  onLoadOlder,
}: {
  source: TimelineSource;
  reading: ReadingState;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: OlderHistoryLoader | undefined;
}) {
  const { scrollRef, resolvedItems } = source;
  const {
    previousBulkFirstKeyRef,
    allGroups,
    setCanSkipTipCatchup,
    canSkipTipCatchupRef,
    bulkActive,
    olderLoadAttemptRef,
    underfillSettledAttempt,
    underfillRetryReadyRef,
    scheduleQuestionNavRef,
    firstGroupKey,
    lastScrollTopRef,
    foldMemoryRef,
    openLiveFolds,
    setOpenLiveFolds,
    openLiveFoldsRef,
    liveNoteIdsByWorkRef,
    liveFoldMotionRef,
    liveFoldReserveRef,
    writeScrollTopRef,
    endRoomRef,
  } = reading;

  const reportLiveFold = useCallback(
    (workId: string, open: boolean) => {
      const current = openLiveFoldsRef.current;
      if (current.has(workId) === open) return;
      const next = new Set(current);
      if (open) next.add(workId);
      else next.delete(workId);
      openLiveFoldsRef.current = next;
      liveFoldMotionRef.current?.finish();
      const scroller = scrollRef.current;
      const rows = (liveNoteIdsByWorkRef.current.get(workId) ?? []).flatMap((id) => {
        const row = scroller?.querySelector<HTMLElement>(
          `[data-og-live-note-id="${cssEscapeAttribute(id)}"]`,
        );
        return row ? [row] : [];
      });
      if (!scroller || rows.length === 0) {
        setOpenLiveFolds(next);
        return;
      }
      const header = scroller.querySelector<HTMLElement>(
        `[data-og-work-id="${cssEscapeAttribute(workId)}"] [data-og-work-header="outer"]`,
      );
      const viewTop = scroller.getBoundingClientRect().top;
      const headerTop = header?.getBoundingClientRect().top;
      if (
        !open &&
        header &&
        headerTop !== undefined &&
        (headerTop < viewTop || headerTop > viewTop + scroller.clientHeight)
      ) {
        // Closed from the row's sticky header after reading down the list: the
        // row is no longer where the reader is. Like any big collapse, land on
        // it in one step — the notes return above and the closed row rests at
        // the bottom edge — rather than animating content the reader can't see.
        setOpenLiveFolds(next);
        requestFrame(() =>
          requestFrame(() => {
            const row = header.closest<HTMLElement>("[data-og-timeline-group-anchor]");
            if (!row?.isConnected) return;
            const box = row.getBoundingClientRect();
            const top = scroller.getBoundingClientRect().top;
            const bottom = top + scroller.clientHeight;
            // + the room below the last row, as at the true end.
            if (box.bottom > bottom || box.top < top)
              writeScrollTopRef.current(
                scroller,
                scroller.scrollTop + box.bottom - bottom + endRoomRef.current,
              );
            scheduleQuestionNavRef.current();
          }),
        );
        return;
      }
      // Opening a live row near the bottom drops its one-line preview while its
      // list grows from nothing; closing shrinks the list before the notes have
      // grown back. For that moment the page is shorter than where the reader
      // is, so the browser would clamp the scroll and everything would drop.
      // This runs before that frame paints: keep the reader's position and lend
      // one screen of space at the bottom (the shortfall keeps changing through
      // the commit) until the content has grown back into it.
      const readerTop = lastScrollTopRef.current;
      const reserve = readerTop > 0.5 ? scroller.clientHeight : 0;
      const loan = {};
      if (reserve > 0) {
        liveFoldReserveRef.current = loan;
        scroller.style.paddingBottom = `calc(1.5rem + ${reserve}px)`;
        if (Math.abs(scroller.scrollTop - readerTop) > 0.5)
          writeScrollTopRef.current(scroller, readerTop);
      }
      const releaseReserve = (deadline: number) => {
        // Only this motion's loan; a newer toggle may have replaced it.
        if (reserve === 0 || liveFoldReserveRef.current !== loan) return;
        const needed =
          scroller.scrollTop + scroller.clientHeight - (scroller.scrollHeight - reserve);
        if (needed > 0.5 && performance.now() < deadline && scroller.isConnected) {
          requestFrame(() => releaseReserve(deadline));
          return;
        }
        liveFoldReserveRef.current = null;
        scroller.style.removeProperty("padding-bottom");
      };
      // The notes fold into (or out of) the work row in one short motion. The
      // row glides to where it should rest: opening, into the first note's place
      // (or the top edge, when that note was above view) so its list starts just
      // beneath; closing, down below its returning notes but never past the
      // bottom edge. When everything is in view that is exactly what happens on
      // its own; otherwise the scroll is written in the same frame as the
      // heights, so it cannot lag. Native scroll anchoring is suspended for the
      // motion; inline styles pin the current look across the state commit, end
      // exactly at the classes' resting geometry, and are then removed.
      const workRow = header?.closest<HTMLElement>("[data-og-timeline-group-anchor]") ?? null;
      const rowStart = workRow?.getBoundingClientRect().top;
      const viewBottom = viewTop + scroller.clientHeight;
      let landing =
        open && rowStart !== undefined
          ? Math.max(rows[0]!.getBoundingClientRect().top, viewTop)
          : null;
      const heights = rows.map((row) => (open ? row.offsetHeight : 0));
      const apply = (progress: number) => {
        const shown = open ? 1 - progress : progress;
        rows.forEach((note, index) => {
          // The list gap travels inside the row as padding (margin cancels it),
          // so a shrinking row never overlaps the one above it mid-motion.
          note.style.marginTop = `${-LIVE_NOTE_GAP_PX}px`;
          note.style.paddingTop = `${LIVE_NOTE_GAP_PX * shown}px`;
          note.style.height = `${(heights[index]! + LIVE_NOTE_GAP_PX) * shown}px`;
          note.style.opacity = String(shown);
        });
        if (workRow && rowStart !== undefined && landing !== null) {
          const drift =
            workRow.getBoundingClientRect().top - (rowStart + (landing - rowStart) * progress);
          if (Math.abs(drift) > 0.5)
            writeScrollTopRef.current(scroller, scroller.scrollTop + drift);
        }
      };
      for (const row of rows) {
        row.style.boxSizing = "border-box";
        row.style.overflow = "hidden";
        row.style.overflowAnchor = "none";
      }
      scroller.style.overflowAnchor = "none";
      apply(0);
      const fold: { frame: number | null; finish: () => void } = {
        frame: null,
        finish: () => {
          if (fold.frame != null) cancelFrame(fold.frame);
          for (const row of rows) {
            for (const property of [
              "height",
              "margin-top",
              "padding-top",
              "opacity",
              "overflow",
              "overflow-anchor",
              "box-sizing",
            ])
              row.style.removeProperty(property);
          }
          scroller.style.removeProperty("overflow-anchor");
          releaseReserve(performance.now() + LIVE_NOTE_RESERVE_MS);
          // The row may now be pinned to the top without any scroll: re-place
          // the up arrow (it sits below a pinned work header).
          scheduleQuestionNavRef.current();
          if (liveFoldMotionRef.current === fold) liveFoldMotionRef.current = null;
        },
      };
      liveFoldMotionRef.current = fold;
      const duration = prefersReducedMotion() ? 0 : LIVE_NOTE_FOLD_MS;
      let began: number | null = null;
      const step = (now: number) => {
        fold.frame = null;
        if (!rows.every((row) => row.isConnected)) return fold.finish();
        if (!open && began === null) {
          // Unfolding: the natural heights are known only once the folded
          // class is gone; the inline styles still hold them at zero.
          rows.forEach((note, index) => (heights[index] = note.scrollHeight));
          if (workRow && rowStart !== undefined) {
            const returning = heights.reduce((sum, height) => sum + height + LIVE_NOTE_GAP_PX, 0);
            // The closed row is its header plus one preview line (its list is
            // still collapsing now, so the row's own height is not final yet).
            const closedRow = 2 * (header?.getBoundingClientRect().height ?? 0);
            const lowest = viewBottom - closedRow - endRoomRef.current;
            landing = Math.min(rowStart + returning, Math.max(lowest, rowStart));
          }
        }
        began ??= now;
        const linear = duration === 0 ? 1 : Math.min(1, (now - began) / duration);
        apply(1 - (1 - linear) ** 3);
        if (linear < 1) fold.frame = requestFrame(step);
        else fold.finish();
      };
      fold.frame = requestFrame(step);
      setOpenLiveFolds(next);
    },
    [
      openLiveFoldsRef,
      liveFoldMotionRef,
      scrollRef,
      liveNoteIdsByWorkRef,
      setOpenLiveFolds,
      writeScrollTopRef,
      endRoomRef,
      scheduleQuestionNavRef,
      lastScrollTopRef,
      liveFoldReserveRef,
    ],
  );
  useEffect(
    () => () => {
      liveFoldMotionRef.current?.finish();
    },
    [liveFoldMotionRef],
  );
  const userMessageDisclosureMemoryRef = useRef<Map<string, boolean>>(new Map());
  const seenActivityIdsRef = useRef<Set<string>>(new Set());
  const firstItemGroupKeyRef = useRef<string | null>(null);
  const firstItemGroupOffsetTopRef = useRef<number | null>(null);
  const firstItemContentTopRef = useRef<number | null>(null);
  const firstItemId = resolvedItems[0]?.id ?? null;
  // Pagination ownership follows the oldest committed input, before host
  // filtering and grouping. A page containing only suppressed auth notices
  // still advances this receipt, while live-tail appends leave it unchanged.
  // Promise fulfillment alone does neither, so delayed prepends stay fenced.
  const underfillRetryReady = (underfillRetryReadyRef.current = !!(
    underfillSettledAttempt &&
    underfillSettledAttempt === olderLoadAttemptRef.current &&
    hasOlder &&
    onLoadOlder &&
    !loadingOlder
  ));
  // Bulk paints (the initial tail window, a prepended older window — detected
  // by the first group key changing) must not run per-row entrance animations.
  const firstKeyChangedForBulk =
    previousBulkFirstKeyRef.current !== undefined &&
    previousBulkFirstKeyRef.current !== firstGroupKey;
  const bulkRender = allGroups.length > 0 && (bulkActive || firstKeyChangedForBulk);
  const groups = useStableTimelineGroupKeys(allGroups, !bulkRender, foldMemoryRef.current);
  // Each live progress note → whether its turn's work disclosure is open.
  const [liveNoteFolds, liveNoteIdsByWork] = useMemo(() => {
    const folds = new Map<string, boolean>();
    const byWork = new Map<string, readonly string[]>();
    for (const { group } of groups) {
      if (group.kind !== "activity" || !group.work?.liveNoteIds) continue;
      byWork.set(group.id, group.work.liveNoteIds);
      for (const id of group.work.liveNoteIds) folds.set(id, openLiveFolds.has(group.id));
    }
    return [folds, byWork] as const;
  }, [groups, openLiveFolds]);
  useLayoutEffect(() => {
    liveNoteIdsByWorkRef.current = liveNoteIdsByWork;
  }, [liveNoteIdsByWork, liveNoteIdsByWorkRef]);
  const turnsWithOutput = useMemo(() => timelineTurnsWithOutput(resolvedItems), [resolvedItems]);
  const skillTitles = useMemo(() => knownSkillTitles(resolvedItems), [resolvedItems]);
  // By value, so a new timeline with the same unloaded turns re-renders no rows.
  const unloadedStepTurnsKey = useMemo(
    () => [...timelineTurnsWithUnloadedSteps(resolvedItems)].join("\n"),
    [resolvedItems],
  );
  const unloadedStepTurns = useMemo(
    () => new Set(unloadedStepTurnsKey ? unloadedStepTurnsKey.split("\n") : []),
    [unloadedStepTurnsKey],
  );

  const applyCanSkipTipCatchup = useCallback(
    (value: boolean) => {
      if (canSkipTipCatchupRef.current !== value) {
        canSkipTipCatchupRef.current = value;
        setCanSkipTipCatchup(value);
      }
    },
    [canSkipTipCatchupRef, setCanSkipTipCatchup],
  );

  return {
    reportLiveFold,
    userMessageDisclosureMemoryRef,
    seenActivityIdsRef,
    firstItemGroupKeyRef,
    firstItemGroupOffsetTopRef,
    firstItemContentTopRef,
    firstItemId,
    underfillRetryReady,
    bulkRender,
    groups,
    liveNoteFolds,
    turnsWithOutput,
    skillTitles,
    unloadedStepTurns,
    applyCanSkipTipCatchup,
  };
}

export type LiveFolds = ReturnType<typeof useLiveFolds>;

/**
 * True once THIS component instance has seen its group transition from
 * unfolded to folded — i.e. the reader watched the rows live and the fold is
 * new information worth choreographing. Latched: TurnSummary captures the flag
 * at its own mount (the flip render), so later prop churn is inert. History
 * that mounts already folded initializes folded and never latches.
 */
export function useLiveSettleFold(folded: boolean): boolean {
  const previousFoldedRef = useRef(folded);
  const latchedRef = useRef(false);
  if (!previousFoldedRef.current && folded) {
    latchedRef.current = true;
  }
  useLayoutEffect(() => {
    previousFoldedRef.current = folded;
  });
  return latchedRef.current;
}
