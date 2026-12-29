import type {
  ApprovalReviewOutcome,
  ReviewConsequenceIcon,
  ReviewSampleIcon,
} from "@opengeni/react/approval-review-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import {
  type ComponentRef,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  PanResponder,
  type PanResponderInstance,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  type ViewStyle,
} from "react-native";
import type { ApprovalReviewState } from "../approval-reviews";
import { DecisionCard } from "../decision-card";
import { Icon, type NativeIconName } from "../icon";
import { LabelText } from "../label-text";
import { withAlpha } from "../primitives";
import { fontStyle, useNativeTimelineTheme } from "../theme";
import { TEXT_CONTROL_SLOP } from "../touch-target";
import { CaretScrollProvider, offsetShowingLine } from "./caret-in-view";

/** Under this much room the words would crowd out the review; the thumb still shows. */
const CUE_MIN_ROOM_PX = 96;
/** The cue takes its room from the review, so it grows only so far with the text size. */
const CUE_MAX_TEXT_SCALE = 1.5;

/**
 * The scrolling part of an approval card. It is as tall as the review and
 * gives up height only when the card would not fit the room it is given (the
 * space between the chat header and the composer, keyboard included); then it
 * scrolls. The cues belong to the scroll frame, not its content: on a short
 * screen, even a field's "Show all" link can be below the fold.
 *
 * As on the web, each edge with more to read says so outside the scrolling
 * area: a line at the top while some of the review is above, and a line with
 * "More below" before the buttons while some is below. While the review
 * scrolls both keep their room at either end, so reaching the end moves
 * nothing. The cues take their room from the review, so whether it scrolls is
 * decided against the room it has with them (`room`), never its own frame.
 *
 * `editing` swaps the review for its form and back: both open at the start,
 * where the recipients are and where the card says what the person changed.
 */
export function ReviewBody({
  editing = false,
  children,
}: {
  editing?: boolean;
  children: ReactNode;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const { colors } = theme;
  const ios = Platform.OS === "ios";
  const [room, setRoom] = useState(0);
  const [frame, setFrame] = useState(0);
  const [content, setContent] = useState(0);
  const [offset, setOffset] = useState(0);
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const wasEditing = useRef(editing);
  useLayoutEffect(() => {
    if (wasEditing.current === editing) return;
    wasEditing.current = editing;
    scroller.current?.scrollTo({ y: 0, animated: false });
  }, [editing]);
  const fields = useRef<ComponentRef<typeof View>>(null);
  // As scrolled now: the state above follows a frame later.
  const at = useRef({ offset: 0, frame: 0 });
  const reveal = useCallback(
    (node: ComponentRef<typeof View> | null, line: { height: number; below: number }) => {
      if (!node || !fields.current) return;
      node.measureLayout(fields.current, (_x, y, _width, height) => {
        const bottom = y + height - line.below;
        const next = offsetShowingLine({ top: bottom - line.height, bottom, ...at.current });
        if (next !== null) scroller.current?.scrollTo({ y: next, animated: true });
      });
    },
    [],
  );
  const scrolls = room > 0 && content - room > 1;
  const cues = scrolls && room >= CUE_MIN_ROOM_PX;
  const above = offset > 1;
  const below = content - frame - offset > 1;
  // Android's persistentScrollbar stays visible. UIKit's indicator fades,
  // so use the measured viewport and content to keep a cue at rest on iOS.
  const overflow = content - frame;
  const showIndicator = ios && frame > 0 && overflow > 1;
  const thumbHeight = showIndicator ? Math.min(frame, Math.max(14, (frame * frame) / content)) : 0;
  const thumbTop = showIndicator
    ? (frame - thumbHeight) * Math.min(1, Math.max(0, offset / overflow))
    : 0;
  return (
    <View
      testID="og-review-room"
      style={SHRINK}
      onLayout={({ nativeEvent }) => setRoom(nativeEvent.layout.height)}
    >
      {cues ? (
        <View
          testID="og-review-above"
          style={{ height: 1, backgroundColor: above ? colors.border : "transparent" }}
        />
      ) : null}
      <View style={SHRINK}>
        <ScrollView
          ref={scroller}
          style={SHRINK}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          persistentScrollbar
          showsVerticalScrollIndicator={!ios}
          onLayout={({ nativeEvent }) => {
            at.current.frame = nativeEvent.layout.height;
            setFrame(nativeEvent.layout.height);
          }}
          onContentSizeChange={(_width, height) => setContent(height)}
          onScroll={({ nativeEvent }) => {
            at.current.offset = nativeEvent.contentOffset.y;
            setOffset(Math.round(nativeEvent.contentOffset.y));
          }}
          scrollEventThrottle={16}
        >
          <View ref={fields} collapsable={false} style={{ gap: 12 }}>
            <CaretScrollProvider frame={frame} reveal={reveal}>
              {children}
            </CaretScrollProvider>
          </View>
        </ScrollView>
        {showIndicator ? (
          <View
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              right: -8,
              width: 3,
              borderRadius: 2,
              backgroundColor: withAlpha(colors.fg, 0.08),
            }}
          >
            <View
              testID="og-review-scroll-thumb"
              style={{
                position: "absolute",
                top: thumbTop,
                height: thumbHeight,
                left: 0,
                right: 0,
                borderRadius: 2,
                backgroundColor: colors["fg-muted"],
              }}
            />
          </View>
        ) : null}
      </View>
      {cues ? (
        // A screen reader reads what is below in place; the cue is visual.
        <View
          testID="og-review-below"
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            paddingTop: 6,
            opacity: below ? 1 : 0,
          }}
        >
          <Text
            numberOfLines={1}
            maxFontSizeMultiplier={CUE_MAX_TEXT_SCALE}
            style={{
              ...fontStyle(theme),
              flexShrink: 1,
              fontSize: theme.size.xs,
              lineHeight: 18,
              color: colors["fg-muted"],
            }}
          >
            {t("humanInputModel.moreBelow")}
          </Text>
          <Icon
            name="chevron-down"
            size={14}
            scaleWithText={CUE_MAX_TEXT_SCALE}
            color={colors["fg-muted"]}
          />
        </View>
      ) : null}
    </View>
  );
}

