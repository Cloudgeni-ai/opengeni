import { isStaticToolRow, redactPayload, stringifyPayload } from "@opengeni/react/timeline-model";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View, type TextStyle, type ViewStyle } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { Icon, useTextScale, type NativeIconName } from "./icon";
import { withAlpha } from "./colors";
import {
  fontStyle,
  useLabelLines,
  useNativeTimelineTheme,
  useTextLayoutKey,
  type NativeTimelineTheme,
} from "./theme";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { ToolOutputPreview } from "@opengeni/react/session";
import { useNativeToolRowsHere } from "./tool-rows";
import { LabelText } from "./label-text";
import { TEXT_CONTROL_SLOP } from "./touch-target";

/**
 * A reader opening or closing a disclosure owns the scroll position: the
 * timeline stops following the tip (web: an aria-expanded click releases pin).
 */
const ReleaseFollowContext = createContext<() => void>(() => undefined);
export const ReleaseFollowProvider = ReleaseFollowContext.Provider;
export function useReleaseFollow(): () => void {
  return useContext(ReleaseFollowContext);
}

/* ----------------------------------------------------------------------------
   Native counterparts of the web timeline primitives (timeline/shared.tsx).
   Same anatomy and tokens: chevron, tinted icon, title, quiet preview, at most
   one right-gutter chip; the body mounts only when expanded.
   -------------------------------------------------------------------------- */

export type DisclosureChip = { tone: "ok" | "bad" | "muted" | "interrupted"; text: string };
export type IconTone = "accent" | "failed" | "running" | "muted";

export function iconToneColor(theme: NativeTimelineTheme, tone: IconTone): string {
  switch (tone) {
    case "accent":
      return theme.colors.accent;
    case "failed":
      return theme.colors["status-failed"];
    case "running":
      return theme.colors["status-running"];
    default:
      return theme.colors["fg-subtle"];
  }
}

/** Web `pointer-coarse:min-h-11`: every disclosure row is a 44pt touch target. */
export const ROW_MIN_HEIGHT = 44;
/** A work row title's line height at the default text size (it grows with the text). */
const TITLE_LINE_HEIGHT = 20;

export function Chip({ chip }: { chip: DisclosureChip }) {
  const theme = useNativeTimelineTheme();
  const scaled = useTextScale();
  // Mono at every size, like the web chip. At accessibility sizes the row
  // gives the chip its full width, so a status word fits on one line.
  const text: TextStyle = {
    ...fontStyle(theme, 400, "mono"),
    fontSize: theme.size.xs,
    lineHeight: theme.size.xs + 2,
    color: chip.tone === "bad" ? theme.colors["status-failed"] : theme.colors["fg-subtle"],
    // Wraps within the row instead of running past its edge at large sizes.
    flexShrink: 1,
  };
  if (chip.tone === "bad") {
    // The dot grows with the text and sits on its first line, so at large
    // sizes it neither shrinks to a stray point nor centres on a wrapped block.
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: chip.text ? scaled(6) : 0,
          flexShrink: 1,
          minWidth: 0,
        }}
      >
        <View style={{ height: scaled(theme.size.xs + 2), justifyContent: "center" }}>
          <View
            testID="chip-dot"
            style={{
              width: scaled(6),
              height: scaled(6),
              borderRadius: scaled(3),
              backgroundColor: theme.colors["status-failed"],
            }}
          />
        </View>
        {chip.text ? <Text style={text}>{chip.text}</Text> : null}
      </View>
    );
  }
  return <Text style={text}>{chip.text}</Text>;
}

/**
 * The shell of an activity row: the lead glyphs (chevron, icon) beside the
 * content at ordinary text sizes. At accessibility sizes the scaled glyphs
 * take a line of their own and the content gets the whole row width, so a
 * title or chip breaks between words instead of mid-word in a narrow column
 * that starts a third of the way across. Keyed on the layout mode, so a live
 * text-size change remounts the row instead of flipping its direction in place.
 */
