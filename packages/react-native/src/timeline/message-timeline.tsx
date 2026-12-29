import { latestReplyId } from "@opengeni/react/app/lib/latest-reply";
import { useShowPurchasePrompts } from "@opengeni/react/app/lib/purchase-presentation";
import { useOpenGeniText } from "@opengeni/react/messages";
import {
  automationRunOutcomesOnly,
  buildTimeline,
  groupTimeline,
  useTimelinePauses,
} from "@opengeni/react/session";
import { resolveAgentSignals } from "@opengeni/react/session-agents-model";
import {
  QUESTION_NAV_MARGIN_PX,
  knownSkillTitles,
  questionNavTarget,
  timelineGroupIndexAtSequence,
  timelineTurnsWithOutput,
  timelineTurnsWithUnloadedSteps,
} from "@opengeni/react/timeline-model";
import type { TimelineAnnotationSource } from "@opengeni/sdk";
import { type ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Keyboard,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  ScrollView,
  View,
} from "react-native";
import { type NativeActivityOptions, NativeActivityOptionsProvider } from "./activity";
import {
  type AnnotationFlash,
  type AnnotationReveal,
  type AnnotationSourceNode,
  AnnotationSourcesContext,
  draftMarkersBySource,
} from "./annotations";
import { timelineArrivalKey } from "./arrivals";
import { useDragScroll } from "./drag-scroll";
import {
  type InlineInputFocus,
  InlineInputFocusContext,
  type InlineInputNode,
} from "./inline-input-focus";
import { useKeyboardLifted } from "./keyboard-frame";
import { collectLiveNotes, foldedLiveNotes, liveFoldShift } from "./live-notes";
import {
  type GroupContext,
  STATUS_ONLY_FACETS,
  TimelineGroupView,
  groupKey,
} from "./message-timeline/groups";
import { NavButton } from "./message-timeline/nav-button";
import { OlderHistoryRow } from "./message-timeline/notices";
import { useScreenReaderEnabled } from "./message-timeline/pressing";
import {
  FLOATING_LANE_PX,
  INLINE_INPUT_CONTEXT_PX,
  INLINE_KEYBOARD_SETTLE_MS,
  LANE_LIFT_PX,
  NAV_BUTTON_PX,
  NAV_EDGE_PX,
  NAV_STACK_GAP_PX,
  type NativeMessageTimelineProps,
  OLDER_HISTORY_PREFETCH_PX,
  ROW_GAP_PX,
  annotationSources,
} from "./message-timeline/types";
import { useNativeTimelineMessages } from "./messages";
import { ReleaseFollowProvider } from "./primitives";
import { OutputCopyProvider } from "./output-text";
import { answerReadingOffset } from "./reading-position";
import { ScrollEdgeBand } from "./scroll-edge";
import { SIGNAL_SHADOW_ROOM_PX } from "./session-signals";
import { measureQuoteAnchors, useNativeTextAnnotation } from "./text-selection";
import { useNativeTimelineTheme } from "./theme";
import { FoldMemoryProvider, type StickyWorkHeader, StickyWorkHeaderProvider } from "./turn";

export {
  type NativeMarkdownRenderer,
  FLOATING_LANE_PX,
  FLOATING_CHIPS_GAP_PX,
  type NativeMessageTimelineProps,
} from "./message-timeline/types";

