// One card of the deck: on top, waiting underneath, or on its way out. It
// follows the finger sideways, says what letting go will do, and leaves the
// way it was answered. Everything it moves is a transform on the UI thread.
import {
  DECISION_CARD_SWIPE_ANSWER_SHOWN,
  DECISION_CARD_SWIPE_ANSWERS,
  DECISION_CARD_SWIPE_NAME_GONE,
  decisionCardSwipeAnswer,
  type DecisionCardWay,
} from "@opengeni/react/decision-cards-model";
import type { DecisionCard } from "@opengeni/sdk";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
  type Ref,
} from "react";
import {
  AccessibilityInfo,
  PanResponder,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { Icon, type NativeIconName } from "../timeline/icon";
import { fontStyle, useNativeTimelineTheme } from "../timeline/theme";
import { DecisionCardBody, DecisionCardWho, type OpenDecisionCardPicture } from "./body";

export type CardMode = "current" | "behind" | "leaving";

/** Drags from the screen's edge belong to the app's own menu. */
const SCREEN_EDGE = 24;
/** How far a finger moves before it counts as a swipe rather than a press. */
const SWIPE_SLOP = 10;
/** How far a card gives when there is nothing to answer that way. */
const RESISTANCE = 0.18;

const LEAVE = Easing.bezier(0.3, 0, 0.6, 1);
const SETTLE = Easing.bezier(0.22, 1, 0.36, 1);

/** How clearly a drag this far towards an answer shows that answer. */
function flagShown(towards: number): number {
  "worklet";
  const span = DECISION_CARD_SWIPE_ANSWER_SHOWN - DECISION_CARD_SWIPE_NAME_GONE;
  return Math.min(1, Math.max(0, (towards - DECISION_CARD_SWIPE_NAME_GONE) / span));
}

/** How long a card takes to leave; the deck forgets it after this. */
export const leaveDuration = (way: DecisionCardWay, calm: boolean): number =>
  calm ? 120 : way === "left" || way === "right" ? 260 : 300;

/**
 * Whether a moving finger starts to swipe the card: sideways rather than
 * scrolling, and not from the screen's edge. React Native fills in `x0` only
 * once the gesture is claimed, so where it began is counted back from `moveX`.
 */
export function startsSwipe(gesture: {
  dx: number;
  dy: number;
  moveX: number;
  numberActiveTouches: number;
}): boolean {
  const { dx, dy, moveX, numberActiveTouches } = gesture;
  return (
    numberActiveTouches === 1 &&
    moveX - dx >= SCREEN_EDGE &&
    Math.abs(dx) > SWIPE_SLOP &&
    Math.abs(dx) > Math.abs(dy) * 1.2
  );
}

/** What a swipe that way does; null when it does nothing. */
export type SwipeSide = { label: string; icon: NativeIconName; onAnswer: () => void } | null;

function Flag(props: { side: "right" | "left"; swipe: SwipeSide; ready: boolean }) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { ready, side, swipe } = props;
  if (!swipe) return null;
  const color = ready ? c["accent-fg"] : c.fg;
  return (
    <View
      style={{
        minHeight: 36,
        maxWidth: "80%",
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 14,
        paddingRight: 18,
        paddingVertical: 6,
        borderRadius: 18,
        borderWidth: 1,
        alignSelf: side === "right" ? "flex-start" : "flex-end",
        borderColor: ready ? c.accent : c["border-strong"],
        backgroundColor: ready ? c.accent : c["surface-1"],
      }}
    >
      <Icon name={swipe.icon} size={18} color={color} />
      <Text
        numberOfLines={1}
        maxFontSizeMultiplier={1.4}
        style={{ ...fontStyle(theme, 600), flexShrink: 1, fontSize: 15, lineHeight: 20, color }}
      >
        {swipe.label}
      </Text>
    </View>
  );
}

export type DecisionCardViewProps = {
  card: DecisionCard;
  mode: CardMode;
  /** Where it goes when it leaves. */
  way: DecisionCardWay | null;
  /** Where it comes back from after an undo. */
  enter: DecisionCardWay | null;
  calm: boolean;
  /** Sideways drags answer only while the plain buttons are showing. */
  swipes: boolean;
  yes: SwipeSide;
  no: SwipeSide;
  onReady: () => void;
  choiceId: string | null;
  onPick: (choiceId: string) => void;
  onOpenPicture: OpenDecisionCardPicture;
  onPictureUrl: (fileId: string, url: string) => void;
  titleRef?: Ref<ComponentRef<typeof Text>> | undefined;
  footer: ReactNode;
};

