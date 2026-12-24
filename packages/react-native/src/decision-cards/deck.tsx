// The person's stack of decision cards at phone width: one card at a time,
// answered with a tap, a swipe or a few words, with five seconds to undo.
import {
  decisionCardChoice,
  decisionCardMoveWords,
  decisionCardNo,
  decisionCardNoticeWords,
  decisionCardPictures,
  decisionCardSwipeHint,
  decisionCardsUnsentWords,
  decisionCardWay,
  decisionCardYes,
  type DecisionCardMove,
  type DecisionCardWay,
  type DecisionStackStore,
} from "@opengeni/react/decision-cards-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { DecisionCard, DecisionCardPicture } from "@opengeni/sdk";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Keyboard,
  Platform,
  Pressable,
  Text,
  View,
} from "react-native";
import Animated, {
  FadeIn,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useOpenGeniReactNativeEnvironment } from "../environment";
import { Icon } from "../timeline/icon";
import { NativeImageViewer } from "../timeline/image-viewer";
import { AndroidKeyboardColumn } from "../timeline/android-keyboard";
import { KeyboardLiftColumn, useNativeKeyboardFrame } from "../timeline/keyboard-frame";
import { BottomSheet, BottomSheetScrollView } from "../timeline/sheet";
import { BAR_MAX_FONT_SCALE, fontStyle, useNativeTimelineTheme } from "../timeline/theme";
import type { NativeVoiceInput } from "../voice-input";
import { DecisionCardHostProvider, type DecisionCardHost } from "./body";
import { DecisionCardView, leaveDuration, useCalm, type CardMode, type SwipeSide } from "./card";
import {
  CardButton,
  DecisionCardFooter,
  type DecisionCardPanel,
  type DecisionCardVoice,
} from "./footer";
import { DecisionCardList } from "./list";
import { NoticeBar, UndoBar } from "./notice";
import { useDecisionStack } from "./stack";

/** Speaking an answer: the host's own dictation, for the card on screen. */
export type UseDecisionCardVoice = (input: {
  workspaceId: string | null;
  value: string;
  setValue: (value: string) => void;
  /** Changing it ends a running recording: another card is on screen. */
  scope: string;
}) => NativeVoiceInput;

export type NativeDecisionDeckProps = DecisionCardHost & {
  store: DecisionStackStore;
  /** A hook, so it has to stay the same one. */
  useVoice: UseDecisionCardVoice;
  /** Beside the title, such as the button that opens the app's menu. */
  leading?: ReactNode;
  /** Between the title and the cards. */
  above?: ReactNode;
  /** Something in `above` needs the person too, so an empty stack isn't all done. */
  moreWaiting?: boolean | undefined;
  /** How far the deck's bottom is from the window's, for the keyboard. */
  keyboardBottomOffset?: number | undefined;
  /** Whether this is the screen in front: only then Android's Back closes a panel. */
  focused?: boolean | undefined;
  /** Haptics: a swipe is far enough to answer, a card was answered, or picked. */
  onFeedback?: ((event: "ready" | "answered" | "undone" | "picked") => void) | undefined;
};

type Leaving = {
  card: DecisionCard;
  way: DecisionCardWay;
  panel: DecisionCardPanel;
  text: string;
};

const SWIPED = "opengeni:decision-cards:swiped";

const nothing = () => undefined;

/** The title, the cards and their hint, above the keyboard while it is up. */
function DeckColumn(props: { keyboardBottomOffset: number; children: ReactNode }) {
  const frame = useNativeKeyboardFrame();
  const { children, keyboardBottomOffset } = props;
  const style = { flex: 1, paddingHorizontal: 12, paddingBottom: 4 };
  // Hosts give Android no live frame; there the covered part is measured, as in the composer.
  return Platform.OS === "android" && !frame ? (
    <AndroidKeyboardColumn
      restingBottom={style.paddingBottom}
      keyboardBottomOffset={keyboardBottomOffset}
      style={style}
    >
      {children}
    </AndroidKeyboardColumn>
  ) : (
    <KeyboardLiftColumn
      frame={frame}
      restingBottom={0}
      keyboardBottomOffset={keyboardBottomOffset}
      style={style}
    >
      {children}
    </KeyboardLiftColumn>
  );
}

