// What the person does with a card, under its text: the buttons, when it
// should come back, and a written or spoken answer. The later and speak panels
// replace the buttons in place, so the card stays in view.
import {
  decisionCardAwayDay,
  decisionCardAwayOptions,
  decisionCardDismissible,
  decisionCardMonth,
  decisionCardLeansNo,
  decisionCardNo,
  decisionCardTime,
  decisionCardHeldBack,
  decisionCardYes,
  type DecisionCardAwayOption,
  type DecisionCardFill,
  type DecisionCardMove,
} from "@opengeni/react/decision-cards-model";
import {
  answeredOnCard,
  isRequestCard,
  questionMove,
  requestWordsMove,
  useOpenRequest,
} from "@opengeni/react/decision-card-open-request";
import { useOpenGeniText } from "@opengeni/react/messages";
import { humanInputAgentMayDecide } from "@opengeni/react/timeline-model";
import type { DecisionCard } from "@opengeni/sdk";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  BackHandler,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type ViewStyle,
} from "react-native";
import { textScale } from "../text-scale";
import { CardButton } from "../timeline/card-button";
import { Icon, type NativeIconName } from "../timeline/icon";
import {
  CARD_CONTROL_MAX_FONT_SCALE,
  fontStyle,
  useNativeTimelineTheme,
  useTextFieldSelectionColors,
} from "../timeline/theme";
import type { NativeVoiceInput } from "../voice-input";
import { useDecisionCardHost } from "./body";
import { useInPlace } from "./in-place";
import { useSlow } from "./slow";

/** A filled control's edge: in the dark theme its fill alone barely shows on a card. */
function tileEdge(theme: ReturnType<typeof useNativeTimelineTheme>): ViewStyle {
  return {
    borderWidth: 1,
    borderColor: theme.scheme === "dark" ? theme.colors.border : "transparent",
  };
}

/** Dictation for the card on screen. */
export type DecisionCardVoice = Omit<NativeVoiceInput, "stop"> & {
  /** Stop, write it down and send it. */
  send: () => void;
};

export type DecisionCardPanel = "none" | "write" | "speak" | "later";

function RoundButton(props: {
  icon: NativeIconName;
  label: string;
  onPress: () => void;
  disabled?: boolean | undefined;
}) {
  const c = useNativeTimelineTheme().colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      onPress={props.onPress}
      hitSlop={6}
      style={({ pressed }) => ({
        width: 36,
        height: 36,
        borderRadius: 18,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
        borderColor: c["primary-border"],
        backgroundColor: c.primary,
        opacity: props.disabled ? 0.4 : pressed ? 0.8 : 1,
      })}
    >
      <Icon name={props.icon} size={18} color={c["primary-fg"]} />
    </Pressable>
  );
}

const BackCloses = createContext(false);

/** While `closes`, Android's Back does this instead of leaving the screen. */
export function useAndroidBack(closes: boolean, onBack: () => void) {
  const latest = useRef(onBack);
  latest.current = onBack;
  useEffect(() => {
    if (!closes || Platform.OS !== "android") return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      latest.current();
      return true;
    });
    return () => back.remove();
  }, [closes]);
}

/** Android's Back closes what is open on the card before it leaves the screen. */
const useBack = (onBack: () => void) => useAndroidBack(useContext(BackCloses), onBack);

/** A recording that couldn't be written down comes up again, to try again or throw away. */
function startSpeaking(voice: DecisionCardVoice) {
  if (voice.status !== "error") voice.start();
}

function PanelHead(props: {
  title: string;
  onClose: () => void;
  /** Closing throws away what is written, and says so. */
  discards?: boolean | undefined;
}) {
  const { discards = false, onClose, title } = props;
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  // What is written is only thrown away by its own button.
  useBack(discards ? () => Keyboard.dismiss() : onClose);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <Text
        accessibilityRole="header"
        maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
        style={{
          ...fontStyle(theme, 600),
          flex: 1,
          fontSize: 16,
          lineHeight: 24,
          color: theme.colors.fg,
        }}
      >
        {title}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t(discards ? "decisionCards.discardRecording" : "decisionCards.close")}
        onPress={onClose}
        style={{
          minWidth: 44,
          height: 44,
          marginVertical: -8,
          marginRight: discards ? 0 : -12,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {discards ? (
          <Text
            maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
            style={{
              ...fontStyle(theme, 500),
              fontSize: 15,
              lineHeight: 20,
              color: theme.colors["fg-muted"],
            }}
          >
            {t("decisionCards.discardRecording")}
          </Text>
        ) : (
          <Icon name="x" size={18} color={theme.colors["fg-muted"]} />
        )}
      </Pressable>
    </View>
  );
}