export function DecisionCardView(props: DecisionCardViewProps) {
  const { calm, card, enter, mode, way } = props;
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const window = useWindowDimensions();
  const size = useRef({ width: window.width - 24, height: window.height * 0.7 });
  const away = (to: DecisionCardWay): { x: number; y: number; scale: number } => {
    const sideways = size.current.width * 0.6 + window.width * 0.5;
    if (to === "right") return { x: sideways, y: 0, scale: 1 };
    if (to === "left") return { x: -sideways, y: 0, scale: 1 };
    const down = size.current.height * 1.18;
    return { x: 0, y: to === "down" ? down : -down, scale: 0.94 };
  };
  const start = enter && mode === "current" && !calm ? away(enter) : { x: 0, y: 0, scale: 1 };
  const x = useSharedValue(start.x);
  const y = useSharedValue(start.y);
  const scale = useSharedValue(mode === "behind" ? 0.965 : start.scale);
  const shown = useSharedValue(calm && enter && mode === "current" ? 0 : 1);
  /** What it says is dimmed while it waits underneath. */
  const lit = useSharedValue(mode === "behind" ? 0.4 : 1);

  useEffect(() => {
    // The fade that replaces movement has to run with reduced motion on.
    const fade = { duration: 120, reduceMotion: ReduceMotion.Never };
    if (mode === "leaving") {
      if (calm || !way) {
        shown.value = withTiming(0, fade);
        return;
      }
      const to = away(way);
      const timing = { duration: leaveDuration(way, false), easing: LEAVE };
      x.value = withTiming(to.x, timing);
      y.value = withTiming(to.y, timing);
      scale.value = withTiming(to.scale, timing);
      return;
    }
    const settle = { duration: 280, easing: SETTLE };
    x.value = withTiming(0, settle);
    y.value = withTiming(0, settle);
    shown.value = withTiming(1, fade);
    scale.value = withTiming(mode === "behind" ? 0.965 : 1, { duration: 240, easing: SETTLE });
    lit.value = withTiming(mode === "behind" ? 0.4 : 1, { ...fade, duration: calm ? 120 : 200 });
    // Only when it changes place.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, way]);

  const moved = useAnimatedStyle(() => ({
    opacity: shown.value,
    transform: [
      { translateX: x.value },
      { translateY: y.value },
      { rotate: `${x.value * 0.018}deg` },
      { scale: scale.value },
    ],
  }));
  const dimmed = useAnimatedStyle(() => ({ opacity: lit.value }));
  const yesFlag = useAnimatedStyle(() => ({ opacity: flagShown(x.value) }));
  const noFlag = useAnimatedStyle(() => ({ opacity: flagShown(-x.value) }));
  const { yes, no } = props;
  const who = useAnimatedStyle(() => {
    const flagged = x.value > 0 ? yes !== null : no !== null;
    return {
      opacity: flagged ? Math.max(0, 1 - Math.abs(x.value) / DECISION_CARD_SWIPE_NAME_GONE) : 1,
    };
  }, [yes === null, no === null]);

  const [dragging, setDragging] = useState(false);
  const [ready, setReady] = useState(false);
  const latest = useRef(props);
  latest.current = props;
  const responder = useMemo(() => {
    let isReady = false;
    /**
     * How far the finger had gone past the slop when the swipe was claimed.
     * React Native counts from there, and a quick finger is well on its way by
     * then: without it the card trails behind the finger.
     */
    let ahead = 0;
    const follow = (dx: number) => {
      const side = dx > 0 ? latest.current.yes : latest.current.no;
      x.value = side ? dx : dx * RESISTANCE;
      const now = side !== null && Math.abs(dx) >= DECISION_CARD_SWIPE_ANSWERS;
      if (now === isReady) return;
      isReady = now;
      setReady(now);
      if (now) latest.current.onReady();
    };
    const back = () => {
      isReady = false;
      setReady(false);
      setDragging(false);
      x.value = withTiming(0, { duration: 280, easing: SETTLE });
    };
    return PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_event, gesture) => {
        ahead = gesture.dx - Math.sign(gesture.dx) * SWIPE_SLOP;
        return latest.current.mode === "current" && latest.current.swipes && startsSwipe(gesture);
      },
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        setDragging(true);
        follow(ahead);
      },
      onPanResponderMove: (_event, gesture) => follow(gesture.dx + ahead),
      onPanResponderRelease: (_event, gesture) => {
        const to = decisionCardSwipeAnswer(gesture.dx + ahead, gesture.vx);
        const side = to === "right" ? latest.current.yes : to === "left" ? latest.current.no : null;
        if (!side) return back();
        isReady = false;
        setDragging(false);
        side.onAnswer();
      },
      onPanResponderTerminate: back,
    });
  }, [x]);
  useEffect(() => {
    if (mode === "current") setReady(false);
  }, [mode]);

  // More text below the fold draws a line above the buttons.
  const [more, setMore] = useState(false);
  const scroll = useRef({ offset: 0, view: 0, content: 0 });
  const measure = (change: Partial<{ offset: number; view: number; content: number }>) => {
    const now = Object.assign(scroll.current, change);
    setMore(now.view > 0 && now.offset + now.view < now.content - 4);
  };

  const hidden = mode !== "current";
  const lifted = dragging || mode === "leaving";
  return (
    <Animated.View
      {...responder.panHandlers}
      pointerEvents={hidden ? "none" : "auto"}
      accessibilityElementsHidden={hidden}
      importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
      onLayout={({ nativeEvent: { layout } }) => {
        size.current = { width: layout.width, height: layout.height };
      }}
      style={[
        StyleSheet.absoluteFill,
        {
          zIndex: mode === "leaving" ? 3 : mode === "current" ? 2 : 1,
          borderRadius: 20,
          backgroundColor: c["surface-1"],
          shadowColor: "#000",
          shadowOpacity: lifted ? (theme.scheme === "dark" ? 0.5 : 0.14) : 0,
          shadowRadius: 24,
          shadowOffset: { width: 0, height: 10 },
        },
        moved,
      ]}
    >
      <View
        style={{
          flex: 1,
          overflow: "hidden",
          borderRadius: 20,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c["surface-1"],
        }}
      >
        <Animated.View style={[{ flex: 1 }, dimmed]}>
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{
              paddingHorizontal: 20,
              paddingTop: 18,
              paddingBottom: 20,
              gap: 14,
            }}
            keyboardShouldPersistTaps="handled"
            directionalLockEnabled
            alwaysBounceVertical={false}
            scrollEventThrottle={32}
            onLayout={(event) => measure({ view: event.nativeEvent.layout.height })}
            onContentSizeChange={(_width, content) => measure({ content })}
            onScroll={(event) => measure({ offset: event.nativeEvent.contentOffset.y })}
          >
            <DecisionCardBody
              card={card}
              who={
                <Animated.View style={who}>
                  <DecisionCardWho card={card} />
                </Animated.View>
              }
              choiceId={props.choiceId}
              onPick={props.onPick}
              onOpenPicture={props.onOpenPicture}
              onPictureUrl={props.onPictureUrl}
              titleRef={props.titleRef}
            />
          </ScrollView>
          <View
            style={{
              paddingTop: 12,
              paddingHorizontal: 16,
              paddingBottom: 16,
              borderTopWidth: 1,
              borderTopColor: more ? c.border : "transparent",
            }}
          >
            {props.footer}
          </View>
        </Animated.View>
        {(["right", "left"] as const).map((side) => (
          <Animated.View
            key={side}
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={[
              { position: "absolute", top: 12, left: 14, right: 14 },
              side === "right" ? yesFlag : noFlag,
            ]}
          >
            <Flag side={side} swipe={side === "right" ? yes : no} ready={ready} />
          </Animated.View>
        ))}
      </View>
    </Animated.View>
  );
}

/** Whether the person asked their phone for less movement. */
export function useCalm(): boolean {
  const [calm, setCalm] = useState(false);
  useEffect(() => {
    let live = true;
    void AccessibilityInfo.isReduceMotionEnabled().then((value) => {
      if (live) setCalm(value);
    });
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", setCalm);
    return () => {
      live = false;
      subscription.remove();
    };
  }, []);
  return calm;
}