export function ActivityRowFrame({
  lead,
  children,
  trailing,
  align,
  style,
}: {
  lead: ReactNode;
  children: ReactNode;
  trailing?: ReactNode | undefined;
  align: "center" | "flex-start";
  style?: ViewStyle | undefined;
}) {
  const layoutKey = useTextLayoutKey();
  if (layoutKey === "accessibility") {
    return (
      <View
        key={layoutKey}
        testID="activity-row-frame"
        style={[style, { flexDirection: "column", alignItems: "stretch", gap: 4 }]}
      >
        <View
          testID="activity-row-lead"
          style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}
        >
          {lead}
        </View>
        {children}
        {trailing == null ? null : (
          <View style={{ alignSelf: "flex-start", maxWidth: "100%" }}>{trailing}</View>
        )}
      </View>
    );
  }
  return (
    <View
      key={layoutKey}
      testID="activity-row-frame"
      style={[style, { flexDirection: "row", alignItems: align, gap: 8 }]}
    >
      {lead}
      {children}
      {trailing}
    </View>
  );
}

/** The web `animate-og-pulse` dot that rides a running preview. */
export function PulseDot({ color, size = 6 }: { color: string; size?: number }) {
  const value = useSharedValue(1);
  useEffect(() => {
    value.value = withRepeat(
      withTiming(0.35, { duration: 900, easing: Easing.inOut(Easing.ease) }),
      -1,
      true,
    );
    return () => cancelAnimation(value);
  }, [value]);
  const style = useAnimatedStyle(() => ({ opacity: value.value }));
  return (
    <Animated.View
      style={[{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }, style]}
    />
  );
}

/**
 * The web `og-shimmer-text` (a moving fg-subtle → fg → fg-subtle gradient) as an
 * ink sweep between the same two tokens.
 */
export function ShimmerText({
  children,
  style,
  active = true,
  numberOfLines,
  wrap = true,
}: {
  children: ReactNode;
  style?: TextStyle | TextStyle[];
  active?: boolean;
  numberOfLines?: number;
  /**
   * Wrap whole at accessibility text sizes (the default). Off for a line that
   * lives in a one-line frame, such as the rolling activity ticker, which
   * keeps its line count and truncates instead of being clipped.
   */
  wrap?: boolean;
}) {
  const theme = useNativeTimelineTheme();
  const value = useSharedValue(0);
  // A shimmering line is a title (Thinking, a work row): it wraps whole at
  // accessibility text sizes like any label.
  const labelLines = useLabelLines(numberOfLines);
  const lines = wrap ? labelLines : numberOfLines;
  const layoutKey = useTextLayoutKey();
  useEffect(() => {
    if (!active) return;
    value.value = withRepeat(
      withTiming(1, { duration: 1400, easing: Easing.inOut(Easing.ease) }),
      -1,
      true,
    );
    return () => cancelAnimation(value);
  }, [active, value]);
  const subtle = theme.colors["fg-subtle"];
  const strong = theme.colors.fg;
  const animated = useAnimatedStyle(() => ({
    color: interpolateColor(value.value, [0, 1], [subtle, strong]),
  }));
  if (!active) {
    return (
      <Text
        key={layoutKey}
        style={style}
        numberOfLines={numberOfLines === undefined ? undefined : lines}
      >
        {children}
      </Text>
    );
  }
  return (
    <Animated.Text
      key={layoutKey}
      style={[style, animated]}
      numberOfLines={numberOfLines === undefined ? undefined : lines}
    >
      {children}
    </Animated.Text>
  );
}

export interface ActivityDisclosureProps {
  icon: NativeIconName | ReactNode;
  iconTone?: IconTone | undefined;
  title: ReactNode;
  titleMono?: boolean | undefined;
  /** Title shimmer + preview pulse while in flight. */
  running?: boolean | undefined;
  preview?: ReactNode | undefined;
  /**
   * The preview says how the call ended ("You declined this"), so it is never
   * cut: it stays beside the title when both fit, else takes its own line.
   */
  outcomePreview?: boolean | undefined;
  /**
   * A small trailing element (a thumbnail, an open action) shown in the right
   * gutter in place of the preview and chip while collapsed, as on web.
   */
  media?: ReactNode | undefined;
  chip?: DisclosureChip | undefined;
  failed?: boolean | undefined;
  cancelled?: boolean | undefined;
  expandable?: boolean | undefined;
  defaultOpen?: boolean | undefined;
  /** Compact reel rendering for the rolling status (no chevron, no body). */
  compact?: boolean | undefined;
  accessibilityLabel?: string | undefined;
  /**
   * Set while a tool row's output is a bounded preview: opening the row reads
   * the exact output, and the body waits for it (or says it is a preview).
   */
  outputPreview?: ToolOutputPreview | null | undefined;
  children?: ReactNode | undefined;
}

