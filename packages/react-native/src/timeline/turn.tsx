import type { ActivityItem, TurnOutcome } from "@opengeni/react/session";
import {
  createTurnSummaryContext,
  formatElapsed,
  resolveTurnSummaryFacets,
  rollingActivityItem,
  selectTurnSummaryFacets,
  toolDisplayName,
  turnSummaryFallbackLabel,
  turnSummaryLiveMarkState,
  type TurnSummaryFacetConfiguration,
  type TurnSummaryLiveMarkState,
} from "@opengeni/react/timeline-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import { nativeLoadingPhrases } from "./composer-state";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Platform, Pressable, Text, View, type TextStyle } from "react-native";
import Animated, { FadeIn, FadeInDown, FadeOut, FadeOutUp } from "react-native-reanimated";
import { ActivityRow } from "./activity";
import { ThinkingOrb } from "./thinking-orb";
import { Icon, useTextScale } from "./icon";
import { PulseDot, ShimmerText, ROW_MIN_HEIGHT, useLiveNow, useReleaseFollow } from "./primitives";
import { fontStyle, useLabelLines, useNativeTimelineTheme, useTextLayoutKey } from "./theme";
import { useNativeTimelineMessages } from "./messages";
import {
  spokenLiveElapsed,
  turnHeaderAccessibilityLabel,
  untilNextSpokenElapsed,
} from "./turn-header-label";

/* ----------------------------------------------------------------------------
   Native TurnSummary / ActivityRail / RollingActivity — the web components of
   the same names (timeline/turn-summary.tsx, activity-rail.tsx,
   rolling-activity.tsx) in their rolling-turn configuration.
   -------------------------------------------------------------------------- */

/** Native counterpart of the web `TurnSummaryStatus` with a renderable preview. */
export type NativeTurnStatus =
  | { kind: "worked"; durationMs?: number | undefined; label?: string | undefined }
  | { kind: "paused"; durationMs?: number | undefined; label?: string | undefined }
  | {
      kind: "working" | "waiting";
      since?: string | undefined;
      label?: string | undefined;
      /** Who the wait is on: `you` when it needs the reader. */
      waitingOn?: "you" | undefined;
      preview?: ReactNode;
    };

type FoldMemory = Map<string, "open" | "closed">;
const FoldMemoryContext = createContext<FoldMemory | null>(null);

/**
 * A shrink-wrapped single-line summary. Android sizes it to the ellipsized line without
 * the "…" glyph's overhang, which then clips the last dot; a little trailing room keeps
 * the ellipsis whole.
 */
const TRUNCATED_TAIL: TextStyle =
  Platform.OS === "android" ? { flexShrink: 1, paddingRight: 2 } : { flexShrink: 1 };
/**
 * The most lines a failed turn's header wraps to at accessibility text sizes.
 * A long failure reason took about seven, more than a small phone's whole
 * conversation; opening the row shows all of it.
 */
const FAILED_HEADER_LINES = 3;
export const FoldMemoryProvider = FoldMemoryContext.Provider;

/**
 * An expanded outer turn header stays pinned to the top of the timeline while
 * its section scrolls (web: sticky inside the section). Each open section
 * reports its content-space frame and a renderer for the header row; the
 * timeline draws the pinned copy over the scroll view.
 * At accessibility text sizes the header can take several lines, so it scrolls
 * away with its section instead of covering the content below it.
 */
export type StickyWorkHeader = {
  top: number;
  height: number;
  headerHeight: number;
  render: () => ReactNode;
};
export type StickyWorkHeaderRegistry = {
  register: (key: string, entry: StickyWorkHeader | null) => void;
  /** Bring a section's top back into view (after collapsing from the pinned copy). */
  reveal: (top: number) => void;
};
const StickyWorkHeaderContext = createContext<StickyWorkHeaderRegistry | null>(null);
export const StickyWorkHeaderProvider = StickyWorkHeaderContext.Provider;

export { useLiveNow };

function LiveElapsed({ since, style }: { since: string; style: TextStyle }) {
  const t = useOpenGeniText();
  const startedAt = Date.parse(since);
  const now = useLiveNow(true);
  if (!Number.isFinite(startedAt)) return null;
  // The header's accessibility label says the elapsed time; this visual run,
  // with its leading separator, stays out of what a screen reader reads.
  return (
    <Text
      accessibilityElementsHidden
      importantForAccessibility="no"
      style={[style, { fontVariant: ["tabular-nums"] }]}
    >{` · ${formatElapsed(t, Math.max(0, now - startedAt))}`}</Text>
  );
}

