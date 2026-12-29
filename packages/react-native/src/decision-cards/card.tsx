// One card of the deck: on top, waiting underneath, or on its way out. It
// follows the finger sideways, says what letting go will do, and leaves the
// way it was answered. The drag and all that moves with it run on the UI
// thread, so a card never trails the finger while the app is busy.
import {
  DECISION_CARD_SWIPE_ANSWER_SHOWN,
  DECISION_CARD_SWIPE_ANSWERS,
  DECISION_CARD_SWIPE_NAME_GONE,
  decisionCardSwipeAnswer,
  finishDecisionCardDraft,
  useDecisionCardDraftEditing,
  type DecisionCardFill,
  type DecisionCardFilled,
  type DecisionCardWay,
} from "@opengeni/react/decision-cards-model";
import { answeredOnCard, type RequestMove } from "@opengeni/react/decision-card-open-request";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { DecisionCard } from "@opengeni/sdk";
import {
  useCallback,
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
  Keyboard,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  Easing,
  measure,
  ReduceMotion,
  runOnJS,
  useAnimatedRef,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { CardButton } from "../timeline/card-button";
import { CaretScrollProvider, offsetShowingLine } from "../timeline/decisions/caret-in-view";
import { Icon, type NativeIconName } from "../timeline/icon";
import { MoreBelowLine, useMoreBelow } from "../timeline/more-below";
import { fontStyle, useNativeTimelineTheme } from "../timeline/theme";
import {
  DecisionCardBody,
  DecisionCardTop,
  DecisionCardWho,
  type DecisionCardHold,
  type OpenDecisionCardPicture,
  useDecisionCardHost,
} from "./body";
import { useCaretInView } from "./caret";
import { useChoicesSeen } from "./choices-seen";
import { InPlace, InPlaceProvider, useStandsStill } from "./in-place";
import { DecisionCardPriorityButton } from "./priority";
import { DecisionCardRequest } from "./request";

export type CardMode = "current" | "behind" | "leaving";

/**
 * Drags from the screen's edge belong to the app's own menu. The cards sit 12
 * from the edge, so this much of the card's side doesn't start a swipe.
 */
const EDGE_ON_CARD = 12;
/** How far a finger moves before it counts as a swipe rather than a press. */
const SWIPE_SLOP = 10;
/** How far it may go up or down before that; then it scrolls. */
const SCROLL_SLOP = 12;
/** Above and below what the card says. */
const TOP = 18;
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

/** The card leaves at the speed it was let go with, in points per ms. */
function flight(distance: number, speed: number) {
  "worklet";
  // A slow hand sets it in motion; a flick is already moving.
  if (Math.abs(speed) < 0.4) return { duration: 260, easing: LEAVE };
  // What slows down evenly covers its way at half the speed it starts with.
  const duration = Math.min(260, Math.max(140, (2 * Math.abs(distance)) / Math.abs(speed)));
  return { duration, easing: Easing.out(Easing.quad) };
}

/** What a swipe that way does; null when it does nothing. */
export type SwipeSide = {
  label: string;
  icon: NativeIconName;
  /** `card` as it was when the finger took hold of it; false when it answers nothing. */
  onAnswer: (card: DecisionCard) => boolean;
} | null;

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
  /** The notice it was moved down for: it counts as having just come up. */
  below: string | null;
  /** Its text scrolls once all of it is on screen; until then a drag brings it up. */
  scrolls: boolean;
  /** Where it goes when it leaves. */
  way: DecisionCardWay | null;
  /** Where it comes back from after an undo. */
  enter: DecisionCardWay | null;
  calm: boolean;
  /** Sideways drags answer only while the plain buttons are showing. */
  swipes: boolean;
  yes: SwipeSide;
  no: SwipeSide;
  /** Brings all of the card on screen. */
  onReach: () => void;
  onReady: () => void;
  /** The finger moves the card, which ends the press under it; false when it goes back. */
  onSwiping: (on: boolean) => void;
  choiceId: string | null;
  onPick: (choiceId: string) => void;
  /** What the controls in its own HTML say; null until that is drawn. */
  fill: DecisionCardFill | null;
  onFill: (filled: DecisionCardFilled | null) => void;
  onOpenPicture: OpenDecisionCardPicture;
  /** Where a screen reader goes when the card comes up. */
  titleRef?: Ref<ComponentRef<typeof Text>> | undefined;
  /** Answers a question or an approval; resolves once its chat has the answer. */
  onRequestMove: (move: RequestMove) => Promise<void | false>;
  /** Taken back this many times: its form starts over, with what was typed. */
  attempt: number;
  /** The footer shows something other than the card's buttons. */
  panelOpen: boolean;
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
  /** 1 while it is held or leaving: it casts a shadow then. */
  const lift = useSharedValue(0);
  /** How far sideways a card goes to be gone. */
  const gone = useSharedValue(away("right").x);
  /** The finger already sent it on its way. */
  const swiped = useRef(false);

  useEffect(() => {
    // The fade that replaces movement has to run with reduced motion on.
    const fade = { duration: 120, reduceMotion: ReduceMotion.Never };
    if (mode === "leaving") {
      if (calm || !way) {
        shown.value = withTiming(0, fade);
        return;
      }
      if (swiped.current) {
        swiped.current = false;
        return;
      }
      lift.value = 1;
      const to = away(way);
      const timing = { duration: leaveDuration(way, false), easing: LEAVE };
      x.value = withTiming(to.x, timing);
      y.value = withTiming(to.y, timing);
      scale.value = withTiming(to.scale, timing);
      return;
    }
    const settle = { duration: 280, easing: SETTLE };
    swiped.current = false;
    x.value = withTiming(0, settle);
    y.value = withTiming(0, settle);
    lift.value = withTiming(0, settle);
    shown.value = withTiming(1, fade);
    scale.value = withTiming(mode === "behind" ? 0.965 : 1, { duration: 240, easing: SETTLE });
    lit.value = withTiming(mode === "behind" ? 0.4 : 1, { ...fade, duration: calm ? 120 : 200 });
    // Only when it changes place.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, way]);

  const shadow = theme.scheme === "dark" ? 0.5 : 0.14;
  const moved = useAnimatedStyle(
    () => ({
      opacity: shown.value,
      shadowOpacity: lift.value * shadow,
      transform: [
        { translateX: x.value },
        { translateY: y.value },
        { rotate: `${x.value * 0.018}deg` },
        { scale: scale.value },
      ],
    }),
    [shadow],
  );
  const dimmed = useAnimatedStyle(() => ({ opacity: lit.value }));
  const yesFlag = useAnimatedStyle(() => ({ opacity: flagShown(x.value) }));
  const noFlag = useAnimatedStyle(() => ({ opacity: flagShown(-x.value) }));
  const { no } = props;
  const [room, setRoom] = useState<number | null>(null);
  const choices = useChoicesSeen({
    card,
    choiceId: props.choiceId,
    // Nothing under the agent's own page shows before that page has its room. What the
    // person set in it is known sooner: it is kept from the last time.
    whole: mode === "current" && props.scrolls && !(card.html && room !== card.revision),
    from: TOP,
    calm,
  });
  /** A swipe to the right brings up the choices until the one it would send has been there. */
  const shows = props.swipes && choices.first !== null;
  const yes = shows ? null : props.yes;
  const who = useAnimatedStyle(() => {
    const flagged = x.value > 0 ? yes !== null : no !== null;
    return {
      opacity: flagged ? Math.max(0, 1 - Math.abs(x.value) / DECISION_CARD_SWIPE_NAME_GONE) : 1,
    };
  }, [yes === null, no === null]);

  const [ready, setReady] = useState(false);
  const latest = useRef(props);
  latest.current = props;
  const first = useRef(choices.first);
  first.current = choices.first;
  const setAnswers = useCallback((now: boolean) => {
    setReady(now);
    if (now) latest.current.onReady();
  }, []);
  /** The version the finger took hold of; the agent may change the card under it. */
  const dragged = useRef(props.card);
  const hold = useCallback(() => {
    dragged.current = latest.current.card;
    latest.current.onSwiping(true);
  }, []);
  const letGo = useCallback(() => latest.current.onSwiping(false), []);
  const showChoices = useCallback(() => {
    if (!latest.current.scrolls) latest.current.onReach();
    first.current?.();
  }, []);
  const answer = useCallback((to: "right" | "left", inFlight: boolean) => {
    const side = to === "right" ? latest.current.yes : latest.current.no;
    swiped.current = inFlight;
    if (side && latest.current.mode === "current" && side.onAnswer(dragged.current)) return;
    // Answered or changed in the meantime: the card takes its place again.
    latest.current.onSwiping(false);
    swiped.current = false;
    setReady(false);
    x.value = withTiming(0, { duration: 280, easing: SETTLE });
    lift.value = withTiming(0, { duration: 280, easing: SETTLE });
    // The shared values never change.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (mode === "current") setReady(false);
  }, [mode]);

  /** Whether a press counts now, and whether the swipe going on began when it did. */
  const still = useStandsStill(
    mode === "current",
    `${card.revision}:${card.request?.round ?? 0}:${props.below ?? ""}:${choices.shown}`,
  );
  const takes = useSharedValue(false);
  const counts = useSharedValue(false);
  useEffect(() => {
    takes.value = still;
  }, [still, takes]);

  /** Where the finger came down, which way it went, and where the card was. */
  const from = useSharedValue(0);
  const heading = useSharedValue(0);
  const held = useSharedValue(0);
  const answers = useSharedValue(false);
  /** They write in its draft: a finger there moves the caret, not the card. */
  const { subjectId } = useDecisionCardHost();
  const editing = useDecisionCardDraftEditing(mode === "current" ? card : null, subjectId);
  const live = mode === "current" && props.swipes && !editing;
  /** The controls in its own HTML that a finger works by moving, and where that HTML is. */
  const holds = useSharedValue<readonly DecisionCardHold[]>([]);
  const frame = useAnimatedRef<View>();
  const drawn = card.html !== null && card.html !== undefined;
  const right = yes !== null;
  const left = no !== null;
  const pan = useMemo(() => {
    const settle = () => {
      "worklet";
      x.value = withTiming(0, { duration: 280, easing: SETTLE });
      lift.value = withTiming(0, { duration: 280, easing: SETTLE });
    };
    const offset = (absoluteX: number) => {
      "worklet";
      return held.value + absoluteX - from.value - heading.value * SWIPE_SLOP;
    };
    const gesture = Gesture.Pan();
    if (drawn) {
      gesture.onTouchesDown((event, manager) => {
        "worklet";
        const touch = event.allTouches[0];
        if (!touch || holds.value.length === 0) return;
        const at = measure(frame);
        if (!at) return;
        const across = touch.absoluteX - at.pageX;
        const down = touch.absoluteY - at.pageY;
        const onControl = holds.value.some(
          (area) => across >= area[0] && down >= area[1] && across <= area[2] && down <= area[3],
        );
        if (onControl) manager.fail();
      });
    }
    return gesture
      .enabled(live)
      .maxPointers(1)
      .hitSlop({ left: -EDGE_ON_CARD })
      .activeOffsetX([-SWIPE_SLOP, SWIPE_SLOP])
      .failOffsetY([-SCROLL_SLOP, SCROLL_SLOP])
      .onBegin((event) => {
        "worklet";
        from.value = event.absoluteX;
        counts.value = takes.value;
      })
      .onStart((event) => {
        "worklet";
        if (!counts.value) return;
        // Counted from where the finger came down: a quick one is well on its
        // way before this is a swipe, and the card would trail behind it.
        heading.value = event.absoluteX < from.value ? -1 : 1;
        held.value = x.value;
        lift.value = withTiming(1, { duration: 120 });
        runOnJS(hold)();
      })
      .onUpdate((event) => {
        "worklet";
        if (!counts.value) return;
        const dx = offset(event.absoluteX);
        const leads = dx > 0 ? right : left;
        x.value = leads ? dx : dx * RESISTANCE;
        const now = leads && Math.abs(dx) >= DECISION_CARD_SWIPE_ANSWERS;
        if (now === answers.value) return;
        answers.value = now;
        runOnJS(setAnswers)(now);
      })
      .onEnd((event, finished) => {
        "worklet";
        if (!counts.value) return;
        const speed = event.velocityX / 1000;
        const dx = offset(event.absoluteX);
        const to = finished ? decisionCardSwipeAnswer(dx, speed) : null;
        const leads = to === "right" ? right : left;
        if (answers.value) {
          answers.value = false;
          if (!to || !leads) runOnJS(setAnswers)(false);
        }
        if (shows && to === "right") runOnJS(showChoices)();
        if (!to || !leads) {
          runOnJS(letGo)();
          return settle();
        }
        if (!calm) {
          const end = to === "right" ? gone.value : -gone.value;
          x.value = withTiming(end, flight(end - x.value, speed));
        }
        runOnJS(answer)(to, !calm);
      });
    // The shared values never change.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [answer, calm, drawn, hold, left, letGo, live, right, setAnswers, showChoices, shows]);

  // More text below the fold draws a line above the buttons, which says so.
  const { more, line, next, onContentSizeChange, onLayout, onScroll } = useMoreBelow(
    `${card.id}:${card.revision}`,
  );
  const [viewHeight, setViewHeight] = useState(0);
  const asks = answeredOnCard(card);
  // While an answer is typed, its field and its own buttons need all the room there is.
  const { scrolled, writing, follow, onCaret } = useCaretInView(frame, choices.scroller, calm);
  const keyboard = useKeyboardUp() && !props.panelOpen;
  const typing = keyboard && (asks || writing);
  /** The same for its draft, which is closed with a button in their place. */
  const drafting = keyboard && editing && !typing;
  const t = useOpenGeniText();
  /** What the caret of a field in the card is measured from. */
  const page = useRef<ComponentRef<typeof View>>(null);
  const [shownHeight, setShownHeight] = useState(0);
  const reveal = useCallback(
    (node: ComponentRef<typeof View> | null, last: { height: number; below: number }) => {
      if (!node || !page.current) return;
      node.measureLayout(page.current, (_x, above, _width, height) => {
        const bottom = TOP + above + height - last.below;
        const to = offsetShowingLine({
          top: bottom - last.height,
          bottom,
          offset: scrolled.current,
          frame: shownHeight,
        });
        if (to !== null) choices.scroller.current?.scrollTo({ y: to, animated: !calm });
      });
    },
    [calm, choices.scroller, scrolled, shownHeight],
  );

  // What stands under the agent's own page has no place yet.
  const tells = line && !typing && !drafting && !(card.html && room !== card.revision);

  const hidden = mode !== "current";
  const top = (
    <Animated.View style={who}>
      <DecisionCardTop>
        <DecisionCardWho card={card} ref={asks ? props.titleRef : undefined} />
        <DecisionCardPriorityButton card={card} />
      </DecisionCardTop>
    </Animated.View>
  );
  return (
    <GestureDetector gesture={pan}>
      <Animated.View
        pointerEvents={hidden ? "none" : "auto"}
        accessibilityElementsHidden={hidden}
        importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
        onLayout={({ nativeEvent: { layout } }) => {
          size.current = { width: layout.width, height: layout.height };
          gone.value = away("right").x;
        }}
        style={[
          StyleSheet.absoluteFill,
          {
            zIndex: mode === "leaving" ? 3 : mode === "current" ? 2 : 1,
            borderRadius: 20,
            backgroundColor: c["surface-1"],
            shadowColor: "#000",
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
          <InPlaceProvider still={still}>
            <Animated.View style={[{ flex: 1 }, dimmed]}>
              {asks ? (
                <>
                  <InPlace style={{ paddingHorizontal: 20, paddingTop: 18, paddingBottom: 8 }}>
                    {top}
                  </InPlace>
                  <DecisionCardRequest
                    card={card}
                    attempt={props.attempt}
                    hidesActions={props.panelOpen}
                    early={!still}
                    scrolls={props.scrolls}
                    onMove={props.onRequestMove}
                  />
                </>
              ) : (
                <View style={{ flex: 1 }} onLayout={onLayout}>
                  <ScrollView
                    ref={choices.scroller}
                    style={{ flex: 1 }}
                    contentContainerStyle={{
                      paddingHorizontal: 20,
                      paddingTop: TOP,
                      paddingBottom: 20,
                    }}
                    keyboardShouldPersistTaps="handled"
                    directionalLockEnabled
                    nestedScrollEnabled
                    scrollEnabled={props.scrolls}
                    alwaysBounceVertical={false}
                    scrollEventThrottle={32}
                    onLayout={(event) => {
                      const { height } = event.nativeEvent.layout;
                      // The tallest it has been: the keyboard shouldn't make pictures jump.
                      setViewHeight((before) => Math.max(before, height));
                      setShownHeight(height);
                      choices.onView(height);
                      follow();
                    }}
                    onContentSizeChange={(width, height) => {
                      onContentSizeChange(width, height);
                      follow();
                    }}
                    onScroll={(event) => {
                      scrolled.current = event.nativeEvent.contentOffset.y;
                      onScroll(event);
                      choices.onOffset(event.nativeEvent.contentOffset.y);
                    }}
                  >
                    <InPlace>
                      <View ref={page} collapsable={false} style={{ gap: 14 }}>
                        <CaretScrollProvider frame={shownHeight} reveal={reveal}>
                          <DecisionCardBody
                            card={card}
                            who={top}
                            viewHeight={viewHeight}
                            choiceId={props.choiceId}
                            onPick={props.onPick}
                            fill={props.fill}
                            onFill={props.onFill}
                            onRoom={setRoom}
                            onHolds={(now) => {
                              holds.value = now;
                            }}
                            onCaret={onCaret}
                            frameRef={frame}
                            onOpenPicture={props.onOpenPicture}
                            laidOut={choices.laidOut}
                            titleRef={props.titleRef}
                          />
                        </CaretScrollProvider>
                      </View>
                    </InPlace>
                  </ScrollView>
                  {tells ? (
                    <InPlace>
                      <MoreBelowLine
                        choices={choices.below}
                        onPress={() =>
                          choices.scroller.current?.scrollTo({ y: next(), animated: !calm })
                        }
                      />
                    </InPlace>
                  ) : null}
                </View>
              )}
              {typing ? (
                <View style={{ height: 16 }} />
              ) : (
                <InPlace
                  style={{
                    // Right under the buttons of a question or an approval.
                    paddingTop: asks && !props.panelOpen ? 10 : 12,
                    paddingHorizontal: 16,
                    paddingBottom: 16,
                    borderTopWidth: 1,
                    borderTopColor: more && !tells && !asks ? c.border : "transparent",
                  }}
                >
                  {drafting ? (
                    <CardButton
                      label={t("toolActionReview.edit.done")}
                      icon="check"
                      onPress={() => {
                        Keyboard.dismiss();
                        finishDecisionCardDraft(card, subjectId);
                      }}
                    />
                  ) : (
                    props.footer
                  )}
                </InPlace>
              )}
            </Animated.View>
          </InPlaceProvider>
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
    </GestureDetector>
  );
}

/** Whether the keyboard is up, or on its way. */
export function useKeyboardUp(): boolean {
  const [up, setUp] = useState(false);
  useEffect(() => {
    // Android only tells when it is done.
    const [show, hide] =
      Platform.OS === "ios"
        ? (["keyboardWillShow", "keyboardWillHide"] as const)
        : (["keyboardDidShow", "keyboardDidHide"] as const);
    const subscriptions = [
      Keyboard.addListener(show, () => setUp(true)),
      Keyboard.addListener(hide, () => setUp(false)),
    ];
    return () => subscriptions.forEach((each) => each.remove());
  }, []);
  return up;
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
