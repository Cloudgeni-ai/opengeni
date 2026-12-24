// The lines above the deck: what the person just did, with the seconds left to
// undo it, what became of a card while they were looking, and what came.
import {
  DECISION_CARD_UNDO_MS,
  decisionCardMoveWords,
  decisionCardNoticeWords,
  decisionCardPriority,
  type DecisionCardNotice,
  type UnsentDecisionCardMove,
} from "@opengeni/react/decision-cards-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { DecisionCard } from "@opengeni/sdk";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import Animated, {
  createAnimatedComponent,
  Easing,
  FadeInUp,
  ReduceMotion,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";
import { Icon } from "../timeline/icon";
import { BAR_MAX_FONT_SCALE, fontStyle, useNativeTimelineTheme } from "../timeline/theme";

const RING = 2 * Math.PI * 8;
const AnimatedCircle = createAnimatedComponent(Circle);

/** Runs out as the time to undo does. */
function Countdown({ until }: { until: number }) {
  const c = useNativeTimelineTheme().colors;
  const gone = useSharedValue(1 - Math.min(1, (until - Date.now()) / DECISION_CARD_UNDO_MS));
  useEffect(() => {
    gone.value = withTiming(1, {
      duration: Math.max(0, until - Date.now()),
      easing: Easing.linear,
      // It tells the time; it is not decoration.
      reduceMotion: ReduceMotion.Never,
    });
  }, [gone, until]);
  const run = useAnimatedProps(() => ({ strokeDashoffset: gone.value * RING }));
  return (
    <Svg width={18} height={18} viewBox="0 0 20 20" style={{ transform: [{ rotate: "-90deg" }] }}>
      <Circle cx={10} cy={10} r={8} fill="none" strokeWidth={2.5} stroke={c.border} />
      <AnimatedCircle
        cx={10}
        cy={10}
        r={8}
        fill="none"
        strokeWidth={2.5}
        stroke={c.fg}
        strokeDasharray={`${RING}`}
        animatedProps={run}
      />
    </Svg>
  );
}

function Bar({ children }: { children: ReactNode }) {
  const c = useNativeTimelineTheme().colors;
  return (
    <Animated.View
      entering={FadeInUp.duration(200)}
      style={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingLeft: 14,
        paddingRight: 4,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c["surface-1"],
      }}
    >
      {children}
    </Animated.View>
  );
}

export function UndoBar(props: {
  card: DecisionCard;
  unsent: UnsentDecisionCardMove;
  onUndo: () => void;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  // "You:" quiet, what they did in full strength.
  const [before, after] = t("decisionCards.youWhat", { what: "\u0000" }).split("\u0000");
  return (
    <Bar>
      <Text
        numberOfLines={2}
        maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
        style={{ ...fontStyle(theme), flex: 1, fontSize: 14, lineHeight: 19, color: c.fg }}
      >
        <Text style={{ color: c["fg-muted"] }}>{before}</Text>
        {decisionCardMoveWords(props.card, props.unsent.move, t)}
        {after}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("decisionCards.undo")}
        onPress={props.onUndo}
        hitSlop={{ top: 6, bottom: 6 }}
        style={({ pressed }) => ({
          height: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 12,
          borderRadius: 10,
          backgroundColor: pressed ? c["surface-2"] : "transparent",
        })}
      >
        <Countdown until={props.unsent.sendAt} />
        <Text
          maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
          style={{ ...fontStyle(theme, 600), fontSize: 14, lineHeight: 20, color: c.fg }}
        >
          {t("decisionCards.undo")}
        </Text>
      </Pressable>
    </Bar>
  );
}

const LINE_HEIGHT = 48;
const LINE_GAP = 8;

function lineStyle(theme: ReturnType<typeof useNativeTimelineTheme>): ViewStyle {
  return {
    height: LINE_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors["surface-1"],
  };
}

function Close({ onClose }: { onClose: () => void }) {
  const t = useOpenGeniText();
  const c = useNativeTimelineTheme().colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("decisionCards.close")}
      onPress={onClose}
      style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
    >
      <Icon name="x" size={18} color={c["fg-muted"]} />
    </Pressable>
  );
}