export type DecisionCardFooterProps = {
  card: DecisionCard;
  /** The choice picked on the card, when it has choices. */
  choiceId: string | null;
  /** What the controls in its own HTML say; null until that is drawn. */
  fill: DecisionCardFill | null;
  panel: DecisionCardPanel;
  onPanel: (panel: DecisionCardPanel) => void;
  /** Android's Back closes the open panel. */
  backCloses?: boolean | undefined;
  onMove: (move: DecisionCardMove) => void;
  /** Leaves what the agent chose; set while that answer is being changed. */
  onLeave?: (() => void) | undefined;
  /** The person opened the panel, so the keyboard comes up. */
  focusPanel: boolean;
  /** What is written on this card and not sent. */
  text: string;
  onText: (text: string) => void;
  /** Speaking an answer; absent where the deployment can't transcribe. */
  voice?: DecisionCardVoice | undefined;
};

export function DecisionCardFooter(props: DecisionCardFooterProps) {
  const { onMove } = props;
  const inPlace = useInPlace();
  return (
    <BackCloses.Provider value={props.backCloses ?? false}>
      <Panel {...props} onMove={(move) => (inPlace ? onMove(move) : undefined)} />
    </BackCloses.Provider>
  );
}

function Panel(props: DecisionCardFooterProps) {
  switch (props.panel) {
    case "later":
      return <LaterPanel {...props} />;
    case "write":
      return <WritePanel {...props} />;
    case "speak":
      return props.voice ? (
        <SpeakPanel {...props} voice={props.voice} />
      ) : (
        <WritePanel {...props} />
      );
    case "none":
      if (answeredOnCard(props.card)) return <RequestButtons {...props} />;
      return isRequestCard(props.card) ? <InChat {...props} /> : <Buttons {...props} />;
  }
}

/** Characters of a label that fit on one line of a half-width button. */
const HALF_FITS = 16;

function LaterButton({ onPanel }: Pick<DecisionCardFooterProps, "onPanel">) {
  const t = useOpenGeniText();
  return (
    <CardButton icon="clock-3" label={t("decisionCards.later")} onPress={() => onPanel("later")} />
  );
}

/** Closes the card without an answer, where that is one of the ways out. */
function DismissButton({ card, onMove }: Pick<DecisionCardFooterProps, "card" | "onMove">) {
  const t = useOpenGeniText();
  if (!decisionCardDismissible(card)) return null;
  return (
    <CardButton label={t("decisionCards.dismiss")} onPress={() => onMove({ kind: "dismiss" })} />
  );
}

/** What the person's own words are for on this card. */
function wordsLabel(card: DecisionCard, t: ReturnType<typeof useOpenGeniText>): string {
  return t(
    card.request?.kind === "approval"
      ? "decisionCards.sayWhatToChange"
      : card.wordsOnly
        ? "decisionCards.yourAnswer"
        : "decisionCards.sayWhatYouWant",
  );
}