/** What fills to the room it is given, and shrinks below its content to fit it. */
export const SHRINK: ViewStyle = { flexShrink: 1, minHeight: 0 };

/**
 * The strip's frame: as tall as its cards, and no taller than the room its
 * container leaves. It shows one card at a time (several wait behind it, with
 * a pager), so the card's review can give up height between the pinned title
 * and buttons.
 */
export function StripFrame({ children }: { children: ReactNode }) {
  return <View style={{ ...SHRINK, flexGrow: 0 }}>{children}</View>;
}

/**
 * Whether the approval strip is folded. It starts unfolded, and a request the
 * person has not seen yet unfolds it again, so nothing new arrives hidden.
 */
export function useApprovalStripCollapse(
  approvals: readonly { id: string }[],
): readonly [boolean, (collapsed: boolean) => void] {
  const [collapsed, setCollapsed] = useState(false);
  const seen = useRef(new Set<string>());
  const ids = approvals.map((approval) => approval.id).join("\n");
  useEffect(() => {
    let fresh = false;
    for (const id of ids ? ids.split("\n") : []) {
      if (seen.current.has(id)) continue;
      seen.current.add(id);
      fresh = true;
    }
    if (fresh) setCollapsed(false);
  }, [ids]);
  return [collapsed, setCollapsed] as const;
}

/** A vertical drag past this many points folds or unfolds the strip. */
const FOLD_DRAG_PX = 24;

/**
 * Touch handlers that fold (`down`) or unfold (`up`) on a vertical drag in
 * that direction, taken in the capture phase so the drag can start on a
 * button without pressing it.
 */
export function useFoldDrag(
  direction: "up" | "down",
  onFold: () => void,
): PanResponderInstance["panHandlers"] {
  const latest = useRef(onFold);
  latest.current = onFold;
  return useMemo(() => {
    const sign = direction === "down" ? 1 : -1;
    return PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_event, gesture) =>
        sign * gesture.dy > 8 && Math.abs(gesture.dy) > Math.abs(gesture.dx),
      onPanResponderRelease: (_event, gesture) => {
        if (sign * gesture.dy > FOLD_DRAG_PX || sign * gesture.vy > 0.3) latest.current();
      },
    }).panHandlers;
  }, [direction]);
}