/** What became of a card, beside the page's own controls and never over them. */
export function NoticeLine(props: {
  notice: DecisionCardNotice;
  onClose: () => void;
  /** Take back what an agent answered for the person; rejects when it couldn't. */
  onTakeBack: (card: DecisionCard) => Promise<void>;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const [taking, setTaking] = useState<"no" | "now" | "failed">("no");
  const words =
    taking === "failed"
      ? t("decisionCards.couldnTTakeBack")
      : decisionCardNoticeWords(props.notice, t);
  const { onClose } = props;
  useEffect(() => {
    // Long enough to read; a refused answer stays until it is put away.
    if (props.notice.kind === "refused" || taking !== "no") return;
    const timer = setTimeout(onClose, 3_200 + words.length * 45);
    return () => clearTimeout(timer);
  }, [onClose, props.notice.kind, taking, words]);
  const takeBack = () => {
    setTaking("now");
    props.onTakeBack(props.notice.card).catch(() => setTaking("failed"));
  };
  return (
    <View style={{ ...lineStyle(theme), paddingLeft: 12 }}>
      <Text
        numberOfLines={2}
        maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
        style={{
          ...fontStyle(theme),
          flex: 1,
          fontSize: 14,
          lineHeight: 19,
          color: theme.colors.fg,
        }}
      >
        {words}
      </Text>
      {props.notice.kind === "answered_for_you" ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: taking === "now" }}
          disabled={taking === "now"}
          onPress={takeBack}
          style={({ pressed }) => ({
            height: 44,
            justifyContent: "center",
            paddingHorizontal: 10,
            borderRadius: 10,
            backgroundColor: pressed ? theme.colors["surface-2"] : "transparent",
            opacity: taking === "now" ? 0.5 : 1,
          })}
        >
          <Text
            maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
            style={{
              ...fontStyle(theme, 600),
              fontSize: 14,
              lineHeight: 20,
              color: theme.colors.fg,
            }}
          >
            {t("decisionCards.takeBack")}
          </Text>
        </Pressable>
      ) : null}
      <Close onClose={onClose} />
    </View>
  );
}

/** Something pressing that came while the person read another card. It stays until it is seen or closed. */
export function NewsLine(props: { card: DecisionCard; onShow: () => void; onClose: () => void }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const now = decisionCardPriority(props.card) === 5;
  const came = t(now ? "decisionCards.newsNow" : "decisionCards.newsToday");
  const title = { ...fontStyle(theme, 500), fontSize: 14, lineHeight: 19, color: c.fg };
  return (
    <View style={lineStyle(theme)}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${came}: ${props.card.title}. ${t("decisionCards.open")}`}
        onPress={props.onShow}
        style={({ pressed }) => ({
          flex: 1,
          height: "100%",
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingLeft: 12,
          paddingRight: 8,
          borderRadius: 11,
          backgroundColor: pressed ? c["surface-2"] : "transparent",
        })}
      >
        <View style={{ flex: 1 }}>
          <Text
            numberOfLines={1}
            maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
            style={{
              ...fontStyle(theme, 500),
              fontSize: 12,
              lineHeight: 16,
              color: now ? c.danger : c["fg-muted"],
            }}
          >
            {came}
          </Text>
          <Text numberOfLines={1} maxFontSizeMultiplier={BAR_MAX_FONT_SCALE} style={title}>
            {props.card.title}
          </Text>
        </View>
        <Text
          maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
          style={{ ...title, ...fontStyle(theme, 600) }}
        >
          {t("decisionCards.open")}
        </Text>
      </Pressable>
      <Close onClose={props.onClose} />
    </View>
  );
}

/** Opens and closes without a jump; the card's buttons stay where they are. */
export function LineSlot({ children }: { children: ReactNode }) {
  const kept = useRef<ReactNode>(null);
  const on = Boolean(children);
  if (on) kept.current = children;
  const open = useSharedValue(on ? 1 : 0);
  useEffect(() => {
    open.value = withTiming(on ? 1 : 0, {
      duration: 220,
      easing: Easing.bezier(0.22, 1, 0.36, 1),
    });
  }, [on, open]);
  const slot = useAnimatedStyle(() => ({
    height: open.value * (LINE_HEIGHT + LINE_GAP),
    opacity: open.value,
  }));
  return (
    <Animated.View
      accessibilityElementsHidden={!on}
      importantForAccessibility={on ? "auto" : "no-hide-descendants"}
      pointerEvents={on ? "auto" : "none"}
      style={[{ overflow: "hidden" }, slot]}
    >
      {kept.current}
    </Animated.View>
  );
}