/** Opens the field for the person's own words, or the microphone. */
function WordsPill(
  props: Pick<DecisionCardFooterProps, "onPanel" | "voice"> & { label: string; begun?: string },
) {
  const { begun, label, onPanel, voice } = props;
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <View
      style={{
        flexGrow: 1,
        flexBasis: 150,
        flexDirection: "row",
        alignItems: "center",
        paddingRight: 6,
        borderRadius: 24,
        backgroundColor: c["surface-2"],
        ...tileEdge(theme),
      }}
    >
      {/* Beside the microphone, not around it: a screen reader reaches both. */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityValue={begun ? { text: begun } : undefined}
        onPress={() => onPanel("write")}
        style={({ pressed }) => ({
          flex: 1,
          minHeight: 48,
          justifyContent: "center",
          paddingLeft: 18,
          paddingRight: 8,
          opacity: pressed ? 0.6 : 1,
        })}
      >
        {/* Words begun and not sent stay in sight, so nobody thinks they are gone. */}
        <Text
          numberOfLines={begun ? 1 : undefined}
          maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
          style={{
            ...fontStyle(theme),
            paddingVertical: 6,
            fontSize: 15,
            lineHeight: 20,
            color: begun ? c.fg : c["fg-muted"],
          }}
        >
          {begun || label}
        </Text>
      </Pressable>
      {voice?.available ? (
        <RoundButton
          icon="mic"
          label={t("decisionCards.speak")}
          onPress={() => {
            onPanel("speak");
            startSpeaking(voice);
          }}
        />
      ) : null}
    </View>
  );
}

const LINE: ViewStyle = { flexDirection: "row", flexWrap: "wrap", gap: 10 };

/** Under a question's or an approval's own buttons: what isn't an answer to it. */
function RequestButtons({ card, onMove, onPanel, voice }: DecisionCardFooterProps) {
  const t = useOpenGeniText();
  const { client } = useDecisionCardHost();
  const { request } = useOpenRequest(client, card);
  const open = request?.state === "open" ? request.open : null;
  const question = open?.kind === "question" ? open.request : null;
  const pass = (label: string, response: Parameters<typeof questionMove>[1]) => (
    <CardButton
      label={label}
      onPress={() => question && onMove(questionMove(question, response, t))}
      style={{ flexGrow: 1, flexBasis: 140 }}
    />
  );
  return (
    <View style={LINE}>
      <LaterButton onPanel={onPanel} />
      {question && humanInputAgentMayDecide(question)
        ? pass(t("decisionCards.letTheAgentDecide"), { outcome: "skipped", agentDecides: true })
        : question?.allowSkip
          ? pass(t("decisionCards.skip"), { outcome: "skipped" })
          : null}
      {open && requestWordsMove(open, "?", t) ? (
        <WordsPill label={wordsLabel(card, t)} onPanel={onPanel} voice={voice} />
      ) : null}
    </View>
  );
}

/** An app to connect, or a paused goal: what it needs is done in its chat. */
function InChat({ card, onMove, onPanel }: DecisionCardFooterProps) {
  const t = useOpenGeniText();
  const { onOpenChat } = useDecisionCardHost();
  return (
    <View style={LINE}>
      <LaterButton onPanel={onPanel} />
      <DismissButton card={card} onMove={onMove} />
      <CardButton
        primary
        label={t("decisionCards.openChat")}
        onPress={() => onOpenChat(card)}
        style={{ flexGrow: 1 }}
      />
    </View>
  );
}

/**
 * What the card's own controls say, so the person sees what a yes takes along.
 * Without a button, what goes with their own words: only what they changed.
 */