/** The one row shape every activity uses, matching the web ActivityDisclosure. */
export function ActivityDisclosure({
  icon,
  iconTone: iconToneProp = "muted",
  title,
  titleMono,
  running,
  preview,
  outcomePreview,
  media,
  chip: chipProp,
  failed,
  cancelled,
  expandable = true,
  defaultOpen,
  compact,
  accessibilityLabel,
  outputPreview,
  children,
}: ActivityDisclosureProps) {
  const theme = useNativeTimelineTheme();
  const t = useOpenGeniText();
  const iconTone = failed && iconToneProp === "muted" ? "failed" : iconToneProp;
  const chip =
    chipProp ??
    (failed
      ? ({ tone: "bad", text: t("timeline.chip.failed") } as const)
      : cancelled
        ? ({ tone: "interrupted", text: t("timeline.chip.interrupted") } as const)
        : undefined);
  // The host may keep tool-call rows static (`toolRows="static"`); the shared
  // rule still opens a row that can open and shows a failure, or opens on its
  // result. A static row stays closed whatever seeded it open.
  const staticRow = isStaticToolRow(useNativeToolRowsHere(), {
    expandable,
    failed,
    iconTone,
    chipTone: chip?.tone,
    defaultOpen,
  });
  const [openState, setOpen] = useState(defaultOpen ?? false);
  const open = openState && !staticRow;
  // A previewed output reads its exact output when the row opens (once: a
  // failed read waits for Retry).
  const loadOutput = outputPreview?.load;
  const outputPending = outputPreview?.state === "preview";
  useEffect(() => {
    if (open && outputPending && !compact) loadOutput?.();
  }, [open, outputPending, loadOutput, compact]);
  const releaseFollow = useReleaseFollow();
  const tint = iconToneColor(theme, iconTone);
  const scaled = useTextScale();
  const wrapping = useTextLayoutKey() === "accessibility";
  const iconNode =
    typeof icon === "string" ? (
      <Icon name={icon as NativeIconName} size={14} scaleWithText color={tint} />
    ) : (
      icon
    );
  const titleStyle: TextStyle = titleMono
    ? {
        ...fontStyle(theme, 400, "mono"),
        fontSize: theme.size.sm,
        lineHeight: TITLE_LINE_HEIGHT,
        color: theme.colors["fg-muted"],
      }
    : {
        ...fontStyle(theme, 500),
        fontSize: theme.size.base,
        lineHeight: TITLE_LINE_HEIGHT,
        color: theme.colors["fg-muted"],
      };
  const previewStyle: TextStyle = {
    ...fontStyle(theme),
    fontSize: theme.size.sm,
    lineHeight: 18,
    color: theme.colors["fg-subtle"],
  };
  const titleNode =
    typeof title === "string" ? (
      <ShimmerText style={titleStyle} active={Boolean(running)} numberOfLines={1}>
        {title}
      </ShimmerText>
    ) : (
      title
    );
  const previewNode =
    preview == null ? null : typeof preview === "string" ? (
      <Text
        style={[previewStyle, { flexShrink: 1 }]}
        {...(outcomePreview ? {} : { numberOfLines: 1 })}
      >
        {preview}
      </Text>
    ) : (
      preview
    );

  if (compact) {
    // Web `og-rolling-label`: 13px/450 muted title (never mono), subtle preview.
    const reelTitle: TextStyle = {
      ...fontStyle(theme, 400),
      fontSize: 13,
      lineHeight: 20,
      color: theme.colors["fg-muted"],
    };
    const reelPreview: TextStyle = {
      ...fontStyle(theme, 400),
      fontSize: 13,
      lineHeight: 20,
      color: theme.colors["fg-subtle"],
    };
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
        {iconNode}
        {/*
          The title shrinks into what the icon leaves, so a long one ends in its
          ellipsis inside the window. Details that follow it get at least a
          quarter of the row. A title the renderer drew itself (not a string)
          has no line limit of its own: the box holds it to one line.
        */}
        <View
          testID="activity-reel-title"
          style={{
            flexShrink: 1,
            minWidth: 0,
            maxHeight: scaled(20),
            overflow: "hidden",
            ...(preview == null ? null : { maxWidth: "75%" as const }),
          }}
        >
          {typeof title === "string" ? (
            <ShimmerText style={reelTitle} active={Boolean(running)} numberOfLines={1} wrap={false}>
              {title}
            </ShimmerText>
          ) : (
            title
          )}
        </View>
        {preview == null ? null : (
          <View style={{ flex: 1, minWidth: 0 }}>
            {typeof preview === "string" ? (
              <Text style={reelPreview} numberOfLines={1}>
                {preview}
              </Text>
            ) : (
              preview
            )}
          </View>
        )}
      </View>
    );
  }

  const hasBody = expandable && !staticRow && children != null;
  // At accessibility sizes the chevron and icon take their own line (each in a
  // box one title line tall) and the title wraps under them at full width.
  const outcomeWraps = Boolean(outcomePreview) && !wrapping && !open && media == null;
  const align = wrapping || outcomeWraps ? "flex-start" : "center";
  const firstLine = { height: scaled(TITLE_LINE_HEIGHT), justifyContent: "center" } as const;
  const trailing =
    media != null && !open ? (
      <View
        testID="activity-row-media"
        style={wrapping ? { maxWidth: "100%" } : { paddingLeft: 8, flexShrink: 0 }}
      >
        {media}
      </View>
    ) : chip && !open ? (
      <View testID="activity-row-chip" style={wrapping ? { maxWidth: "100%" } : { paddingLeft: 8 }}>
        <Chip chip={chip} />
      </View>
    ) : null;
  const lead = (
    <>
      {hasBody ? (
        <View
          testID="activity-row-chevron"
          style={[firstLine, { transform: [{ rotate: open ? "90deg" : "0deg" }] }]}
        >
          <Icon name="chevron-right" size={14} scaleWithText color={theme.colors["fg-subtle"]} />
        </View>
      ) : (
        <View style={[firstLine, { width: scaled(14) }]} />
      )}
      <View testID="activity-row-icon" style={firstLine}>
        {iconNode}
      </View>
    </>
  );
  const row = (
    <ActivityRowFrame
      lead={lead}
      align={align}
      trailing={wrapping ? null : trailing}
      style={{
        minHeight: ROW_MIN_HEIGHT,
        paddingHorizontal: 6,
        // A row that starts at the top keeps one line in the middle of its 44pt.
        paddingVertical: outcomeWraps ? (ROW_MIN_HEIGHT - TITLE_LINE_HEIGHT) / 2 : 10,
        borderRadius: theme.radius.sm,
      }}
    >
      {/* At accessibility sizes the title takes the whole column: the preview
          and the chip or media stack under it instead of taking width beside
          it, which left the title one letter per line next to a wide chip. */}
      <View
        testID="activity-row-title-column"
        style={
          wrapping
            ? { flexDirection: "column", alignItems: "flex-start", gap: 4, minWidth: 0 }
            : outcomeWraps
              ? // The outcome moves under the title only when the line can't hold both.
                {
                  flexDirection: "row",
                  flexWrap: "wrap",
                  alignItems: "center",
                  columnGap: 8,
                  flex: 1,
                  minWidth: 0,
                }
              : { flexDirection: "row", alignItems: align, gap: 8, flex: 1, minWidth: 0 }
        }
      >
        <View
          style={wrapping || outcomeWraps ? { maxWidth: "100%" } : { flexShrink: 1, minWidth: 0 }}
        >
          {titleNode}
        </View>
        {previewNode && !open && media == null ? (
          <View
            testID="activity-row-preview"
            style={wrapping || outcomeWraps ? { maxWidth: "100%" } : { flex: 1, minWidth: 0 }}
          >
            {previewNode}
          </View>
        ) : null}
        {wrapping ? trailing : null}
      </View>
    </ActivityRowFrame>
  );
  if (!hasBody) return row;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={accessibilityLabel ?? (typeof title === "string" ? title : undefined)}
        onPress={() => {
          releaseFollow();
          setOpen((value) => !value);
        }}
        style={({ pressed }) => ({
          borderRadius: theme.radius.sm,
          backgroundColor: pressed ? theme.colors.hover : "transparent",
        })}
      >
        {row}
      </Pressable>
      {open ? (
        <View style={{ marginLeft: 28, marginTop: 6, marginBottom: 8, gap: 8 }}>
          {outputPreview && loadOutput && outputPreview.state !== "error" ? (
            // Never show a preview's body as if it were the whole output.
            <BodyNote>{t("timeline.shared.loadingFullOutput")}</BodyNote>
          ) : outputPreview ? (
            <>
              <View
                style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}
              >
                <BodyNote>
                  {loadOutput
                    ? t("timeline.shared.outputPreviewFailed")
                    : t("timeline.shared.outputPreviewOnly")}
                </BodyNote>
                {loadOutput ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={loadOutput}
                    hitSlop={TEXT_CONTROL_SLOP}
                  >
                    <Text
                      style={{
                        ...fontStyle(theme, 500),
                        fontSize: theme.size.sm,
                        lineHeight: 20,
                        color: theme.colors["fg-muted"],
                      }}
                    >
                      {t("timeline.shared.retryFullOutput")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              {children}
            </>
          ) : (
            children
          )}
        </View>
      ) : null}
    </View>
  );
}

