// The line above the deck: what the person just did, with the seconds left to
// undo it, or what became of a card while they were looking.
import {
  DECISION_CARD_UNDO_MS,
  decisionCardMoveWords,
  decisionCardNoticeWords,
  type DecisionCardNotice,
  type UnsentDecisionCardMove,
} from "@opengeni/react/decision-cards-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { DecisionCard } from "@opengeni/sdk";
import { useEffect, type ReactNode } from "react";
import { Pressable, Text } from "react-native";
import Animated, {
  createAnimatedComponent,
  Easing,
  FadeInUp,
  FadeOut,
  ReduceMotion,
  useAnimatedProps,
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
      exiting={FadeOut.duration(120)}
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

export function NoticeBar(props: { notice: DecisionCardNotice; onClose: () => void }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const words = decisionCardNoticeWords(props.notice, t);
  const { onClose } = props;
  useEffect(() => {
    // Long enough to read; a refused answer stays until it is put away.
    if (props.notice.kind === "refused") return;
    const timer = setTimeout(onClose, 3_200 + words.length * 45);
    return () => clearTimeout(timer);
  }, [onClose, props.notice.kind, words]);
  return (
    <Bar>
      <Text
        numberOfLines={2}
        maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
        style={{ ...fontStyle(theme), flex: 1, fontSize: 14, lineHeight: 19, color: c.fg }}
      >
        {words}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("decisionCards.close")}
        onPress={onClose}
        style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="x" size={18} color={c["fg-muted"]} />
      </Pressable>
    </Bar>
  );
}