function GoesWith({ button, fill }: { button?: string; fill: DecisionCardFill | null }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const goes = fill !== null && !fill.failed && (button !== undefined || fill.edited);
  const problem = goes && button !== undefined ? fill.problem : null;
  const said = goes ? fill.said : "";
  const [open, setOpen] = useState(false);
  /** How high the words are, as they stand and with all of them. */
  const [shown, setShown] = useState(0);
  const [whole, setWhole] = useState(0);
  const { fontScale, height } = useWindowDimensions();
  if (!problem && !said) return null;
  // A fifth of the screen, and half a line, which shows that there is more.
  const row = 19 * textScale(fontScale, CARD_CONTROL_MAX_FONT_SCALE) + 4;
  const room = (Math.max(2, Math.floor((height * 0.2) / row)) + 0.5) * row;
  const lines = fill!.lines;
  const all = open && !problem;
  const cut = !problem && shown > 0 && whole > shown + 1;
  const style = {
    ...fontStyle(theme),
    fontSize: 14,
    lineHeight: 19,
    color: problem ? c.danger : c.fg,
  };
  const words = (
    <>
      <Text style={{ color: c["fg-muted"] }}>
        {button === undefined
          ? t("decisionCards.goesWithWords")
          : t("decisionCards.goesWith", { button })}{" "}
      </Text>
      {all ? null : said}
    </>
  );
  return (
    <View style={{ paddingHorizontal: button === undefined ? 0 : 4 }}>
      <View>
        <Text
          accessibilityLiveRegion="polite"
          numberOfLines={3}
          maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
          onLayout={(event) => setShown(event.nativeEvent.layout.height)}
          style={style}
        >
          {problem ?? words}
        </Text>
        {problem || all ? null : (
          // The same words with all their lines, never seen: only their height tells
          // whether some are missing above.
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            pointerEvents="none"
            style={{ position: "absolute", left: 0, right: 0, top: 0, height: 0, opacity: 0 }}
          >
            <Text
              maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
              onLayout={(event) => setWhole(event.nativeEvent.layout.height)}
              style={{ ...style, position: "absolute", left: 0, right: 0, top: 0 }}
            >
              {words}
            </Text>
          </View>
        )}
      </View>
      {all ? (
        <ScrollView nestedScrollEnabled style={{ flexGrow: 0, maxHeight: room, marginTop: 4 }}>
          {lines.map((line, at) => (
            <Text
              // They have no other name, and stay in the page's own order.
              // oxlint-disable-next-line react/no-array-index-key
              key={at}
              maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
              style={{ ...style, paddingVertical: 2 }}
            >
              {line}
            </Text>
          ))}
        </ScrollView>
      ) : null}
      {all || cut ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: all }}
          onPress={() => setOpen(!open)}
          style={({ pressed }) => ({
            alignSelf: "flex-start",
            minHeight: 44,
            marginBottom: -10,
            paddingRight: 12,
            justifyContent: "center",
            opacity: pressed ? 0.6 : 1,
          })}
        >
          <Text
            maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
            style={{ ...style, ...fontStyle(theme, 500), color: c["fg-muted"] }}
          >
            {all
              ? t("decisionCards.goesWithLess")
              : lines.length > 1
                ? t("decisionCards.goesWithAllCount", { count: lines.length })
                : t("decisionCards.goesWithAll")}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function Buttons(props: DecisionCardFooterProps) {
  const { card, choiceId, fill, onLeave, onMove, onPanel, text, voice } = props;
  const t = useOpenGeniText();
  const yes = decisionCardYes(card, choiceId, t, decisionCardHeldBack(card, fill));
  const no = decisionCardNo(card);
  const leansNo = decisionCardLeansNo(card, choiceId);
  const drawing = Boolean(card.html) && fill === null;
  const slow = useSlow(drawing, 1_000);
  // Halves while both labels fit in one; a longer one takes the room it needs.
  const scale = textScale(useWindowDimensions().fontScale, CARD_CONTROL_MAX_FONT_SCALE);
  const long = Math.max(yes.label.length, no?.label.length ?? 0) * scale > HALF_FITS;
  const half: ViewStyle = { flexGrow: 1, flexBasis: long ? "auto" : "45%" };
  return (
    <View style={{ gap: 10 }}>
      {card.html && !card.wordsOnly ? <GoesWith button={yes.label} fill={fill} /> : null}
      {no || !card.wordsOnly ? (
        <View style={LINE}>
          {no ? (
            <CardButton
              primary={leansNo}
              label={no.label}
              onPress={() => onMove(no.move)}
              style={half}
            />
          ) : null}
          {card.wordsOnly ? null : (
            <CardButton
              primary={!leansNo}
              label={yes.label}
              // Not dimmed for the moment before the card's own HTML is here.
              disabled={yes.move === null && (!drawing || slow)}
              onPress={() => {
                if (yes.move) onMove(yes.move);
              }}
              style={half}
            />
          )}
        </View>
      ) : null}
      <View style={LINE}>
        {onLeave ? (
          <CardButton label={t("decisionCards.leaveIt")} onPress={onLeave} />
        ) : (
          <>
            <LaterButton onPanel={onPanel} />
            <DismissButton card={card} onMove={onMove} />
          </>
        )}
        <WordsPill
          label={wordsLabel(card, t)}
          begun={text.trim()}
          onPanel={onPanel}
          voice={voice}
        />
      </View>
    </View>
  );
}

const OPTION_LABEL = {
  hours: "decisionCards.inTwoHours",
  tonight: "decisionCards.tonight",
  tomorrow: "decisionCards.tomorrow",
  week: "decisionCards.inAWeek",
  month: "decisionCards.inAMonth",
} as const satisfies Record<DecisionCardAwayOption["key"], string>;

function LaterPanel({ card, onMove, onPanel }: DecisionCardFooterProps) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const [calendar, setCalendar] = useState(false);
  const [now] = useState(() => new Date());
  const putAway = (until: Date) => onMove({ kind: "away", until: until.toISOString() });
  const small = { ...fontStyle(theme), fontSize: 13, lineHeight: 18 };
  const day = new Intl.DateTimeFormat(t.locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  if (calendar) {
    return (
      <View style={{ gap: 10 }}>
        <PanelHead title={t("decisionCards.anotherDay")} onClose={() => setCalendar(false)} />
        <Calendar from={now} onPick={(picked) => putAway(decisionCardAwayDay(picked))} />
      </View>
    );
  }
  return (
    <View style={{ gap: 10 }}>
      <PanelHead title={t("decisionCards.bringItBack")} onClose={() => onPanel("none")} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {decisionCardAwayOptions(now, card.decideBy).map((option) => (
          <Pressable
            key={option.key}
            accessibilityRole="button"
            onPress={() => putAway(option.until)}
            style={({ pressed }) => ({
              flexGrow: 1,
              flexBasis: "45%",
              minHeight: 56,
              justifyContent: "center",
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderRadius: 12,
              backgroundColor: pressed ? c["surface-3"] : c["surface-2"],
              ...tileEdge(theme),
            })}
          >
            <Text
              maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
              style={{ ...fontStyle(theme, 500), fontSize: 15, lineHeight: 20, color: c.fg }}
            >
              {t(OPTION_LABEL[option.key])}
            </Text>
            <Text
              maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
              style={{ ...small, color: option.tooLate ? c.danger : c["fg-muted"] }}
            >
              {option.tooLate
                ? t("decisionCards.tooLateBy")
                : option.key === "week" || option.key === "month"
                  ? day.format(option.until)
                  : decisionCardTime(option.until, t)}
            </Text>
          </Pressable>
        ))}
      </View>
      <Pressable
        accessibilityRole="button"
        onPress={() => setCalendar(true)}
        style={({ pressed }) => ({
          minHeight: 48,
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 14,
          borderRadius: 12,
          backgroundColor: pressed ? c["surface-3"] : c["surface-2"],
          ...tileEdge(theme),
        })}
      >
        <Text
          maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
          style={{ ...fontStyle(theme, 500), flex: 1, fontSize: 15, lineHeight: 20, color: c.fg }}
        >
          {t("decisionCards.anotherDay")}
        </Text>
        <Icon name="chevron-right" size={18} color={c["fg-muted"]} />
      </Pressable>
    </View>
  );
}

/** One month at a time, laid out as the person's own calendar is. */
function Calendar({ from, onPick }: { from: Date; onPick: (day: Date) => void }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const [month, setMonth] = useState(() => new Date(from.getFullYear(), from.getMonth(), 1));
  const shown = decisionCardMonth(month, t);
  const today = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  const atFirst = month <= today;
  const long = new Intl.DateTimeFormat(t.locale, { dateStyle: "full" });
  const turn = (by: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + by, 1));
  const arrow = (icon: NativeIconName, label: string, by: number, disabled: boolean) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={() => turn(by)}
      style={{
        width: 44,
        height: 44,
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.3 : 1,
      }}
    >
      <Icon name={icon} size={18} color={c.fg} />
    </Pressable>
  );
  const cell: ViewStyle = { flex: 1, height: 40, alignItems: "center", justifyContent: "center" };
  return (
    <View>
      <View style={{ flexDirection: "row", alignItems: "center", marginHorizontal: -8 }}>
        {arrow("chevron-left", t("decisionCards.previousMonth"), -1, atFirst)}
        <Text
          accessibilityLiveRegion="polite"
          style={{
            ...fontStyle(theme, 500),
            flex: 1,
            textAlign: "center",
            fontSize: 15,
            lineHeight: 20,
            color: c.fg,
          }}
        >
          {shown.title}
        </Text>
        {arrow("chevron-right", t("decisionCards.nextMonth"), 1, false)}
      </View>
      <View
        style={{ flexDirection: "row" }}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        {shown.weekdays.map((weekday) => (
          <View key={weekday.long} style={{ ...cell, height: 24 }}>
            <Text
              maxFontSizeMultiplier={1.3}
              style={{ ...fontStyle(theme), fontSize: 12, color: c["fg-muted"] }}
            >
              {weekday.short}
            </Text>
          </View>
        ))}
      </View>
      {shown.weeks.map((week, row) => (
        // A month's weeks never change places.
        // oxlint-disable-next-line react/no-array-index-key
        <View key={row} style={{ flexDirection: "row" }}>
          {week.map((day, column) => {
            if (!day) {
              // oxlint-disable-next-line react/no-array-index-key
              return <View key={column} style={cell} />;
            }
            const past = day <= today;
            return (
              <Pressable
                // oxlint-disable-next-line react/no-array-index-key
                key={column}
                accessibilityRole="button"
                accessibilityLabel={long.format(day)}
                accessibilityState={{ disabled: past }}
                disabled={past}
                onPress={() => onPick(day)}
                style={cell}
              >
                {({ pressed }) => (
                  <View
                    style={{
                      width: 38,
                      height: 38,
                      borderRadius: 19,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: pressed ? c["surface-3"] : "transparent",
                    }}
                  >
                    <Text
                      maxFontSizeMultiplier={1.3}
                      style={{
                        ...fontStyle(theme, 500),
                        fontSize: 15,
                        fontVariant: ["tabular-nums"],
                        color: c.fg,
                        opacity: past ? 0.35 : 1,
                      }}
                    >
                      {day.getDate()}
                    </Text>
                  </View>
                )}
              </Pressable>
            );
          })}
        </View>
      ))}
    </View>
  );
}