/** A running preview: the pulse locus immediately left of the status words. */
export function RunningPreview({ text, compact }: { text: string; compact?: boolean }) {
  const theme = useNativeTimelineTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
      {compact ? null : <PulseDot color={theme.colors["status-running"]} />}
      <LabelText
        style={{
          ...fontStyle(theme),
          fontSize: compact ? 13 : theme.size.sm,
          lineHeight: compact ? 20 : 18,
          color: theme.colors["fg-subtle"],
          flexShrink: 1,
        }}
      >
        {text}
      </LabelText>
    </View>
  );
}

function RuledBlock({
  tone,
  children,
}: {
  tone: "neutral" | "failed" | "live";
  children: ReactNode;
}) {
  const theme = useNativeTimelineTheme();
  const borderColor =
    tone === "failed"
      ? withAlpha(theme.colors["status-failed"], 0.5)
      : tone === "live"
        ? withAlpha(theme.colors["status-running"], 0.5)
        : theme.colors.border;
  return (
    <View
      style={{ borderLeftWidth: 2, borderLeftColor: borderColor, paddingLeft: 12, minWidth: 0 }}
    >
      {children}
    </View>
  );
}

export function TermBlock({
  command,
  workdir,
  output,
  live,
  failed,
  tailLines = 12,
}: {
  command: string | null;
  workdir?: string | null | undefined;
  output: string;
  live?: boolean | undefined;
  failed?: boolean | undefined;
  tailLines?: number;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const [full, setFull] = useState(false);
  const lines = output.split("\n");
  const big = lines.length > tailLines + 4;
  const shown = full || !big ? output : lines.slice(-tailLines).join("\n");
  const mono: TextStyle = {
    ...fontStyle(theme, 400, "mono"),
    fontSize: theme.size.xs,
    lineHeight: 20,
  };
  const showHeader = command != null || Boolean(workdir);
  return (
    <RuledBlock tone={failed ? "failed" : live ? "live" : "neutral"}>
      {showHeader ? (
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingBottom: 4 }}>
          <Text style={[mono, { color: theme.colors["status-idle"] }]}>$</Text>
          {/* The whole command: a command row's title says what it did in plain words. */}
          <ScrollView style={{ maxHeight: 256, flex: 1 }} nestedScrollEnabled>
            <Text
              selectable
              style={[mono, { fontSize: theme.size.sm, color: theme.colors["fg-muted"] }]}
            >
              {command ?? ""}
            </Text>
          </ScrollView>
          {workdir ? (
            <Text
              style={[mono, { color: theme.colors["fg-subtle"], flexShrink: 1 }]}
              numberOfLines={1}
            >
              {workdir}
            </Text>
          ) : null}
        </View>
      ) : null}
      {output.trim() === "" ? (
        <Text style={[mono, { fontStyle: "italic", color: theme.colors["fg-subtle"] }]}>
          {t("native.timeline.primitives.noOutput")}
        </Text>
      ) : (
        <ScrollView style={{ maxHeight: 288 }} nestedScrollEnabled>
          <Text selectable style={[mono, { color: theme.colors["fg-muted"] }]}>
            {shown}
          </Text>
        </ScrollView>
      )}
      {big && !full ? (
        <Pressable
          hitSlop={TEXT_CONTROL_SLOP}
          onPress={() => setFull(true)}
          accessibilityRole="button"
        >
          <Text
            style={{
              ...fontStyle(theme),
              marginTop: 4,
              fontSize: theme.size.xs,
              color: theme.colors["fg-subtle"],
            }}
          >
            {t("native.timeline.primitives.showFullOutputLengthLines", { length: lines.length })}
          </Text>
        </Pressable>
      ) : null}
    </RuledBlock>
  );
}