export function NativeDecisionDeck(props: NativeDecisionDeckProps) {
  const { client, onFeedback, onOpenChat, markdownFor, store, subjectId } = props;
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const calm = useCalm();
  const { persistence } = useOpenGeniReactNativeEnvironment().adapters;
  const stack = useDecisionStack(store)!;
  const { current, next, undoable, waiting } = stack;

  const [leaving, setLeaving] = useState<Leaving[]>([]);
  const [entering, setEntering] = useState<{ id: string; way: DecisionCardWay } | null>(null);
  const [opened, setOpened] = useState<{ id: string; panel: DecisionCardPanel } | null>(null);
  const [written, setWritten] = useState<{ id: string; text: string } | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [viewer, setViewer] = useState<{ card: DecisionCard; index: number } | null>(null);
  const [swiped, setSwiped] = useState(() => persistence.getItem(SWIPED) !== null);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const title = useRef<ComponentRef<typeof Text>>(null);

  const currentId = current?.id ?? null;
  // A panel belongs to the card it was opened on, not to the one that follows.
  const panel = opened && opened.id === currentId ? opened.panel : "none";
  const text =
    currentId === null ? "" : written?.id === currentId ? written.text : store.draft(currentId);
  const setText = useCallback(
    (value: string) => {
      if (currentId === null) return;
      store.setDraft(currentId, value);
      setWritten({ id: currentId, text: value });
    },
    [currentId, store],
  );
  const setPanel = useCallback(
    (to: DecisionCardPanel) => {
      if (to === "none") Keyboard.dismiss();
      setOpened(currentId === null ? null : { id: currentId, panel: to });
    },
    [currentId],
  );

  /** Answers `card`, the version the person acted on; false when the agent has changed it since. */
  const act = useRef((_card: DecisionCard, _move: DecisionCardMove): boolean => false);
  act.current = (card, move) => {
    if (!store.move(card, move)) {
      setWritten(null);
      return false;
    }
    const way = decisionCardWay(move);
    Keyboard.dismiss();
    setEntering(null);
    setOpened(null);
    setWritten(null);
    setLeaving((now) => [
      ...now.filter((each) => each.card.id !== card.id),
      { card, way, panel, text },
    ]);
    setTimeout(
      () => setLeaving((now) => now.filter((each) => each.card.id !== card.id)),
      leaveDuration(way, calm) + 60,
    );
    onFeedback?.("answered");
    AccessibilityInfo.announceForAccessibility(
      t("decisionCards.youWhat", {
        // As it goes out: with what was written on the card.
        what: decisionCardMoveWords(card, store.getSnapshot().undoable?.move ?? move, t),
      }),
    );
    return true;
  };

  // Words that were spoken go out as soon as they are written down.
  const dictation = props.useVoice({
    workspaceId: current?.workspaceId ?? null,
    value: text,
    setValue: (value) => {
      setText(value);
      const words = value.trim();
      const card = words && currentId ? store.spokenTo(currentId) : null;
      if (card) act.current(card, { kind: "answer", answer: "words", text: words });
    },
    scope: `decision-card:${currentId ?? ""}`,
  });
  const { stop, ...dictated } = dictation;
  const voice: DecisionCardVoice = {
    ...dictated,
    start: () => {
      if (current) store.speak(current);
      dictation.start();
    },
    send: () => {
      store.sendSpeech();
      stop();
    },
  };
  useEffect(() => {
    if (panel !== "speak") store.endSpeech();
  }, [panel, store]);

  const undo = useCallback(() => {
    const card = store.undo();
    if (!card || !undoable) return;
    setLeaving((now) => now.filter((each) => each.card.id !== card.id));
    setEntering({ id: card.id, way: decisionCardWay(undoable.move) });
    setOpened(null);
    setWritten(null);
    onFeedback?.("undone");
  }, [onFeedback, store, undoable]);

  const show = useCallback(
    (card: DecisionCard) => {
      setEntering(null);
      setOpened(null);
      setListOpen(false);
      store.show(card.id);
    },
    [store],
  );
  const bringBack = useCallback(
    async (card: DecisionCard) => {
      await store.bringBack(card);
      setEntering(null);
      setOpened(null);
      setListOpen(false);
    },
    [store],
  );

  // VoiceOver goes on to the card that came up.
  const seen = useRef(currentId);
  useEffect(() => {
    if (seen.current === currentId) return;
    seen.current = currentId;
    if (!currentId) return;
    const timer = setTimeout(() => {
      void AccessibilityInfo.isScreenReaderEnabled().then((on) => {
        if (on && title.current) AccessibilityInfo.sendAccessibilityEvent(title.current, "focus");
      });
    }, 900);
    return () => clearTimeout(timer);
  }, [currentId]);
  const { notice } = stack;
  useEffect(() => {
    if (notice) {
      AccessibilityInfo.announceForAccessibility(decisionCardNoticeWords(notice, t));
    }
    // Once for each notice.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [notice?.key]);

  const host = useMemo<DecisionCardHost>(
    () => ({
      client,
      subjectId,
      markdownFor,
      onOpenChat: (card) => {
        setListOpen(false);
        onOpenChat(card);
      },
    }),
    [client, onOpenChat, markdownFor, subjectId],
  );
  const onPictureUrl = useCallback(
    (fileId: string, url: string) =>
      setUrls((now) => (now[fileId] === url ? now : { ...now, [fileId]: url })),
    [],
  );
  const openPicture = (card: DecisionCard, picture: DecisionCardPicture) =>
    setViewer({
      card,
      index: Math.max(
        0,
        decisionCardPictures(card)
          .filter((each) => urls[each.fileId])
          .findIndex((each) => each.fileId === picture.fileId),
      ),
    });

  const swipe = (move: DecisionCardMove) => (card: DecisionCard) => {
    if (!swiped) {
      persistence.setItem(SWIPED, "1");
      setSwiped(true);
    }
    return act.current(card, move);
  };

  const shown: {
    card: DecisionCard;
    mode: CardMode;
    way: DecisionCardWay | null;
    from?: Leaving;
  }[] = [
    ...(next && !leaving.some((each) => each.card.id === next.id)
      ? [{ card: next, mode: "behind" as const, way: null }]
      : []),
    ...(current ? [{ card: current, mode: "current" as const, way: null }] : []),
    ...leaving
      .filter((each) => each.card.id !== currentId)
      .map((each) => ({ card: each.card, mode: "leaving" as const, way: each.way, from: each })),
  ];
  const under = waiting.length - 1;
  // What hasn't gone out matters more than how to swipe.
  const unsent = decisionCardsUnsentWords(stack, t);
  const hint =
    unsent ??
    (current && !swiped
      ? decisionCardSwipeHint(current, decisionCardChoice(current, stack), t)
      : null);

  const undoCard =
    undoable &&
    (stack.withAgents.find((card) => card.id === undoable.cardId) ??
      stack.away.find((card) => card.id === undoable.cardId));
  const busy = Boolean(undoCard || notice);
  // Out at once and in again softly, so the title and the row that takes its
  // place are never seen through each other.
  const titled = useSharedValue(busy ? 0 : 1);
  useEffect(() => {
    titled.value = busy ? 0 : withTiming(1, { duration: 160, reduceMotion: ReduceMotion.Never });
  }, [busy, titled]);
  const titleShown = useAnimatedStyle(() => ({ opacity: titled.value }));

  return (
    <DecisionCardHostProvider value={host}>
      <DeckColumn keyboardBottomOffset={props.keyboardBottomOffset ?? 0}>
        <View style={{ height: 54, marginBottom: 8 }}>
          <Animated.View
            accessibilityElementsHidden={busy}
            importantForAccessibility={busy ? "no-hide-descendants" : "auto"}
            pointerEvents={busy ? "none" : "auto"}
            style={[
              {
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 4,
              },
              titleShown,
            ]}
          >
            {props.leading}
            <Text
              accessibilityRole="header"
              maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
              style={{
                ...fontStyle(theme, 600),
                flex: 1,
                fontSize: 20,
                lineHeight: 26,
                letterSpacing: -0.24,
                color: c.fg,
              }}
            >
              {t("decisionCards.inbox")}
            </Text>
            {!stack.loaded ? null : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  waiting.length === 0
                    ? t("decisionCards.seeAllCards")
                    : t("decisionCards.waitingCount", { count: waiting.length })
                }
                onPress={() => setListOpen(true)}
                style={({ pressed }) => ({
                  height: 44,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 14,
                  borderRadius: 22,
                  borderWidth: 1,
                  borderColor: c.border,
                  backgroundColor: pressed ? c["surface-2"] : c["surface-1"],
                })}
              >
                <Icon name="layers" size={16} color={c["fg-muted"]} />
                <Text
                  maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
                  style={{
                    ...fontStyle(theme, 600),
                    fontSize: 15,
                    lineHeight: 20,
                    fontVariant: ["tabular-nums"],
                    color: c.fg,
                  }}
                >
                  {waiting.length}
                </Text>
              </Pressable>
            )}
          </Animated.View>
          {undoable && undoCard ? (
            <UndoBar key={undoable.id} card={undoCard} unsent={undoable} onUndo={undo} />
          ) : notice ? (
            <NoticeBar key={notice.key} notice={notice} onClose={store.dismissNotice} />
          ) : null}
        </View>
        {props.above}
        <View style={{ flex: 1 }}>
          {current ? (
            <>
              <Edge side={20} bottom={-11} shown={under > 1} />
              <Edge side={10} bottom={-6} shown={under > 0} />
            </>
          ) : stack.loading ? (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
              <ActivityIndicator color={c["fg-muted"]} />
            </View>
          ) : !stack.loaded ? (
            <Empty title={t("decisionCards.couldnTLoad")}>
              <CardButton
                label={t("decisionCards.tryAgain")}
                onPress={() => void store.refresh()}
                style={{ paddingHorizontal: 24 }}
              />
            </Empty>
          ) : (
            <Empty
              title={t(
                props.moreWaiting
                  ? "decisionCards.noCardsWaiting"
                  : "decisionCards.nothingIsWaiting",
              )}
              detail={[
                stack.withAgents.length > 0 &&
                  t("decisionCards.withAgentsCount", { count: stack.withAgents.length }),
                stack.away.length > 0 && t("decisionCards.awayCount", { count: stack.away.length }),
              ]
                .filter(Boolean)
                .join(". ")}
            >
              {stack.withAgents.length + stack.away.length + stack.settled.length > 0 ? (
                <CardButton
                  label={t("decisionCards.seeAllCards")}
                  onPress={() => setListOpen(true)}
                  style={{ paddingHorizontal: 24 }}
                />
              ) : null}
            </Empty>
          )}
          {shown.map(({ card, mode, way, from }) => {
            const choiceId = decisionCardChoice(card, stack);
            const yes = decisionCardYes(card, choiceId, t);
            const no = decisionCardNo(card);
            const right: SwipeSide = yes.move && {
              label: yes.label,
              icon: "check",
              onAnswer: swipe(yes.move),
            };
            const left: SwipeSide = no
              ? { label: no.label, icon: "x", onAnswer: swipe(no.move) }
              : // Something to know has one answer, whichever way it goes.
                card.kind === "fyi"
                ? right
                : null;
            const live = mode === "current";
            return (
              <DecisionCardView
                key={card.id}
                card={card}
                mode={mode}
                way={way}
                enter={entering?.id === card.id ? entering.way : null}
                calm={calm}
                swipes={panel === "none"}
                yes={right}
                no={left}
                onReady={() => onFeedback?.("ready")}
                choiceId={choiceId}
                onPick={(picked) => {
                  onFeedback?.("picked");
                  store.pick(card, picked);
                }}
                onOpenPicture={(picture) => openPicture(card, picture)}
                onPictureUrl={onPictureUrl}
                titleRef={live ? title : undefined}
                footer={
                  <DecisionCardFooter
                    card={card}
                    choiceId={choiceId}
                    panel={live ? panel : (from?.panel ?? "none")}
                    onPanel={live ? setPanel : nothing}
                    backCloses={live && (props.focused ?? true)}
                    onMove={live ? (move) => void act.current(card, move) : nothing}
                    text={live ? text : (from?.text ?? "")}
                    onText={live ? setText : nothing}
                    voice={voice}
                  />
                }
              />
            );
          })}
        </View>
        {/* Always as high, so the buttons never move under a finger. */}
        <View style={{ height: 40, justifyContent: "flex-end" }}>
          {/* A card doesn't swipe while you write, speak or pick a date. */}
          {hint && panel === "none" ? (
            <Text
              numberOfLines={1}
              maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
              // VoiceOver answers with the card's own buttons, not with a swipe.
              accessibilityElementsHidden={unsent === null}
              importantForAccessibility={unsent === null ? "no" : "auto"}
              style={{
                ...fontStyle(theme),
                textAlign: "center",
                fontSize: 12,
                lineHeight: 18,
                color: c["fg-muted"],
              }}
            >
              {hint}
            </Text>
          ) : null}
        </View>
      </DeckColumn>
      <BottomSheet
        open={listOpen}
        onClose={() => setListOpen(false)}
        accessibilityLabel={t("decisionCards.allCards")}
      >
        <BottomSheetScrollView
          contentContainerStyle={{ paddingHorizontal: 12, paddingTop: 4, paddingBottom: 20 }}
        >
          <DecisionCardList
            stack={stack}
            moreWaiting={props.moreWaiting}
            onShow={show}
            onBringBack={bringBack}
          />
        </BottomSheetScrollView>
      </BottomSheet>
      <NativeImageViewer
        visible={viewer !== null}
        index={viewer?.index ?? 0}
        images={
          viewer
            ? decisionCardPictures(viewer.card).flatMap((picture) => {
                const url = urls[picture.fileId];
                return url ? [{ url, alt: picture.shows }] : [];
              })
            : []
        }
        onClose={() => setViewer(null)}
      />
    </DecisionCardHostProvider>
  );
}