function WritePanel(props: DecisionCardFooterProps) {
  const { card, fill, focusPanel, onMove, onPanel, onText, text, voice } = props;
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const selection = useTextFieldSelectionColors();
  const c = theme.colors;
  const [focused, setFocused] = useState(false);
  const words = text.trim();
  // Nobody approves with a condition in this field that never reaches the
  // agent: the buttons come back when the words are sent or thrown away.
  const holds = Boolean(words) && isRequestCard(card);
  return (
    <View style={{ gap: 10 }}>
      <PanelHead
        title={wordsLabel(card, t)}
        discards={holds}
        onClose={() => {
          if (holds) onText("");
          onPanel("none");
        }}
      />
      {card.html ? <GoesWith fill={fill} /> : null}
      <View
        style={{
          minHeight: 48,
          flexDirection: "row",
          alignItems: "flex-end",
          gap: 8,
          paddingLeft: 18,
          paddingRight: 6,
          borderRadius: 24,
          borderWidth: 1,
          borderColor: focused ? c.accent : c["border-strong"],
        }}
      >
        <TextInput
          {...selection}
          autoFocus={focusPanel}
          multiline
          value={text}
          onChangeText={onText}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          accessibilityLabel={t("decisionCards.yourAnswer")}
          placeholder={t("decisionCards.writeAnything")}
          placeholderTextColor={c["fg-muted"]}
          maxFontSizeMultiplier={CARD_CONTROL_MAX_FONT_SCALE}
          style={{
            ...fontStyle(theme),
            flex: 1,
            maxHeight: 112,
            paddingTop: 12,
            paddingBottom: 12,
            fontSize: 16,
            lineHeight: 22,
            color: c.fg,
          }}
        />
        <View style={{ height: 46, justifyContent: "center" }}>
          {words || !voice?.available ? (
            <RoundButton
              icon="arrow-up"
              label={t("decisionCards.send")}
              disabled={!words}
              onPress={() => onMove({ kind: "answer", answer: "words", text: words })}
            />
          ) : (
            <RoundButton
              icon="mic"
              label={t("decisionCards.speak")}
              onPress={() => {
                onPanel("speak");
                startSpeaking(voice);
              }}
            />
          )}
        </View>
      </View>
    </View>
  );
}