/**
 * The live elapsed time for the header's accessibility label. It is read on
 * its own clock that moves once a minute, so the label changes at most once a
 * minute while the visible time ticks every second.
 */
function useSpokenLiveElapsed(since: string | undefined): string | null {
  const t = useOpenGeniText();
  const startedAt = since === undefined ? Number.NaN : Date.parse(since);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!Number.isFinite(startedAt)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      timer = setTimeout(tick, untilNextSpokenElapsed(current - startedAt));
    };
    tick();
    return () => clearTimeout(timer);
  }, [startedAt]);
  return Number.isFinite(startedAt) ? spokenLiveElapsed(t, now - startedAt) : null;
}

export interface TurnSummaryProps {
  items: ActivityItem[];
  outcome?: TurnOutcome | undefined;
  failureText?: string | undefined;
  durationMs?: number | undefined;
  defaultOpen?: boolean | undefined;
  liveHeader?: ReactNode;
  bare?: boolean | undefined;
  facets?: TurnSummaryFacetConfiguration | undefined;
  foldKey?: string | undefined;
  contextCompactionCount?: number | undefined;
  status?: NativeTurnStatus | undefined;
  /** The host's mark at the leading edge of a live status row (the timeline's `renderLiveMark`). */
  renderLiveMark?: ((state: TurnSummaryLiveMarkState) => ReactNode) | undefined;
  /** The turn has steps that are not loaded yet (opening the row reads them). */
  unloadedSteps?: boolean | undefined;
  /**
   * Reports the disclosure's open state: once on mount when it starts open,
   * then on every change, in the same update as the change itself.
   */
  onOpenStateChange?: ((open: boolean) => void) | undefined;
  children: ReactNode;
}