export function PayloadBlock({
  label,
  value,
  failed,
}: {
  label: string;
  value: unknown;
  failed?: boolean | undefined;
}) {
  const theme = useNativeTimelineTheme();
  // Signed links never show their signature.
  const shown = redactPayload(value);
  const text = typeof shown === "string" ? shown : stringifyPayload(shown);
  if (!text || text.trim() === "") return null;
  return (
    <RuledBlock tone={failed ? "failed" : "neutral"}>
      <Text
        style={{
          ...fontStyle(theme, 500),
          marginBottom: 4,
          fontSize: theme.size.xs,
          letterSpacing: theme.size.xs * 0.08,
          textTransform: "uppercase",
          color: theme.colors["fg-subtle"],
        }}
      >
        {label}
      </Text>
      <ScrollView style={{ maxHeight: 256 }} nestedScrollEnabled>
        <Text
          selectable
          style={{
            ...fontStyle(theme, 400, "mono"),
            fontSize: theme.size.xs,
            lineHeight: 20,
            color: failed ? theme.colors["status-failed"] : theme.colors["fg-muted"],
          }}
        >
          {text}
        </Text>
      </ScrollView>
    </RuledBlock>
  );
}

export function BodyNote({ children, tone }: { children: ReactNode; tone?: "error" | undefined }) {
  const theme = useNativeTimelineTheme();
  if (tone === "error") {
    return (
      <RuledBlock tone="failed">
        <Text
          style={{
            ...fontStyle(theme, 400, "mono"),
            fontSize: theme.size.xs,
            lineHeight: 20,
            color: theme.colors["status-failed"],
          }}
        >
          {children}
        </Text>
      </RuledBlock>
    );
  }
  return (
    <Text
      style={{
        ...fontStyle(theme),
        paddingHorizontal: 2,
        fontSize: theme.size.sm,
        lineHeight: 20,
        fontStyle: "italic",
        color: theme.colors["fg-subtle"],
      }}
    >
      {children}
    </Text>
  );
}

/** `rgb(r, g, b)` / `#rrggbb` → rgba with the given alpha (Tailwind `/50`). */
function rgbOf(color: string): [number, number, number] | null {
  const rgb = color.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  const hex = color.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i);
  if (hex) return [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16), parseInt(hex[3]!, 16)];
  return null;
}

/**
 * `color` at `alpha` composited over `base`, as an opaque color: a tinted
 * surface that stays solid when it floats over scrolling content.
 */
export function blendOver(base: string, color: string, alpha: number): string {
  const under = rgbOf(base);
  const over = rgbOf(color);
  if (!under || !over) return withAlpha(color, alpha);
  const mix = (index: number) => Math.round(under[index]! * (1 - alpha) + over[index]! * alpha);
  return `rgb(${mix(0)}, ${mix(1)}, ${mix(2)})`;
}

export { withAlpha };

/** The current time, refreshed once a second while `active`. */
export function useLiveNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}