export function MessageTimeline(props: NativeMessageTimelineProps) {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const t = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts();
  const turnDetail = resolveAgentSignals(props.agentSignals).turnDetail;
  const items = useMemo(() => {
    const built = props.items ?? buildTimeline(t, props.events ?? [], { showPurchasePrompts });
    // A person who never sees the agent's work reads an automation run as
    // its line and its answer only.
    return turnDetail ? built : automationRunOutcomesOnly(built);
  }, [t, props.items, props.events, turnDetail, showPurchasePrompts]);
  const pauses = useTimelinePauses(props.events, props.pause);
  const groups = useMemo(
    () => groupTimeline(t, items, { readableTurns: true, pauses }),
    [t, items, pauses],
  );
  const turnsWithOutput = useMemo(() => timelineTurnsWithOutput(items), [items]);
  const skillTitles = useMemo(() => knownSkillTitles(items), [items]);
  const screenReader = useScreenReaderEnabled();
  // The latest reply keeps its actions row (copy, feedback, time) once it has
  // finished; every other message shows it when tapped, so the reading column
  // stays quiet. The web timeline does the same on touch screens.
  // A reply still streaming draws no row yet, so the last finished one keeps it.
  const latestReply = useMemo(
    () =>
      latestReplyId(items.filter((item) => item.kind !== "agent-message" || !item.streaming)) ??
      undefined,
    [items],
  );
  const unloadedStepTurns = useMemo(() => timelineTurnsWithUnloadedSteps(items), [items]);
  const sources = useMemo(() => annotationSources(items), [items]);
  useNativeTextAnnotation(sources, props.onAnnotate);
  const foldMemory = useRef(new Map<string, "open" | "closed">()).current;
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  // Opening on a moment starts away from the tip; the landing decides where.
  const following = useRef(!props.focusSequence);
  const followTail = useRef(false);
  const latestPrompt = useRef<string | null>(null);
  const latestPromptGroup = groups.findLast(
    (group) => group.kind === "item" && group.item.kind === "user-message",
  );
  latestPrompt.current = latestPromptGroup ? groupKey(latestPromptGroup) : null;
  // An empty timeline (its empty state, if any) reads from its top: there is
  // nothing to follow, and nothing newer to jump to.
  const empty = useRef(true);
  empty.current = groups.length === 0;
  // Following is for content that arrives. A row the person touched may then
  // change its own height (a host card loading the rows they picked, a field
  // growing): that keeps the reader where they are, so the row stays under
  // their finger, until something new arrives or they follow again. Events
  // that show nothing new (status telemetry) don't count as arriving.
  const touchedInPlace = useRef(false);
  const arrival = useMemo(() => timelineArrivalKey(items, groups.length), [items, groups.length]);
  const arrived = useRef(arrival);
  if (arrived.current !== arrival) {
    arrived.current = arrival;
    touchedInPlace.current = false;
  }
  // Only reader gestures change follow intent; layout-driven scroll events
  // (content growing before the first scroll-to-end) must not unstick it.
  const readerScrolling = useRef(false);
  const [showJump, setShowJump] = useState(false);
  const newestInView = useRef<boolean | null>(null);
  const onNewestInView = props.onNewestInView;
  // The newest row, and the landing on it (its key and scroll offset), if
  // the timeline opened there: that row is on screen though its end is not.
  const newestGroupKey = useRef<string | null>(null);
  newestGroupKey.current = groups.length > 0 ? groupKey(groups[groups.length - 1]!) : null;
  const landedOnNewest = useRef<{ key: string; y: number } | null>(null);
  // Where the newest row ends, from a marker laid out after it, and the
  // sequence the laid-out rows were rendered with.
  const newestEnd = useRef<{ y: number; through: number | null } | null>(null);
  const throughStamp = props.throughSequence ?? null;
  // "Back to your message": prompt rows' content offsets, read on scroll.
  const promptFrames = useRef(new Map<string, { top: number; bottom: number }>()).current;
  const [questionNav, setQuestionNav] = useState<string | null>(null);
  // The floating lane's height: 44pt, or more when its chips grow (larger
  // text, a host's taller controls). The content's end and a focused card
  // field both clear it. It only grows: chips leaving or rendering nothing
  // keep the room, so they never move the conversation.
  const [laneHeight, setLaneHeight] = useState(FLOATING_LANE_PX);
  // The lane sits just above the composer; the room it takes above it.
  const laneBottom = (props.overlayInsetBottom ?? 0) + LANE_LIFT_PX;
  const laneRoom = laneHeight + LANE_LIFT_PX;
  const laneRoomRef = useRef(laneRoom);
  laneRoomRef.current = laneRoom;
  // A field in a card is being filled in: room for the keyboard below the
  // content (the composer floats over the timeline, so it does not shrink),
  // and no floating buttons over the card.
  const [inlineInput, setInlineInput] = useState<{ keyboard: number } | null>(null);
  // Inside a column that already rises with the keyboard, that room is there.
  const keyboardLifted = useKeyboardLifted();
  const inlineNode = useRef<InlineInputNode | null>(null);
  // Expanded outer turn headers, for the pinned copy (web: sticky in its section).
  const stickyHeaders = useRef(new Map<string, StickyWorkHeader>()).current;
  const scrollY = useRef(0);
  const sourceNodes = useRef(new Map<string, AnnotationSourceNode>()).current;
  const [flash, setFlash] = useState<AnnotationFlash | null>(null);
  const registerSource = useCallback(
    (sourceKey: string, node: AnnotationSourceNode | null) => {
      if (node) sourceNodes.set(sourceKey, node);
      else sourceNodes.delete(sourceKey);
    },
    [sourceNodes],
  );
  const revealSource = useCallback<AnnotationReveal>(
    (source: TimelineAnnotationSource, quote) => {
      const node = sourceNodes.get(source.eventId);
      const scroller = scrollRef.current?.getNativeScrollRef?.();
      if (!node || !scroller) return false;
      following.current = false;
      // Reading the source, not writing: the keyboard would hide it.
      const keyboardGone = Keyboard.isVisible()
        ? new Promise<void>((resolve) => {
            const done = () => {
              subscription.remove();
              clearTimeout(timer);
              // The composer re-measures as it drops back down.
              setTimeout(resolve, 60);
            };
            const subscription = Keyboard.addListener("keyboardDidHide", done);
            const timer = setTimeout(done, 600);
            Keyboard.dismiss();
          })
        : Promise.resolve();
      const located = quote
        ? measureQuoteAnchors(source.eventId, [quote]).then(([anchor]) => anchor ?? null)
        : Promise.resolve(null);
      void Promise.all([located, keyboardGone]).then(([anchor]) => {
        scroller.measureInWindow((_scrollX, scrollTop) => {
          node.measureInWindow((_x, top, _width, height) => {
            // Center the message in the space the composer leaves; a message
            // taller than that centers the quote instead, or shows its top.
            const y = scrollY.current + top - scrollTop;
            const visible = viewportHeight.current || 600;
            const first = anchor?.boxes[0];
            const last = anchor?.boxes[anchor.boxes.length - 1];
            const span =
              height < visible - 32 || !first || !last
                ? { top: y, height }
                : { top: y + first.y, height: last.y + last.height - first.y };
            const target =
              span.height < visible - 32 ? span.top - (visible - span.height) / 2 : span.top - 16;
            const end = Math.max(0, contentHeight.current - (viewportHeight.current || 0));
            scrollY.current = Math.min(Math.max(0, target), end || Number.POSITIVE_INFINITY);
            scrollRef.current?.scrollTo({ y: scrollY.current, animated: true });
            // Flash once the scroll is under way, so the reader sees it land.
            setFlash((current) => ({
              sourceKey: source.eventId,
              token: (current?.token ?? 0) + 1,
              ...(quote ? { quote } : {}),
            }));
          });
        });
      });
      return true;
    },
    [sourceNodes],
  );
  if (props.annotationRevealRef) props.annotationRevealRef.current = revealSource;
  // The keyboard frame the focused card field is revealed above (none while
  // the keyboard is down or hardware: then only the lane bounds it).
  const inlineKeyboard = useRef<{ screenY: number; height: number } | null>(null);
  // One pending reveal: focus, the keyboard and the lane growing can all ask
  // at once, and the field is measured once, against the latest of them.
  const inlineRevealTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // When the pending reveal runs, so lane growth never cuts short the wait
  // for a software keyboard (the reveal reads the latest lane height anyway).
  const inlineRevealAt = useRef(0);
  const scheduleInlineReveal = useCallback((delay: number = 80, keepLater = false) => {
    if (inlineRevealTimer.current) {
      if (keepLater && inlineRevealAt.current >= Date.now() + delay) return;
      clearTimeout(inlineRevealTimer.current);
    }
    inlineRevealAt.current = Date.now() + delay;
    // Once the room for the keyboard is laid out, scroll just enough to show
    // the field above the keyboard and the composer, its label and card above it.
    inlineRevealTimer.current = setTimeout(() => {
      inlineRevealTimer.current = null;
      const node = inlineNode.current;
      const scroller = scrollRef.current?.getNativeScrollRef?.();
      if (!node || !scroller) return;
      const keyboardTop = inlineKeyboard.current?.screenY ?? Number.POSITIVE_INFINITY;
      scroller.measureInWindow((_scrollX, scrollTop, _scrollWidth, scrollHeight) => {
        node.measureInWindow((_x, top, _width, height) => {
          // Above the floating lane too: its chips stay up while a card is filled in.
          const bottom = Math.min(scrollTop + scrollHeight - laneRoomRef.current, keyboardTop) - 12;
          const above = scrollTop + INLINE_INPUT_CONTEXT_PX;
          let delta = 0;
          if (top + height > bottom) delta = Math.min(top + height - bottom, top - scrollTop - 8);
          else if (top < above) delta = top - above;
          if (Math.abs(delta) < 1) return;
          scrollY.current = Math.max(0, scrollY.current + delta);
          scrollRef.current?.scrollTo({ y: scrollY.current, animated: true });
        });
      });
    }, delay);
  }, []);
  useEffect(
    () => () => {
      if (inlineRevealTimer.current) clearTimeout(inlineRevealTimer.current);
    },
    [],
  );
  const revealInlineInput = useCallback(
    (keyboard: { screenY: number; height: number }) => {
      inlineKeyboard.current = keyboard;
      setInlineInput({ keyboard: keyboard.height });
      scheduleInlineReveal();
    },
    [scheduleInlineReveal],
  );
  const inlineInputFocus = useMemo<InlineInputFocus>(
    () => ({
      focused(node) {
        inlineNode.current = node;
        // The reader is filling in a card; new content must not scroll it away.
        following.current = false;
        setInlineInput((current) => current ?? { keyboard: 0 });
        const metrics = Keyboard.isVisible() ? Keyboard.metrics() : undefined;
        if (metrics) revealInlineInput(metrics);
        // No software keyboard yet: clear the lane once it would have shown,
        // so a hardware keyboard's field isn't left under the chips. A
        // software keyboard showing first takes over this pending reveal.
        else scheduleInlineReveal(INLINE_KEYBOARD_SETTLE_MS);
      },
      blurred(node) {
        if (inlineNode.current !== node) return;
        inlineNode.current = null;
        inlineKeyboard.current = null;
        setInlineInput(null);
      },
    }),
    [revealInlineInput, scheduleInlineReveal],
  );
  const editingInline = inlineInput !== null;
  // The lane grew (larger chips) while a card field is up: reveal it again,
  // so the taller chips never cover it.
  const revealedLane = useRef(laneHeight);
  useEffect(() => {
    const grew = laneHeight > revealedLane.current;
    revealedLane.current = laneHeight;
    if (grew && inlineNode.current) scheduleInlineReveal(80, true);
  }, [laneHeight, scheduleInlineReveal]);
  useEffect(() => {
    if (!editingInline) return;
    const shown = Keyboard.addListener("keyboardDidShow", (event) =>
      revealInlineInput(event.endCoordinates),
    );
    const hidden = Keyboard.addListener("keyboardDidHide", () => {
      inlineKeyboard.current = null;
      setInlineInput((current) => (current ? { keyboard: 0 } : current));
    });
    return () => {
      shown.remove();
      hidden.remove();
    };
  }, [editingInline, revealInlineInput]);
  const draftMarkers = useMemo(
    () => draftMarkersBySource(props.draftAnnotations),
    [props.draftAnnotations],
  );
  const annotationSourcesValue = useMemo(
    () => ({
      register: registerSource,
      flash,
      drafts: draftMarkers,
      onSelectDraft: props.onDraftAnnotationSelect,
    }),
    [draftMarkers, flash, props.onDraftAnnotationSelect, registerSource],
  );
  const [pinned, setPinned] = useState<{ key: string; offset: number; height: number } | null>(
    null,
  );
  const updatePinned = useCallback(() => {
    const y = scrollY.current;
    let next: { key: string; offset: number; height: number } | null = null;
    for (const [key, entry] of stickyHeaders) {
      const end = entry.top + entry.height - entry.headerHeight;
      if (entry.headerHeight > 0 && entry.top < y && y < end) {
        next = { key, offset: Math.min(0, end - y), height: entry.headerHeight };
      }
    }
    setPinned((current) =>
      current?.key === next?.key &&
      current?.offset === next?.offset &&
      current?.height === next?.height
        ? current
        : next,
    );
  }, [stickyHeaders]);
  const releaseFollow = useCallback(() => {
    following.current = false;
  }, []);
  // Live progress notes fold away above an open work row (see live-notes.ts).
  const liveNotes = useMemo(() => collectLiveNotes(groups), [groups]);
  const liveNotesRef = useRef(liveNotes);
  liveNotesRef.current = liveNotes;
  const [openLiveWork, setOpenLiveWork] = useState<ReadonlySet<string>>(() => new Set());
  const openLiveWorkRef = useRef(openLiveWork);
  // Last laid-out height of each live note row, and the scroll correction owed
  // once folding or restoring them changes the content above the work row.
  const liveNoteHeights = useRef(new Map<string, number>()).current;
  const liveFoldOffset = useRef(0);
  const reportLiveFold = useCallback(
    (workId: string, open: boolean) => {
      const current = openLiveWorkRef.current;
      if (current.has(workId) === open) return;
      const next = new Set(current);
      if (open) next.add(workId);
      else next.delete(workId);
      openLiveWorkRef.current = next;
      // The notes sit above the row the reader just toggled: keep that row
      // where it is by moving the offset with the folded height.
      liveFoldOffset.current += liveFoldShift(
        liveNotesRef.current,
        workId,
        open,
        liveNoteHeights,
        ROW_GAP_PX,
      );
      setOpenLiveWork(next);
    },
    [liveNoteHeights],
  );
  const foldedNotes = useMemo(
    () => foldedLiveNotes(liveNotes, openLiveWork),
    [liveNotes, openLiveWork],
  );
  // Older history: latest values for scroll callbacks without re-binding them.
  const history = useRef({
    hasOlder: false,
    loading: false,
    load: undefined as (() => unknown) | undefined,
  });
  history.current = {
    hasOlder: props.hasOlder === true,
    loading: props.loadingOlder === true,
    load: props.onLoadOlder,
  };
  const viewportHeight = useRef(0);
  // Older rows arrive above the reader. Keep the reader's place by moving the
  // offset by the added height (UIKit's maintainVisibleContentPosition fights
  // the reader's drag while live rows re-lay out, so it isn't used).
  const contentHeight = useRef(0);
  const followAnswer = useCallback(
    (animated = false) => {
      if (!following.current) return;
      if (empty.current) {
        scrollY.current = 0;
        readerScrolling.current = false;
        scrollRef.current?.scrollTo({ y: 0, animated: false });
        setShowJump(false);
        return;
      }
      const prompt = latestPrompt.current ? promptFrames.get(latestPrompt.current) : undefined;
      // A durable prompt replacing its pending row lays out just after content
      // size changes. Keep the current position until its frame is known.
      if (!followTail.current && latestPrompt.current && !prompt) return;
      const y = answerReadingOffset({
        contentHeight: contentHeight.current,
        viewportHeight: viewportHeight.current,
        prompt,
        followTail: followTail.current,
      });
      scrollY.current = y;
      readerScrolling.current = false;
      scrollRef.current?.scrollTo({ y, animated });
      setShowJump(contentHeight.current - viewportHeight.current - y > 240);
    },
    [promptFrames],
  );
  // Landing on a moment: each group's offset, read as it lays out.
  const groupTops = useRef(new Map<string, number>()).current;
  const landed = useRef<number | null>(null);
  const focusSequence = props.focusSequence ?? null;
  const firstGroupKey = useRef<string | null>(null);
  const shownKeys = useRef<ReadonlySet<string>>(new Set());
  const prepended = useRef(false);
  const nextFirstKey = groups[0] ? groupKey(groups[0]) : null;
  if (nextFirstKey !== firstGroupKey.current) {
    const previous = firstGroupKey.current;
    if (previous !== null && groups.some((group) => groupKey(group) === previous)) {
      prepended.current = true;
    } else if (
      previous !== null &&
      groups.length > 0 &&
      (!focusSequence || landed.current === focusSequence) &&
      !groups.some((group) => shownKeys.current.has(groupKey(group)))
    ) {
      // A long absence reloaded the newest window: nothing the reader was at
      // is left, so the old offset means nothing. Show the latest.
      following.current = true;
      followTail.current = false;
      touchedInPlace.current = false;
    }
    firstGroupKey.current = nextFirstKey;
  }
  shownKeys.current = new Set(groups.map(groupKey));
  const requestOlder = useCallback(() => {
    const { hasOlder, loading, load } = history.current;
    if (!hasOlder || loading || !load) return;
    history.current = { ...history.current, loading: true };
    void Promise.resolve(load()).catch(() => undefined);
  }, []);
  const registerSticky = useMemo(
    () => ({
      register: (key: string, entry: StickyWorkHeader | null) => {
        if (entry) stickyHeaders.set(key, entry);
        else stickyHeaders.delete(key);
      },
      reveal: (top: number) => {
        // Collapsing from the pinned copy leaves the reader on that turn's row.
        following.current = false;
        setPinned(null);
        scrollY.current = Math.max(0, top - 8);
        scrollRef.current?.scrollTo({ y: scrollY.current, animated: false });
      },
    }),
    [stickyHeaders],
  );
  const measure = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    return contentSize.height - layoutMeasurement.height - contentOffset.y;
  }, []);
  const reportNewestInView = useCallback(
    (inView: boolean) => {
      if (!inView && newestInView.current === false) return;
      newestInView.current = inView;
      onNewestInView?.(inView, newestEnd.current?.through ?? null);
    },
    [onNewestInView],
  );
  // The newest is seen at the end of the content, and wherever the timeline
  // itself keeps it (following the latest prompt and its answer, which may
  // be taller than the screen).
  const newestSeen = useCallback((distance: number) => {
    if (following.current || distance < 48) return true;
    const landing = landedOnNewest.current;
    // Still on the newest row it landed on (reading down it keeps it in view).
    return (
      landing !== null &&
      landing.key === newestGroupKey.current &&
      scrollY.current >= landing.y - 48
    );
  }, []);
  // Content that fits the screen, or a landing that leaves the offset where
  // it was, fires no scroll: the layout itself says whether the newest is
  // seen, once both the viewport and the newest row's end are measured.
  const layoutNewestInView = useCallback(() => {
    const end = newestEnd.current;
    if (viewportHeight.current <= 0 || end === null) return;
    reportNewestInView(newestSeen(end.y - viewportHeight.current - scrollY.current));
  }, [newestSeen, reportNewestInView]);
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const distance = measure(event);
      // Mid-drag only releases follow; the drag's end decides whether to resume it.
      if (readerScrolling.current && distance >= 48) following.current = false;
      setShowJump(!empty.current && distance > 240 && (!following.current || !followTail.current));
      const { contentOffset, layoutMeasurement } = event.nativeEvent;
      scrollY.current = contentOffset.y;
      // Measured against the newest row's last layout, not this sample's
      // content size: rows rendered since then are not in view yet.
      const end = newestEnd.current;
      if (end !== null) {
        reportNewestInView(newestSeen(end.y - layoutMeasurement.height - contentOffset.y));
      }
      // The reader is approaching the oldest loaded row: fetch the window before it.
      // Momentum after a fling counts too, so this keys on follow, not the drag.
      if (!following.current && contentOffset.y < OLDER_HISTORY_PREFETCH_PX) requestOlder();
      updatePinned();
      const prompts = [...promptFrames.entries()]
        .map(([key, frame]) => ({ key, ...frame }))
        .sort((a, b) => a.top - b.top);
      const next = questionNavTarget(prompts, {
        top: contentOffset.y,
        height: layoutMeasurement.height,
      });
      setQuestionNav((current) => (current === next ? current : next));
    },
    [measure, newestSeen, promptFrames, reportNewestInView, requestOlder, updatePinned],
  );
  const onScrollEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      // UIKit also reports momentum completion for our animated scrolls. Only
      // a person's gesture can switch from reading the answer to following its tail.
      if (!readerScrolling.current) return;
      following.current = measure(event) < 48;
      followTail.current = following.current;
      touchedInPlace.current = false;
    },
    [measure],
  );
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      const added = height - contentHeight.current;
      contentHeight.current = height;
      if (prepended.current) {
        prepended.current = false;
        if (!following.current && added > 0) {
          scrollY.current += added;
          scrollRef.current?.scrollTo({ y: scrollY.current, animated: false });
          return;
        }
      }
      if (liveFoldOffset.current !== 0) {
        const shift = liveFoldOffset.current;
        liveFoldOffset.current = 0;
        if (!following.current) {
          scrollY.current = Math.max(0, scrollY.current + shift);
          scrollRef.current?.scrollTo({ y: scrollY.current, animated: false });
        }
      }
      if (touchedInPlace.current && following.current) {
        // Content grew or shrank in place under the reader: keep the offset.
        setShowJump(contentHeight.current - viewportHeight.current - scrollY.current > 240);
      } else {
        followAnswer();
      }
      layoutNewestInView();
      // A short window can't be scrolled, so it could never reach the top: keep loading.
      if (viewportHeight.current > 0 && height < viewportHeight.current + OLDER_HISTORY_PREFETCH_PX)
        requestOlder();
    },
    [requestOlder, followAnswer, layoutNewestInView],
  );
  const followLatestSignal = props.followLatestSignal ?? 0;
  const lastFollowLatestSignal = useRef(0);
  useEffect(() => {
    const changed = lastFollowLatestSignal.current !== followLatestSignal;
    lastFollowLatestSignal.current = followLatestSignal;
    if (!changed || !followLatestSignal || props.followOwnSend === false) return;
    following.current = true;
    followTail.current = false;
    touchedInPlace.current = false;
    setShowJump(false);
    followAnswer(true);
  }, [followLatestSignal, followAnswer, props.followOwnSend]);
  // The pinned header copy and the navigation lane sit outside the scroll
  // view's touch area. Dragging on them scrolls the transcript, as it would on
  // the content beneath, instead of being taken as a tap on the header.
  const dragScroll = useDragScroll({
    offset: () => scrollY.current,
    contentHeight: () => contentHeight.current,
    viewportHeight: () => viewportHeight.current,
    scrollTo: (y, animated) => {
      scrollY.current = y;
      scrollRef.current?.scrollTo({ y, animated });
    },
    onStart: () => {
      following.current = false;
    },
    onEnd: (y) => {
      following.current = contentHeight.current - viewportHeight.current - y < 48;
      followTail.current = following.current;
      touchedInPlace.current = false;
    },
  });
  const [layoutPass, setLayoutPass] = useState(0);
  const focusIndex = useMemo(
    () => (focusSequence ? timelineGroupIndexAtSequence(groups, focusSequence) : -1),
    [focusSequence, groups],
  );
  useEffect(() => {
    if (!focusSequence || landed.current === focusSequence) return;
    following.current = false;
    if (focusIndex < 0) {
      // Older than the loaded window: fetch the window before it, else give up
      // and show the latest.
      if (history.current.hasOlder) requestOlder();
      else if (!history.current.loading && groups.length > 0) {
        landed.current = focusSequence;
        following.current = true;
        scrollRef.current?.scrollToEnd({ animated: false });
      }
      return;
    }
    const top = groupTops.get(groupKey(groups[focusIndex]!));
    if (top === undefined) return;
    landed.current = focusSequence;
    scrollY.current = Math.max(0, top - 12);
    scrollRef.current?.scrollTo({ y: scrollY.current, animated: false });
    // Landing on the newest row shows it, even when it is taller than the screen.
    if (focusIndex === groups.length - 1) {
      landedOnNewest.current = { key: groupKey(groups[focusIndex]!), y: scrollY.current };
      layoutNewestInView();
    }
  }, [focusSequence, focusIndex, groups, groupTops, layoutNewestInView, layoutPass, requestOlder]);
  const activityOptions = useMemo<NativeActivityOptions>(
    () => ({
      toolRenderers: props.toolRenderers,
      renderTool: props.renderTool,
      computeLabel: props.computeLabel,
      toolDetails: props.toolDetails,
      renderMarkdown: props.renderMarkdown,
      onOpenSession: props.onOpenSession,
      renderToolPictures: props.renderToolPictures,
      skillTitles,
    }),
    [
      props.toolRenderers,
      props.renderTool,
      props.computeLabel,
      props.toolDetails,
      props.renderMarkdown,
      props.onOpenSession,
      props.renderToolPictures,
      skillTitles,
    ],
  );
  const context: GroupContext = {
    turnsWithOutput,
    unloadedStepTurns,
    // Without turn detail a turn row is only its status ("Working · 8s").
    facets: turnDetail ? props.facets : STATUS_ONLY_FACETS,
    agentSignals: turnDetail,
    renderLiveMark: props.renderLiveMark,
    renderMarkdown: props.renderMarkdown,
    renderPreparing: props.renderPreparing,
    renderMessageActions: props.renderMessageActions,
    renderUserAttachments: props.renderUserAttachments,
    renderAuthNeeded: props.renderAuthNeeded,
    onCopy: props.onCopy,
    reportLiveFold,
    onRevealAnnotation: revealSource,
    latestReplyId: latestReply,
    screenReader,
  };
  return (
    <AnnotationSourcesContext.Provider value={annotationSourcesValue}>
      <InlineInputFocusContext.Provider value={inlineInputFocus}>
        <NativeActivityOptionsProvider value={activityOptions}>
          <OutputCopyProvider value={props.onCopy}>
            <FoldMemoryProvider value={foldMemory}>
              <StickyWorkHeaderProvider value={registerSticky}>
                <ReleaseFollowProvider value={releaseFollow}>
                  <View
                    style={[
                      {
                        flex: 1,
                        backgroundColor: theme.colors.bg,
                        paddingBottom: props.overlayInsetBottom ?? 0,
                      },
                      props.style,
                    ]}
                  >
                    <ScrollView
                      ref={scrollRef}
                      style={{ flex: 1 }}
                      onScroll={onScroll}
                      onTouchStart={() => {
                        touchedInPlace.current = true;
                      }}
                      onScrollBeginDrag={() => {
                        readerScrolling.current = true;
                        // The reader takes over: a live turn re-lays out the content many
                        // times a second, and snapping to the end on each pass would undo
                        // the drag before it got far. Follow is re-decided when it ends.
                        following.current = false;
                        landedOnNewest.current = null;
                        props.onReaderScrollStart?.();
                      }}
                      onScrollEndDrag={onScrollEnd}
                      onMomentumScrollEnd={(event) => {
                        onScrollEnd(event);
                        readerScrolling.current = false;
                      }}
                      onLayout={(event: LayoutChangeEvent) => {
                        viewportHeight.current = event.nativeEvent.layout.height;
                        followAnswer();
                        layoutNewestInView();
                      }}
                      scrollEventThrottle={32}
                      onContentSizeChange={onContentSizeChange}
                      keyboardDismissMode="interactive"
                      keyboardShouldPersistTaps="handled"
                      contentContainerStyle={{
                        paddingTop: props.contentInsetTop ?? 16,
                        paddingHorizontal: 16,
                        paddingBottom:
                          Math.max(
                            0,
                            (props.contentInsetBottom ?? 24) - (props.overlayInsetBottom ?? 0),
                          ) +
                          laneRoom +
                          (keyboardLifted ? 0 : (inlineInput?.keyboard ?? 0)),
                        gap: ROW_GAP_PX,
                        flexGrow: 1,
                      }}
                    >
                      <View>
                        {props.hasOlder ? (
                          <OlderHistoryRow
                            loading={props.loadingOlder === true}
                            onPress={requestOlder}
                          />
                        ) : null}
                        {props.header}
                      </View>
                      {groups.length === 0 && props.emptyState ? props.emptyState : null}
                      {groups.map((group, index) => {
                        const key = groupKey(group);
                        const prompt = group.kind === "item" && group.item.kind === "user-message";
                        // Agent messages keep one wrapper so a progress note can fold
                        // (stay mounted, out of layout) without remounting.
                        const noteId =
                          group.kind === "item" && group.item.kind === "agent-message"
                            ? group.item.id
                            : null;
                        const liveNote = noteId !== null && liveNotes.notes.has(noteId);
                        const folded = noteId !== null && foldedNotes.has(noteId);
                        // The landing row keeps one wrapper for its life, so landing never remounts it.
                        const landing = focusSequence !== null && index === focusIndex;
                        return prompt || landing || noteId !== null ? (
                          <View
                            key={key}
                            testID={landing ? "timeline-landing-row" : undefined}
                            style={folded ? { display: "none" } : undefined}
                            onLayout={(event) => {
                              const { y, height } = event.nativeEvent.layout;
                              if (prompt) {
                                promptFrames.set(key, { top: y, bottom: y + height });
                                followAnswer();
                              }
                              if (liveNote && !folded && height > 0) {
                                liveNoteHeights.set(noteId, height);
                              }
                              if (landing && landed.current !== focusSequence) {
                                groupTops.set(key, y);
                                setLayoutPass((pass) => pass + 1);
                              }
                            }}
                          >
                            <TimelineGroupView group={group} context={context} />
                          </View>
                        ) : (
                          <TimelineGroupView key={key} group={group} context={context} />
                        );
                      })}
                      {/* Ends where the newest row does (its negative margin
                        cancels the row gap). Remounted for each newest row or
                        sequence, so its layout stamps exactly what it measured. */}
                      <View
                        key={`newest-end:${throughStamp ?? ""}:${newestGroupKey.current ?? ""}`}
                        testID="timeline-newest-end"
                        pointerEvents="none"
                        style={{ height: 0, marginTop: -ROW_GAP_PX }}
                        onLayout={(event: LayoutChangeEvent) => {
                          newestEnd.current = {
                            y: event.nativeEvent.layout.y,
                            through: throughStamp,
                          };
                          layoutNewestInView();
                        }}
                      />
                      {props.trailing}
                    </ScrollView>
                    {pinned && stickyHeaders.get(pinned.key) ? (
                      <View
                        testID="pinned-work-header"
                        {...dragScroll}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          right: 0,
                          paddingHorizontal: 16,
                          backgroundColor: theme.colors.bg,
                          transform: [{ translateY: pinned.offset }],
                        }}
                      >
                        {stickyHeaders.get(pinned.key)!.render()}
                      </View>
                    ) : null}
                    {/* Floating over the conversation's bottom edge, never a row of its
                      own: the host's chips at the left, the jump buttons stacked at
                      the right. The content's bottom inset clears them at the end. */}
                    {props.overlayScrollEdge ? (
                      <ScrollEdgeBand
                        color={theme.colors.bg}
                        style={{
                          position: "absolute",
                          left: 0,
                          right: 0,
                          bottom: props.overlayInsetBottom ?? 0,
                        }}
                      />
                    ) : null}
                    {props.floatingLeading ? (
                      <View
                        testID="timeline-floating-lane"
                        pointerEvents="box-none"
                        {...dragScroll}
                        onLayout={(event: LayoutChangeEvent) => {
                          const height = Math.max(
                            FLOATING_LANE_PX,
                            Math.ceil(event.nativeEvent.layout.height),
                          );
                          // Grow only: chips leaving (or rendering nothing) never
                          // shrinks the room, so the conversation never jumps.
                          setLaneHeight((current) => (height > current ? height : current));
                        }}
                        style={{
                          position: "absolute",
                          left: 0,
                          right: 0,
                          bottom: laneBottom,
                          // Grows upward at the largest text sizes, never into the composer.
                          minHeight: FLOATING_LANE_PX,
                          flexDirection: "row",
                          alignItems: "center",
                          // The chips' own row keeps room for their shadows, so
                          // they start at the composer's 12pt inset.
                          paddingLeft: NAV_EDGE_PX - SIGNAL_SHADOW_ROOM_PX,
                          // Never under the bottom jump button.
                          paddingRight: NAV_EDGE_PX + NAV_BUTTON_PX + NAV_STACK_GAP_PX,
                        }}
                      >
                        <View pointerEvents="box-none" style={{ flexShrink: 1, minWidth: 0 }}>
                          {props.floatingLeading}
                        </View>
                      </View>
                    ) : null}
                    <View
                      testID="timeline-nav"
                      pointerEvents="box-none"
                      {...dragScroll}
                      style={{
                        position: "absolute",
                        right: NAV_EDGE_PX,
                        // The bottom button centres on the lane, level with the chips.
                        bottom: laneBottom + (FLOATING_LANE_PX - NAV_BUTTON_PX) / 2,
                        // Always room for both, filled from the bottom: ↓ never moves
                        // when ↑ comes or goes, and either one slides within it.
                        height: 2 * NAV_BUTTON_PX + NAV_STACK_GAP_PX,
                        justifyContent: "flex-end",
                        alignItems: "center",
                        gap: NAV_STACK_GAP_PX,
                      }}
                    >
                      {questionNav && !editingInline ? (
                        <NavButton
                          icon="arrow-up"
                          label={m.backToYourMessage}
                          onPress={() => {
                            const frame = promptFrames.get(questionNav);
                            if (!frame) return;
                            following.current = false;
                            scrollRef.current?.scrollTo({
                              y: Math.max(0, frame.top - QUESTION_NAV_MARGIN_PX),
                              animated: true,
                            });
                          }}
                        />
                      ) : null}
                      {showJump && !editingInline ? (
                        <NavButton
                          icon="arrow-down"
                          label={m.jumpToLatest}
                          onPress={() => {
                            following.current = true;
                            followTail.current = true;
                            touchedInPlace.current = false;
                            followAnswer(true);
                          }}
                        />
                      ) : null}
                    </View>
                  </View>
                </ReleaseFollowProvider>
              </StickyWorkHeaderProvider>
            </FoldMemoryProvider>
          </OutputCopyProvider>
        </NativeActivityOptionsProvider>
      </InlineInputFocusContext.Provider>
    </AnnotationSourcesContext.Provider>
  );
}