/** The folded strip: one line that says what waits, and unfolds on a tap or an upward drag. */
export function FoldedDecisionBar(props: {
  icon: NativeIconName;
  title: string;
  status: string;
  onExpand: () => void;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const drag = useFoldDrag("up", props.onExpand);
  return (
    <DecisionCard>
      <View {...drag}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${props.title}, ${props.status}`}
          accessibilityHint={t("native.timeline.decisions.showRequest")}
          accessibilityState={{ expanded: false }}
          onPress={props.onExpand}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            minHeight: 48,
            paddingLeft: 14,
            paddingRight: 12,
            paddingVertical: 8,
            opacity: pressed ? 0.7 : 1,
          })}
        >
          <Icon scaleWithText name={props.icon} size={16} color={c["fg-muted"]} />
          <Text
            numberOfLines={1}
            style={{
              ...fontStyle(theme, 600),
              flexShrink: 1,
              fontSize: theme.size.base,
              lineHeight: 20,
              color: c.fg,
            }}
          >
            {props.title}
          </Text>
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: c["status-waiting"],
            }}
          />
          <Text
            numberOfLines={1}
            style={{
              ...fontStyle(theme),
              flex: 1,
              fontSize: theme.size.sm,
              lineHeight: 18,
              color: c["fg-muted"],
            }}
          >
            {props.status}
          </Text>
          <Icon scaleWithText name="chevron-up" size={16} color={c["fg-muted"]} />
        </Pressable>
      </View>
    </DecisionCard>
  );
}

/** Folds an unfolded card: a chevron beside its title, and a downward drag on its header. */
export function FoldButton({ onFold }: { onFold: () => void }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("native.timeline.decisions.hideRequest")}
      accessibilityState={{ expanded: true }}
      hitSlop={TEXT_CONTROL_SLOP}
      onPress={onFold}
      style={({ pressed }) => ({
        width: 30,
        height: 30,
        marginTop: -2,
        marginRight: -6,
        borderRadius: 15,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? withAlpha(theme.colors.fg, 0.08) : "transparent",
      })}
    >
      <Icon scaleWithText name="chevron-down" size={18} color={theme.colors["fg-muted"]} />
    </Pressable>
  );
}

/** A quiet text action beside the stack: Decline all, Approve all. */
export function StackAction({
  label,
  onPress,
  disabled,
}: {
  label: string;
  onPress: () => void;
  disabled: boolean;
}) {
  const theme = useNativeTimelineTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 44,
        justifyContent: "center",
        paddingHorizontal: 10,
        borderRadius: theme.radius.md,
        opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
      })}
    >
      <LabelText
        style={{
          ...fontStyle(theme, 500),
          fontSize: theme.size.sm,
          color: theme.colors["fg-muted"],
        }}
      >
        {label}
      </LabelText>
    </Pressable>
  );
}

/** One chevron of the stack's pager. */
function PagerButton({
  icon,
  label,
  disabled,
  onPress,
}: {
  icon: "chevron-left" | "chevron-right";
  label: string;
  disabled: boolean;
  onPress: () => void;
}) {
  const theme = useNativeTimelineTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={TEXT_CONTROL_SLOP}
      onPress={onPress}
      style={({ pressed }) => ({
        width: 30,
        height: 30,
        borderRadius: 15,
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.35 : 1,
        backgroundColor: pressed ? withAlpha(theme.colors.fg, 0.08) : "transparent",
      })}
    >
      <Icon scaleWithText name={icon} size={16} color={theme.colors["fg-muted"]} />
    </Pressable>
  );
}

/** ‹ 1 of 3 ›: which of the waiting actions the card shows. */
export function StackPager({
  index,
  count,
  onSelect,
}: {
  index: number;
  count: number;
  onSelect: (index: number) => void;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  return (
    <View
      accessibilityLabel={t("approvalSurface.actionsToReview")}
      style={{ flexDirection: "row", alignItems: "center", gap: 2 }}
    >
      <PagerButton
        icon="chevron-left"
        label={t("approvalSurface.previousAction")}
        disabled={index === 0}
        onPress={() => onSelect(index - 1)}
      />
      <Text
        accessibilityLiveRegion="polite"
        style={{
          ...fontStyle(theme),
          fontSize: theme.size.sm,
          lineHeight: 18,
          color: theme.colors["fg-muted"],
          fontVariant: ["tabular-nums"],
        }}
      >
        {t("native.timeline.decisions.positionOfCurrent", {
          position: index + 1,
          current: count,
        })}
      </Text>
      <PagerButton
        icon="chevron-right"
        label={t("approvalSurface.nextAction")}
        disabled={index === count - 1}
        onPress={() => onSelect(index + 1)}
      />
    </View>
  );
}

/** Two card edges behind the card on top: more actions wait under it. */
export function StackEdges() {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const edge: ViewStyle = {
    position: "absolute",
    borderRadius: theme.radius.lg,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c["surface-1"],
  };
  return (
    <>
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ ...edge, left: 20, right: 20, top: 0, bottom: 24 }}
      />
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ ...edge, left: 10, right: 10, top: 4, bottom: 12 }}
      />
    </>
  );
}

export const SAMPLE_ICONS: Record<ReviewSampleIcon, NativeIconName> = {
  mail: "mail",
  conversation: "messages-square",
  record: "file-text",
};

export const CONSEQUENCE_ICONS: Record<ReviewConsequenceIcon, NativeIconName> = {
  irreversible: "circle-alert",
  external: "send",
  note: "info",
};

/** What a review read settled to, as the shared bulk rule reads it. */
export function bulkOutcome(state: ApprovalReviewState): ApprovalReviewOutcome | undefined {
  return state.status === "loaded"
    ? { kind: "review", review: state.review }
    : state.status === "missing"
      ? { kind: "legacy" }
      : state.status === "failed"
        ? { kind: "failed" }
        : undefined;
}