const LEVEL_BARS = 36;

function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function Levels({ level, tick }: { level: number | null; tick: number }) {
  const c = useNativeTimelineTheme().colors;
  const [levels, setLevels] = useState<number[]>(() => Array<number>(LEVEL_BARS).fill(0));
  useEffect(() => {
    setLevels((current) => [...current.slice(1), level ?? 0.15]);
  }, [level, tick]);
  return (
    <View
      style={{
        flex: 1,
        height: 40,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
      }}
    >
      {levels.map((value, index) => (
        <View
          // Fixed slots: the meter scrolls by shifting values, not keys.
          // oxlint-disable-next-line react/no-array-index-key
          key={index}
          style={{
            width: 3,
            height: 4 + Math.round(value * 36),
            borderRadius: 1.5,
            backgroundColor: c.fg,
            opacity: 0.35 + (index / LEVEL_BARS) * 0.65,
          }}
        />
      ))}
    </View>
  );
}

function SpeakPanel({
  card,
  fill,
  onPanel,
  voice,
}: DecisionCardFooterProps & { voice: DecisionCardVoice }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const failed = voice.status === "error";
  const recording = voice.status === "recording";
  const heard = useRef(false);
  if (voice.status !== "idle") heard.current = true;
  const stopped = voice.status === "idle" && heard.current;
  // It ended without words to send (microphone access refused, nothing said).
  useEffect(() => {
    if (stopped) onPanel("write");
  }, [onPanel, stopped]);
  const half: ViewStyle = { flex: 1 };
  const line = (children: ReactNode) => (
    <View style={{ minHeight: 56, flexDirection: "row", alignItems: "center", gap: 14 }}>
      {children}
    </View>
  );
  const words = { ...fontStyle(theme), flex: 1, fontSize: 15, lineHeight: 21, color: c.fg };
  const discard = () => {
    voice.cancel();
    onPanel("none");
  };
  // A recording that couldn't be written down is only thrown away by its button.
  useBack(failed ? () => onPanel("none") : discard);
  if (failed) {
    return (
      <View style={{ gap: 10 }}>
        {line(
          <Text accessibilityLiveRegion="polite" style={words}>
            {voice.error ?? t("decisionCards.couldnTWriteItDown")}
          </Text>,
        )}
        <View style={{ flexDirection: "row", gap: 10 }}>
          <CardButton label={t("decisionCards.discardRecording")} onPress={discard} style={half} />
          <CardButton
            primary
            label={t("decisionCards.tryAgain")}
            onPress={() => {
              if (voice.hasSavedRecording) voice.retry();
              else {
                voice.clearError();
                voice.start();
              }
            }}
            style={half}
          />
        </View>
      </View>
    );
  }
  return (
    <View style={{ gap: 10 }}>
      {card.html ? <GoesWith fill={fill} /> : null}
      <View
        accessible
        accessibilityLiveRegion="polite"
        accessibilityLabel={
          voice.status === "transcribing"
            ? t("decisionCards.writingItDown")
            : t("decisionCards.recording", { time: clock(voice.durationSeconds) })
        }
      >
        {voice.status === "transcribing"
          ? line(
              <>
                <ActivityIndicator size="small" color={c["fg-muted"]} />
                <Text style={{ ...words, color: c["fg-muted"] }}>
                  {t("decisionCards.writingItDown")}
                </Text>
              </>,
            )
          : line(
              <>
                <Levels level={recording ? voice.level : 0} tick={voice.durationSeconds} />
                <Text
                  style={{
                    ...fontStyle(theme, 500),
                    fontSize: 14,
                    fontVariant: ["tabular-nums"],
                    color: c["fg-muted"],
                  }}
                >
                  {clock(voice.durationSeconds)}
                </Text>
              </>,
            )}
      </View>
      <View style={{ flexDirection: "row", gap: 10 }}>
        <CardButton label={t("decisionCards.cancel")} onPress={discard} style={half} />
        <CardButton
          primary
          label={t("decisionCards.send")}
          disabled={!recording}
          onPress={voice.send}
          style={half}
        />
      </View>
    </View>
  );
}