export function TurnSummary({
  items,
  outcome,
  failureText,
  durationMs,
  defaultOpen,
  liveHeader,
  bare,
  facets: facetConfiguration,
  foldKey,
  contextCompactionCount,
  status,
  renderLiveMark,
  unloadedSteps,
  onOpenStateChange,
  children,
}: TurnSummaryProps) {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const t = useOpenGeniText();
  const scaled = useTextScale();
  // At accessibility text sizes the header's words wrap instead of being cut off.
  const layoutKey = useTextLayoutKey();
  const accessibilityText = layoutKey === "accessibility";
  const tailLines = useLabelLines();
  const foldMemory = useContext(FoldMemoryContext);
  const registerSticky = useContext(StickyWorkHeaderContext);
  const releaseFollow = useReleaseFollow();
  const frame = useRef<{ top: number; height: number; headerHeight: number }>({
    top: 0,
    height: 0,
    headerHeight: 0,
  });
  const remembered = foldKey !== undefined ? foldMemory?.get(foldKey) : undefined;
  const [open, setOpen] = useState(
    remembered === "closed" ? false : remembered === "open" ? true : (defaultOpen ?? false),
  );
  const readerOwnsOpen = useRef(remembered !== undefined);
  const reportOpen = useRef(onOpenStateChange);
  reportOpen.current = onOpenStateChange;
  const openRef = useRef(open);
  const changeOpen = (next: boolean) => {
    if (openRef.current === next) return;
    openRef.current = next;
    setOpen(next);
    reportOpen.current?.(next);
  };
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- report the starting state once
  useEffect(() => {
    if (openRef.current) reportOpen.current?.(true);
  }, []);
  useEffect(() => {
    if (status && defaultOpen && remembered === undefined && !readerOwnsOpen.current)
      changeOpen(true);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- changeOpen only touches refs and state
  }, [status, defaultOpen, remembered]);
  const toggle = (next: boolean) => {
    releaseFollow();
    readerOwnsOpen.current = true;
    if (foldKey !== undefined) foldMemory?.set(foldKey, next ? "open" : "closed");
    changeOpen(next);
  };
  const context = useMemo(
    () =>
      createTurnSummaryContext(
        t,
        items,
        outcome,
        failureText,
        durationMs,
        contextCompactionCount ?? 0,
        unloadedSteps ?? false,
      ),
    [t, items, outcome, failureText, durationMs, contextCompactionCount, unloadedSteps],
  );
  const definitions = useMemo(
    () => resolveTurnSummaryFacets(facetConfiguration),
    [facetConfiguration],
  );
  const facets = useMemo(
    () => selectTurnSummaryFacets(definitions, context, status?.kind),
    [definitions, context, status?.kind],
  );
  const spokenElapsed = useSpokenLiveElapsed(
    status?.kind === "working" || status?.kind === "waiting" ? status.since : undefined,
  );
  const liveShell = outcome === undefined && open && !bare;
  // The failure reason the header shows, cut short; opening the row shows it whole.
  const failure = outcome === "failed" ? failureText?.trim() || null : null;
  const text: TextStyle = {
    ...fontStyle(theme),
    fontSize: bare ? theme.size.sm : theme.size.base,
    lineHeight: 20,
    color: liveShell && !status ? theme.colors["fg-subtle"] : theme.colors["fg-muted"],
  };
  const showMarker = !(
    status ||
    outcome === "complete" ||
    (!outcome && (liveHeader || context.settled))
  );
  const facetText = facets
    .map(({ result }) =>
      typeof result.content === "string" || typeof result.content === "number"
        ? String(result.content)
        : "",
    )
    .filter(Boolean);

  let statusNode: ReactNode = null;
  // The status as plain words (worked, paused), which can flow with the facets.
  let statusText: string | null = null;
  let hasStatusText = false;
  // The status and its time as the header's accessibility label says them.
  let spokenStatus: string | null = null;
  let spokenStatusElapsed: string | null = null;
  if (status?.kind === "worked") {
    if (
      status.durationMs !== undefined &&
      Number.isFinite(status.durationMs) &&
      status.durationMs >= 1000
    ) {
      hasStatusText = true;
      statusText = `${status.label ?? m.workedFor} ${formatElapsed(t, status.durationMs)}`;
      spokenStatus = statusText;
      statusNode = <Text style={text}>{statusText}</Text>;
    }
  } else if (status?.kind === "paused") {
    // A paused turn's clock stopped where the pause began.
    hasStatusText = true;
    const pausedFor =
      status.durationMs !== undefined &&
      Number.isFinite(status.durationMs) &&
      status.durationMs >= 1000
        ? formatElapsed(t, status.durationMs)
        : null;
    spokenStatus = status.label ?? m.paused;
    spokenStatusElapsed = pausedFor;
    statusText = pausedFor !== null ? `${spokenStatus} · ${pausedFor}` : spokenStatus;
    statusNode = <Text style={text}>{statusText}</Text>;
  } else if (status) {
    hasStatusText = true;
    const label = status.label ?? (status.kind === "working" ? m.working : m.waiting);
    spokenStatus = label;
    spokenStatusElapsed = spokenElapsed;
    statusNode = (
      <>
        <ShimmerText style={text} active={status.kind === "working"}>
          {label}
        </ShimmerText>
        {status.since ? <LiveElapsed since={status.since} style={text} /> : null}
      </>
    );
  }
  const showLive = Boolean(liveHeader) && !open && !status;
  const fallbackTail =
    !hasStatusText && facetText.length === 0 && outcome !== "failed" && outcome !== "cancelled";
  const liveMarkState = renderLiveMark
    ? turnSummaryLiveMarkState(
        status
          ? { kind: status.kind, waitingOn: "waitingOn" in status ? status.waitingOn : undefined }
          : undefined,
      )
    : null;
  const tail = showLive
    ? ""
    : fallbackTail
      ? // Steps are not counted; an otherwise empty row still names what
        // opening it reveals.
        turnSummaryFallbackLabel(t, items, unloadedSteps)
      : facetText
          .map((value, index) => (index > 0 || hasStatusText ? ` · ${value}` : value))
          .join("");
  const showCompactionMark =
    status !== undefined && status.kind !== "worked" && (contextCompactionCount ?? 0) > 0;
  // The row's words as a screen reader says them: the shown facets (by their
  // own accessible name when they have one), without the visual separators.
  // A host's live header is its own content, so that row keeps the
  // platform's reading.
  const facetSpeech = facets.flatMap(({ result }) =>
    (typeof result.content === "string" || typeof result.content === "number") &&
    String(result.content) !== ""
      ? [result.ariaLabel ?? String(result.content)]
      : [],
  );
  const headerAccessibilityLabel = showLive
    ? undefined
    : turnHeaderAccessibilityLabel({
        status: spokenStatus,
        elapsed: spokenStatusElapsed,
        facets: fallbackTail ? [tail] : facetSpeech,
        failure,
        interrupted: outcome === "cancelled" ? t("timeline.turnSummary.interruptedAlone") : null,
        trailing: showCompactionMark
          ? t("timeline.turnSummary.contextCompactedExpandForDetails")
          : null,
      });
  // A separator only joins words; a failure or interruption that opens the
  // row reads on its own, without a stray leading dot.
  const outcomeFollowsText = tail !== "" || statusNode !== null;
  const tailRuns = (
    <>
      {tail}
      {failure ? (
        <Text style={{ color: theme.colors["status-failed"] }}>
          {outcomeFollowsText ? ` · ${failure}` : failure}
        </Text>
      ) : null}
      {outcome === "cancelled" ? (
        <Text style={{ color: theme.colors["fg-subtle"] }}>
          {outcomeFollowsText
            ? ` ${t("timeline.turnSummary.interrupted")}`
            : t("timeline.turnSummary.interruptedAlone")}
        </Text>
      ) : null}
    </>
  );
  // At accessibility sizes a plain status and its facets are one wrapping line
  // of words ("Worked for 40 s · Searched the web · 1 failed"), so neither is
  // squeezed down to an ellipsis beside the other.
  const flowing = accessibilityText && !showLive && (statusText !== null || !hasStatusText);

  const renderHeader = (pinned: boolean) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={headerAccessibilityLabel}
      accessibilityState={{ expanded: open }}
      onPress={() => (pinned ? collapseFromPin() : toggle(!open))}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        minHeight: ROW_MIN_HEIGHT,
        paddingVertical: 10,
        borderRadius: theme.radius.sm,
        // Web `-mx-2 px-2 w-full`: shifted left 8 with the same width.
        ...(bare
          ? { gap: 8, paddingHorizontal: 6 }
          : { gap: 10, paddingHorizontal: 8, marginLeft: -8, marginRight: 8 }),
        backgroundColor: pressed
          ? theme.colors.hover
          : !bare && open
            ? theme.colors.bg
            : "transparent",
      })}
    >
      <View style={{ transform: [{ rotate: open ? "90deg" : "0deg" }] }}>
        <Icon name="chevron-right" size={14} scaleWithText color={theme.colors["fg-subtle"]} />
      </View>
      {/* The host's own mark leads the live row; decorative, the words say it. */}
      {renderLiveMark && liveMarkState ? (
        <View
          testID={`live-mark-${liveMarkState.kind}`}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{
            minHeight: scaled(20),
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {renderLiveMark(liveMarkState)}
        </View>
      ) : null}
      {showMarker ? (
        <View
          style={{
            width: scaled(bare ? 14 : 20),
            height: scaled(bare ? 14 : 20),
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {outcome === "failed" ? (
            <Icon
              name="triangle-alert"
              size={12}
              scaleWithText
              color={theme.colors["status-failed"]}
            />
          ) : outcome === "cancelled" ? (
            <Icon name="circle-slash" size={12} scaleWithText color={theme.colors["fg-subtle"]} />
          ) : (
            <PulseDot color={theme.colors["fg-subtle"]} />
          )}
        </View>
      ) : null}
      <View
        key={layoutKey}
        style={{
          flexDirection: "row",
          alignItems: "center",
          minWidth: 0,
          ...(accessibilityText
            ? { flex: 1, flexWrap: "wrap" }
            : status?.kind === "worked"
              ? { flexShrink: 1 }
              : { flex: 1 }),
        }}
      >
        {flowing ? (
          <Text
            style={text}
            testID="turn-summary-words"
            {...(failure ? { numberOfLines: FAILED_HEADER_LINES, ellipsizeMode: "tail" } : {})}
          >
            {statusText}
            {tailRuns}
          </Text>
        ) : (
          <>
            {statusNode}
            {showLive ? (
              <View style={{ flex: 1, minWidth: 0 }}>{liveHeader}</View>
            ) : (
              <Text style={[text, TRUNCATED_TAIL]} numberOfLines={tailLines}>
                {tailRuns}
              </Text>
            )}
          </>
        )}
      </View>
      {status?.kind === "worked" && !accessibilityText ? (
        <View
          style={{
            marginLeft: 4,
            height: 1,
            flex: 1,
            minWidth: 0,
            backgroundColor: theme.colors.border,
          }}
        />
      ) : null}
      {showCompactionMark ? (
        <Icon name="shrink" size={14} scaleWithText color={theme.colors["fg-muted"]} />
      ) : null}
    </Pressable>
  );
  const sticky =
    !bare && open && foldKey !== undefined && registerSticky !== null && !accessibilityText;
  const collapseFromPin = () => {
    toggle(false);
    registerSticky?.reveal(frame.current.top);
  };
  const report = () => {
    if (!sticky || !registerSticky || foldKey === undefined) return;
    registerSticky.register(foldKey, { ...frame.current, render: () => renderHeader(true) });
  };
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- re-report when the row content changes
  useEffect(() => {
    if (!sticky) {
      if (registerSticky && foldKey !== undefined) registerSticky.register(foldKey, null);
      return;
    }
    report();
    return () => registerSticky?.register(foldKey!, null);
  });

  return (
    <View
      onLayout={(event) => {
        const { y, height } = event.nativeEvent.layout;
        frame.current = { ...frame.current, top: y, height };
        report();
      }}
    >
      <View
        onLayout={(event) => {
          frame.current = { ...frame.current, headerHeight: event.nativeEvent.layout.height };
          report();
        }}
      >
        {renderHeader(false)}
      </View>
      {status &&
      (status.kind === "working" || status.kind === "waiting") &&
      !open &&
      status.preview ? (
        <Pressable
          onPress={() => toggle(true)}
          style={{ paddingBottom: 4, paddingLeft: 24, minWidth: 0 }}
        >
          {status.preview}
        </Pressable>
      ) : null}
      {open ? (
        <Animated.View
          entering={FadeIn.duration(160)}
          style={bare ? { paddingTop: 4, paddingLeft: 20 } : { paddingTop: 8 }}
        >
          {failure ? (
            // The header cuts a long failure reason short (one line, or a few
            // at accessibility sizes); the opened row says it whole.
            <Text
              testID="turn-failure-text"
              selectable
              style={{
                ...fontStyle(theme),
                fontSize: theme.size.sm,
                lineHeight: 20,
                color: theme.colors["status-failed"],
                paddingLeft: bare ? 0 : 24,
                paddingBottom: 8,
              }}
            >
              {failure}
            </Text>
          ) : null}
          {children}
        </Animated.View>
      ) : null}
    </View>
  );
}

/** The stable left rule under a turn/activity body (web TurnRailFrame). */
export function TurnRailFrame({
  children,
  compact = false,
}: {
  children: ReactNode;
  compact?: boolean;
}) {
  const theme = useNativeTimelineTheme();
  return (
    <View
      style={{
        borderLeftWidth: 2,
        borderLeftColor: theme.colors.border,
        paddingLeft: 12,
        gap: compact ? 2 : 16,
      }}
    >
      {children}
    </View>
  );
}

function familyOf(item: ActivityItem): string {
  if (item.kind === "tool-call") return `tool:${item.name}`;
  return item.kind;
}

/** The native ActivityRail (bare): tight same-family rows, breathing room between families. */
export function ActivityRail({
  items,
  startupActive,
  renderPreparing,
}: {
  items: ActivityItem[];
  startupActive?: boolean | undefined;
  renderPreparing?: ((props: PreparingProps) => ReactNode) | undefined;
}) {
  const phases = items.filter((item) => item.kind === "startup-phase");
  const hasWork = items.some(
    (item) =>
      item.kind !== "startup-phase" && (item.kind !== "reasoning" || item.text.trim().length > 0),
  );
  const interrupted = phases.some(
    (item) => item.status === "failed" || item.status === "cancelled",
  );
  const providerResponded = phases.some(
    (item) => item.phase === "provider_first_byte" && item.status === "complete",
  );
  const responsePending = phases.some((item) => item.phase === "provider_first_byte");
  const loading =
    !hasWork &&
    !interrupted &&
    (startupActive ?? (!providerResponded && phases.some((item) => item.status === "running")));
  const visibleItems = items.filter((item) =>
    item.kind === "startup-phase"
      ? item.status === "failed" || item.status === "cancelled"
      : item.kind !== "reasoning" || item.text.trim().length > 0,
  );
  const startedAt = phases.reduce(
    (first, item) => (item.startedAt < first ? item.startedAt : first),
    phases[0]?.startedAt ?? "",
  );
  return (
    <View style={{ gap: 2 }}>
      {loading ? (
        <Animated.View entering={FadeIn.duration(160)} exiting={FadeOut.duration(160)}>
          <PreparingState
            startedAt={startedAt}
            phase={responsePending ? "waiting" : "preparing"}
            render={renderPreparing}
          />
        </Animated.View>
      ) : null}
      {visibleItems.map((item, index) => {
        const newFamily = index > 0 && familyOf(item) !== familyOf(visibleItems[index - 1]!);
        return (
          <View key={item.id} style={newFamily ? { marginTop: 12 } : undefined}>
            <ActivityRow item={item} />
          </View>
        );
      })}
    </View>
  );
}

export interface PreparingProps {
  startedAt: string;
  phase: "preparing" | "waiting";
  phrase: string;
  slow: boolean;
}

/**
 * The web GenieLoading: a visual (orb by default; hosts supply their own through
 * `render`) and a stable status, replaced by useful output rather than competing with it.
 */
export function PreparingState({
  startedAt,
  phase,
  render,
}: {
  startedAt: string;
  phase: "preparing" | "waiting";
  render?: ((props: PreparingProps) => ReactNode) | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const t = useOpenGeniText();
  const phrases = useMemo(
    () => nativeLoadingPhrases(t, m.loadingPhrases, phase),
    [t, m.loadingPhrases, phase],
  );
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const elapsed = Date.now() - Date.parse(startedAt);
    const remaining = Number.isFinite(elapsed) ? Math.max(0, 30_000 - elapsed) : 30_000;
    setSlow(remaining === 0);
    const timer = setTimeout(() => setSlow(true), remaining);
    return () => clearTimeout(timer);
  }, [startedAt]);
  const [phraseIndex, setPhraseIndex] = useState(0);
  useEffect(() => {
    setPhraseIndex(0);
    // The stock status is stable. Keep a host's explicit phrase sequence working.
    if (phrases.length < 2) return;
    const timer = setInterval(() => setPhraseIndex((index) => index + 1), 5_000);
    return () => clearInterval(timer);
  }, [phrases]);
  // A long start says so, rather than repeating the same status indefinitely.
  const phrase = slow
    ? phase === "waiting"
      ? m.stillWaiting
      : m.longerThanUsual
    : (phrases[phraseIndex % phrases.length] ?? m.working);
  if (render) return <>{render({ startedAt, phase, phrase, slow })}</>;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        minHeight: 88,
        paddingVertical: 12,
      }}
    >
      <ThinkingOrb />
      <Animated.Text
        key={phrase}
        entering={FadeIn.duration(650)}
        style={{
          ...fontStyle(theme),
          fontSize: theme.size.sm,
          lineHeight: 18,
          color: theme.colors["fg-muted"],
        }}
      >
        {phrase}
      </Animated.Text>
    </View>
  );
}

