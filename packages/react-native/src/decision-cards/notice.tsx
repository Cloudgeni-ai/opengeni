// The lines above the deck: what the person just did, with the seconds left to
// undo it, what became of a card while they were looking, and what came.
import {
  DECISION_CARD_UNDO_MS,
  decisionCardLostWords,
  decisionCardMoveWords,
  decisionCardCouldntWords,
  decisionCardNoticeWords,
  decisionCardPriority,
  type DecisionCardLost,
  type DecisionCardNotice,
  type UnsentDecisionCardMove,
} from "@opengeni/react/decision-cards-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { DecisionCard } from "@opengeni/sdk";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Pressable,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
  type ViewStyle,
} from "react-native";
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
import {
  DecisionActions,
  DecisionButton,
  DecisionCard as NoticeCard,
} from "../timeline/decision-card";
import { Icon } from "../timeline/icon";
import { BAR_MAX_FONT_SCALE, fontStyle, useNativeTimelineTheme } from "../timeline/theme";
import type { ToolReviewUnsent } from "@opengeni/react/approval-review-model";
import { UnsentNotice } from "../timeline/decisions/unsent-reviews";
import { useOnceItStood } from "./in-place";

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

/** From this screen width, for text of the usual size, "Copy my words" and an answer fit beside another button. */
const BESIDE_FROM = 350;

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
  const onceItStood = useOnceItStood();
  const c = useNativeTimelineTheme().colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("decisionCards.close")}
      onPress={onceItStood(onClose)}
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
  /**
   * Take back what an agent answered for the person; rejects when it couldn't.
   * Another line, or none, stands here once it was; the same one if they chose not to.
   */
  onTakeBack: (card: DecisionCard) => Promise<void>;
  /** Taking it back was tried elsewhere and failed: why, in words. */
  couldnt?: string | undefined;
}) {
  const t = useOpenGeniText();
  const onceItStood = useOnceItStood();
  const theme = useNativeTimelineTheme();
  const [taking, setTaking] = useState(false);
  const [failed, setFailed] = useState(props.couldnt ?? "");
  const forYou = props.notice.kind === "answered_for_you";
  // The person didn't answer it, and another card is on screen by now. On the
  // narrowest phones the answer needs both lines.
  const { width } = useWindowDimensions();
  const title = forYou && !failed && width >= BESIDE_FROM ? props.notice.card.title : "";
  const words = failed || decisionCardNoticeWords(props.notice, t);
  const { onClose } = props;
  useEffect(() => {
    // Long enough to read; a refused answer stays until it is put away.
    if (props.notice.kind === "refused" || taking || failed) return;
    const timer = setTimeout(onClose, 3_200 + (title.length + words.length) * 45);
    return () => clearTimeout(timer);
  }, [failed, onClose, props.notice.kind, taking, title, words]);
  const takeBack = () => {
    setTaking(true);
    props.onTakeBack(props.notice.card).then(
      () => setTaking(false),
      (error: unknown) => {
        setTaking(false);
        setFailed(decisionCardCouldntWords("take_back", error, t));
      },
    );
  };
  return (
    <View style={{ ...lineStyle(theme), paddingLeft: 12 }}>
      <View style={{ flex: 1 }}>
        {title ? (
          <Text
            numberOfLines={1}
            maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
            style={{
              ...fontStyle(theme),
              fontSize: 12,
              lineHeight: 16,
              color: theme.colors["fg-muted"],
            }}
          >
            {title}
          </Text>
        ) : null}
        <Text
          numberOfLines={title ? 1 : 2}
          maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
          style={{
            ...fontStyle(theme),
            fontSize: 14,
            lineHeight: 19,
            color: theme.colors.fg,
          }}
        >
          {words}
        </Text>
      </View>
      {forYou ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: taking }}
          disabled={taking}
          onPress={onceItStood(takeBack)}
          style={({ pressed }) => ({
            height: 44,
            justifyContent: "center",
            paddingHorizontal: 10,
            borderRadius: 10,
            backgroundColor: pressed ? theme.colors["surface-2"] : "transparent",
            opacity: taking ? 0.5 : 1,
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

/**
 * The same as {@link LostAnswer} in a line, while the person writes on that
 * very card: their words are in the field.
 */
export function LostLine(props: { lost: DecisionCardLost; onClose: () => void }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const words = {
    ...fontStyle(theme),
    flex: 1,
    fontSize: 14,
    lineHeight: 19,
    color: theme.colors.fg,
  };
  return (
    <View style={{ ...lineStyle(theme), paddingLeft: 12 }}>
      <Text numberOfLines={2} maxFontSizeMultiplier={BAR_MAX_FONT_SCALE} style={words}>
        <Text style={fontStyle(theme, 500)}>{t("decisionCards.lostTitle")}.</Text>{" "}
        {decisionCardLostWords(props.lost, t).instead}
      </Text>
      <Close onClose={props.onClose} />
    </View>
  );
}

/** How long "Copied" stands on the button. */
const COPIED_MS = 1_600;

/**
 * An answer that didn't count: what it was about, what the person gave, what
 * happened instead, and their own words to copy. It looks as the notice about
 * a person's own version of an email, and stays until they put it away.
 */
export function LostAnswer(props: {
  lost: DecisionCardLost;
  onDismiss: () => void;
  /** Puts text on the clipboard; without it there is nothing to copy with. */
  onCopy?: ((text: string) => void) | undefined;
}) {
  const { lost, onCopy, onDismiss } = props;
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { fontScale, width } = useWindowDimensions();
  const { did, instead, words } = decisionCardLostWords(lost, t);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const line = { ...fontStyle(theme), fontSize: 14, lineHeight: 20, color: c.fg };
  // One above the other, their words come before what puts them away.
  const onceItStood = useOnceItStood();
  const beside = width >= BESIDE_FROM * Math.max(1, fontScale);
  const dismiss = (
    <DecisionButton label={t("decisionCards.closeNotice")} onPress={onceItStood(onDismiss)} />
  );
  const copy =
    words && onCopy ? (
      <DecisionButton
        label={t(copied ? "copyButton.copied" : "decisionCards.copyWords")}
        onPress={() => {
          onCopy(words);
          setCopied(true);
        }}
      />
    ) : undefined;
  return (
    <NoticeCard settled accessibilityLabel={t("decisionCards.lostTitle")}>
      <View style={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: 14 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="message-circle-x" size={14} color={c["fg-muted"]} />
          <Text
            numberOfLines={1}
            style={{
              ...fontStyle(theme, 500),
              flex: 1,
              fontSize: 12,
              lineHeight: 20,
              color: c["fg-muted"],
            }}
          >
            {lost.asked.title}
          </Text>
        </View>
        <Text
          accessibilityRole="header"
          style={{
            ...fontStyle(theme, 600),
            marginTop: 2,
            fontSize: 16,
            lineHeight: 22,
            color: c.fg,
          }}
        >
          {t("decisionCards.lostTitle")}
        </Text>
        <Text style={{ ...line, marginTop: 4 }}>{instead}</Text>
        {did ? (
          <Text style={{ ...line, marginTop: 4, color: c["fg-muted"] }}>
            {t("decisionCards.youWhat", { what: did })}
          </Text>
        ) : null}
        {words ? (
          <ScrollView
            nestedScrollEnabled
            style={{
              flexGrow: 0,
              maxHeight: 130,
              marginTop: 8,
              paddingLeft: 12,
              borderLeftWidth: 2,
              borderLeftColor: c["border-strong"],
            }}
          >
            <Text selectable style={line}>
              {words}
            </Text>
          </ScrollView>
        ) : null}
        <DecisionActions
          pair={beside}
          style={{ marginTop: 12 }}
          primary={beside ? dismiss : (copy ?? dismiss)}
          secondary={beside ? copy : copy && dismiss}
        />
      </View>
    </NoticeCard>
  );
}

/** The person's own version of an email wasn't sent, as its chat says it. */
export function UnsentEmail(props: {
  entry: ToolReviewUnsent;
  onDismiss: () => void;
  onCopy?: ((text: string) => void) | undefined;
}) {
  const onceItStood = useOnceItStood();
  return (
    <UnsentNotice
      entry={props.entry}
      onCopy={props.onCopy}
      onDismiss={onceItStood(props.onDismiss)}
    />
  );
}

/** Something pressing that came while the person read another card. It stays until it is seen or closed. */
export function NewsLine(props: { card: DecisionCard; onShow: () => void; onClose: () => void }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const onceItStood = useOnceItStood();
  const now = decisionCardPriority(props.card) === 5;
  const came = t(now ? "decisionCards.newsNow" : "decisionCards.newsToday");
  const title = { ...fontStyle(theme, 500), fontSize: 14, lineHeight: 19, color: c.fg };
  return (
    <View style={lineStyle(theme)}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${came}: ${props.card.title}. ${t("decisionCards.open")}`}
        onPress={onceItStood(props.onShow)}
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
export function LineSlot({
  children,
  tall = false,
  onHeight,
}: {
  children: ReactNode;
  tall?: boolean;
  /** How much room it takes once it is open. */
  onHeight?: ((height: number) => void) | undefined;
}) {
  const kept = useRef<ReactNode>(null);
  const on = Boolean(children);
  if (on) kept.current = children;
  const open = useSharedValue(on ? 1 : 0);
  /** How high what stands in it is: a line, or as much as it needs. */
  const high = useSharedValue(tall ? 0 : LINE_HEIGHT + LINE_GAP);
  useEffect(() => {
    open.value = withTiming(on ? 1 : 0, {
      duration: 220,
      easing: Easing.bezier(0.22, 1, 0.36, 1),
    });
  }, [on, open]);
  const slot = useAnimatedStyle(() => ({
    height: open.value * high.value,
    opacity: open.value,
  }));
  return (
    <Animated.View
      accessibilityElementsHidden={!on}
      importantForAccessibility={on ? "auto" : "no-hide-descendants"}
      pointerEvents={on ? "auto" : "none"}
      style={[{ overflow: "hidden" }, slot]}
    >
      {tall ? (
        <View
          onLayout={({ nativeEvent: { layout } }) => {
            high.value = layout.height;
            onHeight?.(layout.height);
          }}
          style={{ position: "absolute", top: 0, right: 0, left: 0, paddingBottom: LINE_GAP }}
        >
          {kept.current}
        </View>
      ) : (
        kept.current
      )}
    </Animated.View>
  );
}