/** The edge of a card further down. */
function Edge(props: { side: number; bottom: number; shown: boolean }) {
  const c = useNativeTimelineTheme().colors;
  return (
    <View
      style={{
        position: "absolute",
        top: 40,
        left: props.side,
        right: props.side,
        bottom: props.bottom,
        borderRadius: 20,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c["surface-1"],
        opacity: props.shown ? 1 : 0,
      }}
    />
  );
}

function Empty(props: { title: string; detail?: string | undefined; children?: ReactNode }) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <Animated.View
      entering={FadeIn.duration(300).delay(120)}
      style={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        padding: 24,
      }}
    >
      <View style={{ marginBottom: 4 }}>
        <Icon name="inbox" size={28} color={c["fg-muted"]} />
      </View>
      <Text
        accessibilityRole="header"
        style={{
          ...fontStyle(theme, 600),
          fontSize: 20,
          lineHeight: 28,
          textAlign: "center",
          color: c.fg,
        }}
      >
        {props.title}
      </Text>
      {props.detail ? (
        <Text
          style={{
            ...fontStyle(theme),
            fontSize: 15,
            lineHeight: 22,
            textAlign: "center",
            color: c["fg-muted"],
          }}
        >
          {props.detail}.
        </Text>
      ) : null}
      <View style={{ marginTop: 16 }}>{props.children}</View>
    </Animated.View>
  );
}