/** One stable one-line viewport (24pt at the default text size); updates replace its content without moving the conversation. */
export function RollingActivity({
  items,
  previousItem,
  showCount = true,
}: {
  items: ActivityItem[];
  previousItem?: ActivityItem | undefined;
  showCount?: boolean;
}) {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const t = useOpenGeniText();
  // The viewport holds one line of row text, which grows with the text size.
  const scaled = useTextScale();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const selected = rollingActivityItem(items, previousItem, mounted);
  if (!selected) return null;
  const { item, earlierCount } = selected;
  return (
    <View
      style={{ flexDirection: "row", alignItems: "center", gap: 12, minWidth: 0, flex: 1 }}
      accessibilityLabel={
        item.kind === "tool-call"
          ? toolDisplayName(t, item.name, item.display)
          : item.kind === "reasoning"
            ? m.thinking
            : m.working
      }
    >
      <View style={{ flex: 1, minWidth: 0, height: scaled(24), overflow: "hidden" }}>
        <Animated.View
          key={item.id}
          entering={FadeInDown.duration(400)}
          exiting={FadeOutUp.duration(400)}
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: 0,
            bottom: 0,
            flexDirection: "row",
            alignItems: "center",
          }}
        >
          <ActivityRow item={item} compact />
        </Animated.View>
      </View>
      {showCount && earlierCount > 0 ? (
        <Text
          style={{
            ...fontStyle(theme),
            fontSize: theme.size.xs,
            color: theme.colors["fg-subtle"],
            fontVariant: ["tabular-nums"],
          }}
        >
          {`+${earlierCount} earlier`}
        </Text>
      ) : null}
    </View>
  );
}
