// The person's stack of decision cards at phone width: one card at a time,
// answered with a tap, a swipe or a few words, with five seconds to undo.
import {
  answeredOnCard,
  isRequestCard,
  knownRequest,
  requestWordsMove,
  type RequestMove,
} from "@opengeni/react/decision-card-open-request";
import {
  chatGivenAccess,
  DECISION_CARD_MIN_HEIGHT,
  decisionCardChoice,
  decisionCardCouldntWords,
  decisionCardLostWords,
  decisionCardMoveWords,
  decisionCardNo,
  decisionCardNoticeWords,
  decisionCardPriority,
  decisionCardPictures,
  decisionCardFill,
  decisionCardHeldBack,
  decisionCardSwipeHint,
  decisionCardsUnsentWords,
  decisionCardWay,
  decisionCardYes,
  decisionCardsInChatDone,
  finishDecisionCardDraft,
  toldWithDecisionCards,
  useDecisionCardDraftEditing,
  type DecisionCardMove,
  type DecisionCardWay,
  type DecisionStackStore,
} from "@opengeni/react/decision-cards-model";
import {
  dismissUnsentToolReview,
  unsentToolReviewText,
  useUnsentToolReviews,
} from "@opengeni/react/approval-review-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { DecisionCard, DecisionCardPicture, DecisionCardPriority } from "@opengeni/sdk";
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
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, {
  FadeIn,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useOpenGeniReactNativeEnvironment } from "../environment";
import { CardButton } from "../timeline/card-button";
import { Icon } from "../timeline/icon";
import { NativeImageViewer } from "../timeline/image-viewer";
import { storedPicture } from "../timeline/picture-store";
import { AndroidKeyboardColumn } from "../timeline/android-keyboard";
import { KeyboardLiftColumn, useNativeKeyboardFrame } from "../timeline/keyboard-frame";
import { LabelText } from "../timeline/label-text";
import { BottomSheet, BottomSheetScrollView } from "../timeline/sheet";
import { BAR_MAX_FONT_SCALE, fontStyle, useNativeTimelineTheme } from "../timeline/theme";
import type { NativeVoiceInput } from "../voice-input";
import { DecisionCardHostProvider, type DecisionCardHost, type DecisionDeckHost } from "./body";
import {
  DecisionCardView,
  leaveDuration,
  useCalm,
  useKeyboardUp,
  type CardMode,
  type SwipeSide,
} from "./card";
import {
  DecisionCardFooter,
  useAndroidBack,
  type DecisionCardPanel,
  type DecisionCardVoice,
} from "./footer";
import { AlsoLine, DecisionCardList } from "./list";
import {
  LineSlot,
  LostAnswer,
  LostLine,
  NewsLine,
  NoticeLine,
  UndoBar,
  UnsentEmail,
} from "./notice";
import { PickSheet } from "./pick-sheet";
import { useDecisionStack } from "./stack";

/** Speaking an answer: the host's own dictation, for the card on screen. */
export type UseDecisionCardVoice = (input: {
  workspaceId: string | null;
  value: string;
  setValue: (value: string) => void;
  /** Changing it ends a running recording: another card is on screen. */
  scope: string;
}) => NativeVoiceInput;

/** Something the person has to allow before an answer of theirs may leave the phone. */
export type DecisionCardPermission = {
  /** Whether it is known to be missing. Unknown is not missing: the server has the last word. */
  missing: () => boolean;
  /** Asks them; false when they chose not to allow it. */
  ask: () => Promise<boolean>;
};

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
  /**
   * The way to what isn't a card, new or not: at the foot of the list, always in
   * sight, and under the words that say there is no card.
   */
  also?: { label: string; onPress: () => void } | undefined;
  /**
   * Over a chat, with that chat's cards alone (`store.enterChat`): it has its own
   * title and a button that closes it, and it closes by itself once the last
   * answer has gone out and this is the screen in front (`focused`).
   */
  chat?: { onClose: () => void } | undefined;
  /** How far the deck's bottom is from the window's, for the keyboard. */
  keyboardBottomOffset?: number | undefined;
  /** Whether this is the screen in front: only then it closes by itself, or on Android's Back a panel. */
  focused?: boolean | undefined;
  /** Puts text on the clipboard: their own words, when an answer didn't count. */
  onCopy?: ((text: string) => void) | undefined;
  /** Haptics: a swipe is far enough to answer, a card was answered, or picked. */
  onFeedback?: ((event: "ready" | "answered" | "undone" | "picked") => void) | undefined;
  /**
   * Asked for before a card is answered or an answer is taken back. Meanwhile the
   * card takes no touches; when they don't allow it, it is as it was. An answer
   * goes out as it was pressed.
   */
  permission?: DecisionCardPermission | undefined;
};

type Leaving = {
  card: DecisionCard;
  way: DecisionCardWay;
  panel: DecisionCardPanel;
  text: string;
};

const SWIPED = "opengeni:decision-cards:swiped";

/** How far the page's own sides are from the screen's. */
const SIDE = 12;
/** What stands under the cards: how to swipe, or what hasn't gone out. */
const HINT_HEIGHT = 40;
const BOTTOM = 4;
/** A slot takes 220 ms to close; until then the page still scrolls. */
const SLOT_CLOSES_MS = 240;
/** A sheet takes 200 ms to close, and the phone a moment more to put it away. */
const LIST_GONE_MS = 400;

const nothing = () => undefined;

/** The title, the cards and their hint, above the keyboard while it is up. */
function DeckColumn(props: { keyboardBottomOffset: number; children: ReactNode }) {
  const frame = useNativeKeyboardFrame();
  const { children, keyboardBottomOffset } = props;
  const style = { flex: 1, paddingHorizontal: SIDE, paddingBottom: BOTTOM };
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

/** Whether it is so, and for a while after it was. */
function useLingering(now: boolean, ms: number): boolean {
  const [was, setWas] = useState(now);
  useEffect(() => {
    if (now) return setWas(true);
    const timer = setTimeout(() => setWas(false), ms);
    return () => clearTimeout(timer);
  }, [ms, now]);
  return now || was;
}

export function NativeDecisionDeck(props: NativeDecisionDeckProps) {
  const {
    client,
    onFeedback,
    onOpenChat,
    markdownFor,
    store,
    subjectId,
    renderHtml,
    workspaceName,
  } = props;
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const calm = useCalm();
  const insets = useSafeAreaInsets();
  const { persistence } = useOpenGeniReactNativeEnvironment().adapters;
  const stack = useDecisionStack(store)!;
  const { current, news, next, undoable, waiting } = stack;

  const [leaving, setLeaving] = useState<Leaving[]>([]);
  const [entering, setEntering] = useState<{ id: string; way: DecisionCardWay } | null>(null);
  const [opened, setOpened] = useState<{ id: string; panel: DecisionCardPanel } | null>(null);
  const [written, setWritten] = useState<{ id: string; text: string } | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [viewer, setViewer] = useState<{ card: DecisionCard; index: number } | null>(null);
  const [swiped, setSwiped] = useState(() => persistence.getItem(SWIPED) !== null);
  const title = useRef<ComponentRef<typeof Text>>(null);
  /** The notice about a lost answer and the cards under it. */
  const page = useRef<ComponentRef<typeof ScrollView>>(null);
  /** How often each card was taken back: its form then starts over. */
  const attempts = useRef(new Map<string, number>());

  const currentId = current?.id ?? null;
  const text =
    currentId === null ? "" : written?.id === currentId ? written.text : store.draft(currentId);
  // A panel belongs to the card it was opened on, not to the one that follows.
  const openedHere = opened?.id === currentId ? opened : null;
  // Words begun on an approval stand where its buttons would be, so nobody
  // approves and thinks the words went along.
  const held = Boolean(current && answeredOnCard(current) && text.trim());
  const panel: DecisionCardPanel =
    openedHere && (openedHere.panel !== "none" || !held)
      ? openedHere.panel
      : held
        ? "write"
        : "none";
  /** The card whose answer waits for what they have to allow first. */
  const [heldId, setHeldId] = useState<string | null>(null);
  const waits = heldId !== null && heldId === currentId;
  const setText = useCallback(
    (value: string) => {
      // What was pressed goes out with the words that stood there.
      if (currentId === null || waits) return;
      store.setDraft(currentId, value);
      setWritten({ id: currentId, text: value });
      // The field stays while its last word is deleted.
      if (panel === "write") setOpened({ id: currentId, panel });
    },
    [currentId, panel, store, waits],
  );
  const setPanel = useCallback(
    (to: DecisionCardPanel) => {
      if (to === "none") Keyboard.dismiss();
      setOpened(currentId === null ? null : { id: currentId, panel: to });
    },
    [currentId],
  );

  const { also, permission } = props;
  /** The last press; one that waits is let go when the person does something else. */
  const presses = useRef(0);
  const letGo = useCallback(() => {
    presses.current += 1;
    setHeldId(null);
  }, []);
  const mayAnswer = useCallback(
    (card: DecisionCard): true | Promise<boolean> => {
      letGo();
      if (!permission?.missing()) return true;
      const mine = presses.current;
      setHeldId(card.id);
      const settle = (allowed: boolean) => {
        if (mine !== presses.current) return false;
        setHeldId(null);
        return allowed;
      };
      return permission.ask().then(settle, () => settle(false));
    },
    [letGo, permission],
  );

  /**
   * The answer as the person gave it to `card`, the version they acted on. Calling it
   * answers with just that; false when the agent has changed the card since. Null when
   * there is nothing to answer with.
   */
  const sealed = useRef(
    (_card: DecisionCard, _move: DecisionCardMove): (() => boolean) | null => null,
  );
  sealed.current = (card, given) => {
    let move = given;
    if (isRequestCard(card) && given.kind === "answer") {
      // A question or an approval is answered in its own chat, in its own terms.
      const open = given.text ? knownRequest(client, card) : null;
      const words = open && given.text ? requestWordsMove(open, given.text, t) : null;
      if (!words) return null;
      move = words;
    }
    const answer = store.hold(card, move);
    if (!answer) return null;
    return () => {
      if (!answer()) {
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
  };
  /** Answers, once it may; false too while they are asked. */
  const act = useCallback(
    (card: DecisionCard, move: DecisionCardMove): boolean => {
      const answer = sealed.current(card, move);
      if (!answer) return false;
      if (move.kind === "away" || (move.kind === "dismiss" && card.request)) {
        // Nothing leaves for the agent.
        letGo();
        return answer();
      }
      const may = mayAnswer(card);
      if (may === true) return answer();
      void may.then((allowed) => allowed && answer());
      return false;
    },
    [letGo, mayAnswer],
  );

  /** From a question's or an approval's own buttons, which wait to hear that it counts. */
  const answerRequest = async (card: DecisionCard, move: RequestMove) => {
    const answer = sealed.current(card, move);
    const may = mayAnswer(card);
    if (may !== true && !(await may)) return false;
    if (!answer?.()) throw new Error(t("decisionCards.noticeChanged"));
    if (!(await store.sent(card.id))) throw new Error(t("decisionCards.noticeNotSent"));
    return undefined;
  };

  // Words that were spoken go out as soon as they are written down.
  const dictation = props.useVoice({
    workspaceId: current?.workspaceId ?? null,
    value: text,
    setValue: (value) => {
      setText(value);
      const words = value.trim();
      const card = words && currentId ? store.spokenTo(currentId) : null;
      if (card) act(card, { kind: "answer", answer: "words", text: words });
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
    attempts.current.set(card.id, (attempts.current.get(card.id) ?? 0) + 1);
    setLeaving((now) => now.filter((each) => each.card.id !== card.id));
    setEntering({ id: card.id, way: decisionCardWay(undoable.move) });
    setOpened(null);
    setWritten(null);
    onFeedback?.("undone");
  }, [onFeedback, store, undoable]);

  /** Whether the card on top may be partly below the screen. */
  const scrolls = useRef(false);
  const show = useCallback(
    (cardId: string) => {
      setEntering(null);
      setOpened(null);
      setListOpen(false);
      store.show(cardId);
      if (scrolls.current) page.current?.scrollToEnd();
    },
    [store],
  );
  /** What the agent chose stands. */
  const leave = () => {
    setOpened(null);
    store.leave();
  };
  const bringBack = useCallback(
    async (card: DecisionCard) => {
      await store.bringBack(card);
      setEntering(null);
      setOpened(null);
      setListOpen(false);
    },
    [store],
  );
  /** What couldn't be taken back, once the list it was pressed in is gone. */
  const [couldnt, setCouldnt] = useState<{ key: number; card: DecisionCard; words: string } | null>(
    null,
  );
  const takeBack = useCallback(
    async (card: DecisionCard) => {
      const missing = permission?.missing() === true;
      if (permission && missing) {
        if (listOpen) {
          // An iPhone shows nothing over a sheet that is still there.
          setListOpen(false);
          await new Promise((resolve) => setTimeout(resolve, LIST_GONE_MS));
        }
        if (!(await permission.ask())) return;
      }
      try {
        await store.takeBack(card);
      } catch (error) {
        if (!missing || !listOpen) throw error;
        const words = decisionCardCouldntWords("take_back", error, t);
        AccessibilityInfo.announceForAccessibility(words);
        setCouldnt({ key: Date.now(), card, words });
        return;
      }
      setCouldnt(null);
      setEntering(null);
      setOpened(null);
      setListOpen(false);
    },
    [listOpen, permission, store, t],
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
  // While they write there is no room for all of it: then only what happened to
  // this card is told, in a line.
  const roomy = !useKeyboardUp() && panel === "none";
  const lost = roomy ? stack.lost[0] : undefined;
  // One thing at a time. What became of an email they changed is told in its chat too.
  const asking = useMemo(
    () => waiting.flatMap(({ request }) => (request ? [request.sourceKey] : [])),
    [waiting],
  );
  const emails = useUnsentToolReviews({ waiting: asking, cardsOf: subjectId });
  const email =
    roomy && !lost ? emails.find((each) => toldWithDecisionCards(stack, each.scope)) : undefined;
  const above = lost?.id ?? email?.id;
  const lostHere = roomy
    ? undefined
    : stack.lost.filter((each) => each.cardId === currentId).at(-1);
  // Without room for both, the card keeps the height it needs under the notice,
  // and the page scrolls to the rest of it.
  const { fontScale } = useWindowDimensions();
  const [room, setRoom] = useState(Number.POSITIVE_INFINITY);
  const [lostHeight, setLostHeight] = useState(0);
  const cardHeight = Math.min(room, DECISION_CARD_MIN_HEIGHT * Math.max(1, fontScale));
  const short = above !== undefined && room - lostHeight < cardHeight;
  const paged = useLingering(short, SLOT_CLOSES_MS);
  scrolls.current = short;
  /** The page is at its end, so all of the card is on screen. */
  const [whole, setWhole] = useState(false);
  useEffect(() => {
    // The notice is read first; without one the card is back in its place.
    page.current?.scrollTo({ y: 0 });
    setWhole(false);
  }, [above, paged]);
  const lostToTell = lost ?? lostHere;
  useEffect(() => {
    if (!lostToTell) return;
    AccessibilityInfo.announceForAccessibility(
      `${t("decisionCards.lostTitle")}. ${decisionCardLostWords(lostToTell, t).instead}`,
    );
    // Once for each answer.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [lostToTell?.id]);
  useEffect(() => {
    if (!email) return;
    const notice = unsentToolReviewText(t, email);
    AccessibilityInfo.announceForAccessibility(`${notice.title}. ${notice.line}`);
    // Once for each email.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [email?.id]);
  const { notice } = stack;
  useEffect(() => {
    if (notice) {
      AccessibilityInfo.announceForAccessibility(decisionCardNoticeWords(notice, t));
    }
    // Once for each notice.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [notice?.key]);
  const cameWords = news
    ? `${t(decisionCardPriority(news) === 5 ? "decisionCards.newsNow" : "decisionCards.newsToday")}: ${news.title}`
    : null;
  useEffect(() => {
    if (cameWords) AccessibilityInfo.announceForAccessibility(cameWords);
    // Once for each card.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [news?.id]);

  // Unless something else has become of it since.
  const answeredForThem =
    couldnt && stack.forYou.some((each) => each.id === couldnt.card.id)
      ? couldnt.card.answers.at(-1)
      : undefined;
  const tellCouldnt = couldnt &&
    answeredForThem && {
      ...couldnt,
      kind: "answered_for_you" as const,
      answer: answeredForThem.answer,
      said: answeredForThem.said,
    };

  const mixed = stack.only === null && stack.workspaces.length > 1;
  const { accessGiven } = stack;
  const host = useMemo<DecisionDeckHost>(
    () => ({
      client,
      subjectId,
      markdownFor,
      workspaceName,
      renderHtml,
      mixed,
      onOpenChat: (card) => {
        setListOpen(false);
        onOpenChat(card);
      },
      onPriority: (card: DecisionCard, priority: DecisionCardPriority) =>
        void store.setPriority(card, priority),
      accessGiven: (card: DecisionCard) => chatGivenAccess({ accessGiven }, card),
      onStale: () => void store.refresh(),
    }),
    [
      accessGiven,
      client,
      markdownFor,
      mixed,
      onOpenChat,
      renderHtml,
      store,
      subjectId,
      workspaceName,
    ],
  );
  const openPicture = (card: DecisionCard, picture: DecisionCardPicture) =>
    setViewer({
      card,
      index: Math.max(
        0,
        decisionCardPictures(card).findIndex((each) => each.fileId === picture.fileId),
      ),
    });

  const swipe = (move: DecisionCardMove) => (card: DecisionCard) => {
    if (!swiped) {
      persistence.setItem(SWIPED, "1");
      setSwiped(true);
    }
    return act(card, move);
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
  // Without a card the page scrolls what it says instead: large text can need more than the screen has.
  const bare = shown.length === 0;
  useEffect(() => {
    // A card that comes up is seen from its top.
    if (!bare) page.current?.scrollTo({ y: 0, animated: false });
  }, [bare]);
  const under = waiting.length - 1;
  // What hasn't gone out matters more than how to swipe.
  const unsent = decisionCardsUnsentWords(stack, t);
  const editing = useDecisionCardDraftEditing(current, subjectId);
  const hint =
    unsent ??
    // A card doesn't swipe while you write, speak or pick a date.
    (current && !swiped && !isRequestCard(current) && panel === "none" && !editing
      ? decisionCardSwipeHint(
          current,
          decisionCardChoice(current, stack),
          t,
          decisionCardHeldBack(current, decisionCardFill(current, stack)),
        )
      : null);

  const undoCard =
    undoable &&
    (stack.withAgents.find((card) => card.id === undoable.cardId) ??
      stack.away.find((card) => card.id === undoable.cardId));
  // Only for its few seconds; everything else is told beside the controls.
  const busy = Boolean(undoCard);
  // Out at once and in again softly, so the title and the row that takes its
  // place are never seen through each other.
  const titled = useSharedValue(busy ? 0 : 1);
  useEffect(() => {
    titled.value = busy ? 0 : withTiming(1, { duration: 160, reduceMotion: ReduceMotion.Never });
  }, [busy, titled]);
  const titleShown = useAnimatedStyle(() => ({ opacity: titled.value }));
  const { chat } = props;
  const front = props.focused ?? true;
  useAndroidBack(editing && front && panel === "none", () => {
    if (current) finishDecisionCardDraft(current, subjectId);
  });
  // The last card is gone from the screen too, and nobody looks at the others in the list.
  const over =
    chat !== undefined &&
    front &&
    bare &&
    !listOpen &&
    !email &&
    !couldnt &&
    decisionCardsInChatDone(stack);
  const close = useRef(chat?.onClose);
  close.current = chat?.onClose;
  useEffect(() => {
    if (over) close.current?.();
  }, [over]);
  const nameOf = (id: string) => workspaceName?.(id) ?? t("decisionCards.workspace");
  const filtered = stack.only === null ? t("decisionCards.allWorkspaces") : nameOf(stack.only);

  return (
    <DecisionCardHostProvider value={host}>
      <DeckColumn keyboardBottomOffset={props.keyboardBottomOffset ?? 0}>
        <View
          style={{
            height: 54,
            marginBottom: 8,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingLeft: chat ? 4 : 0,
          }}
        >
          {chat ? (
            // Beside Undo too: they needn't wait for it to go.
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("decisionCards.close")}
              onPress={chat.onClose}
              style={({ pressed }) => ({
                width: 44,
                height: 44,
                alignItems: "center",
                justifyContent: "center",
                borderRadius: 10,
                backgroundColor: pressed ? c["surface-2"] : "transparent",
              })}
            >
              <Icon name="x" size={20} color={c["fg-muted"]} />
            </Pressable>
          ) : null}
          <View style={{ flex: 1, height: 54 }}>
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
                  paddingLeft: chat ? 0 : 4,
                  paddingRight: 4,
                },
                titleShown,
              ]}
            >
              {chat ? null : props.leading}
              <Text
                accessibilityRole="header"
                numberOfLines={1}
                maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
                style={{
                  ...fontStyle(theme, 600),
                  flexGrow: 1,
                  // Its own title is longer, and gives way to the count.
                  flexShrink: chat ? 1 : 0,
                  fontSize: 20,
                  lineHeight: 26,
                  letterSpacing: -0.24,
                  color: c.fg,
                }}
              >
                {t(chat ? "decisionCards.inThisChat" : "decisionCards.inbox")}
              </Text>
              {stack.workspaces.length > 1 || stack.only !== null ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${t("decisionCards.workspace")}: ${filtered}`}
                  onPress={() => setFilterOpen(true)}
                  style={({ pressed }) => ({
                    height: 44,
                    flexShrink: 1,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingHorizontal: 10,
                    borderRadius: 10,
                    backgroundColor: pressed ? c["surface-2"] : "transparent",
                  })}
                >
                  <LabelText
                    maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
                    style={{
                      ...fontStyle(theme),
                      flexShrink: 1,
                      fontSize: 14,
                      lineHeight: 20,
                      color: c["fg-muted"],
                    }}
                  >
                    {filtered}
                  </LabelText>
                  <Icon name="chevron-down" size={16} color={c["fg-muted"]} />
                </Pressable>
              ) : null}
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
            ) : null}
          </View>
        </View>
        {props.above}
        <LineSlot>
          {lostHere ? (
            <LostLine
              key={lostHere.id}
              lost={lostHere}
              onClose={() => store.dismissLost(lostHere.id)}
            />
          ) : tellCouldnt ? (
            <NoticeLine
              key={tellCouldnt.key}
              notice={tellCouldnt}
              couldnt={tellCouldnt.words}
              onClose={() => setCouldnt(null)}
              onTakeBack={takeBack}
            />
          ) : news ? (
            <NewsLine
              key={news.id}
              card={news}
              onShow={() => show(news.id)}
              onClose={store.heard}
            />
          ) : notice ? (
            <NoticeLine
              key={notice.key}
              notice={notice}
              onClose={store.dismissNotice}
              onTakeBack={takeBack}
            />
          ) : null}
        </LineSlot>
        {/* It takes its room from the card's text: the buttons stay where they are. */}
        <View style={{ flex: 1 }} onLayout={(event) => setRoom(event.nativeEvent.layout.height)}>
          <ScrollView
            ref={page}
            scrollEnabled={paged || bare}
            scrollEventThrottle={32}
            onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) =>
              setWhole(contentOffset.y + layoutMeasurement.height >= contentSize.height - 1)
            }
            bounces={paged}
            alwaysBounceVertical={false}
            directionalLockEnabled
            nestedScrollEnabled
            scrollsToTop={false}
            keyboardShouldPersistTaps="always"
            style={{
              position: "absolute",
              top: 0,
              // Over the hint, which waits meanwhile: there it shows that more follows.
              bottom: paged ? -HINT_HEIGHT - BOTTOM : 0,
              // To the screen's sides, or a card on its way out would be cut off.
              left: -SIDE,
              right: -SIDE,
              // A card reaches out of its place when it is moved and when it leaves.
              ...(paged || bare ? null : { overflow: "visible" as const }),
            }}
            contentContainerStyle={{
              flexGrow: 1,
              paddingHorizontal: SIDE,
              paddingBottom: paged ? HINT_HEIGHT + BOTTOM : 0,
            }}
          >
            <LineSlot tall onHeight={setLostHeight}>
              {lost ? (
                <LostAnswer
                  key={lost.id}
                  lost={lost}
                  onCopy={props.onCopy}
                  onDismiss={() => store.dismissLost(lost.id)}
                />
              ) : email ? (
                <UnsentEmail
                  key={email.id}
                  entry={email}
                  onCopy={props.onCopy}
                  onDismiss={() => dismissUnsentToolReview(email.id)}
                />
              ) : null}
            </LineSlot>
            <View
              onTouchStart={() => store.press(current)}
              onTouchEnd={store.release}
              onTouchCancel={store.release}
              pointerEvents={waits ? "none" : "auto"}
              accessibilityState={{ busy: waits }}
              style={{
                ...(bare ? { flexGrow: 1 } : { flex: 1 }),
                minHeight: paged ? cardHeight : 0,
              }}
            >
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
                  {also ? <AlsoLine {...also} alone /> : null}
                </Empty>
              ) : (
                <Empty
                  title={t(
                    chat
                      ? "decisionCards.nothingMoreInChat"
                      : props.moreWaiting
                        ? "decisionCards.noCardsWaiting"
                        : "decisionCards.nothingIsWaiting",
                  )}
                  detail={[
                    stack.withAgents.length > 0 &&
                      t("decisionCards.withAgentsCount", { count: stack.withAgents.length }),
                    stack.away.length > 0 &&
                      t("decisionCards.awayCount", { count: stack.away.length }),
                  ]
                    .filter(Boolean)
                    .join(". ")}
                >
                  {chat ? (
                    <CardButton
                      label={t("decisionCards.backToChat")}
                      onPress={chat.onClose}
                      style={{ paddingHorizontal: 24 }}
                    />
                  ) : null}
                  {stack.withAgents.length + stack.away.length + stack.settled.length > 0 ? (
                    <CardButton
                      label={t("decisionCards.seeAllCards")}
                      onPress={() => setListOpen(true)}
                      style={{ paddingHorizontal: 24 }}
                    />
                  ) : null}
                  {also ? <AlsoLine {...also} alone /> : null}
                </Empty>
              )}
              {shown.map(({ card, mode, way, from }) => {
                const choiceId = decisionCardChoice(card, stack);
                const swipes = !isRequestCard(card);
                const fill = decisionCardFill(card, stack);
                const yes = decisionCardYes(card, choiceId, t, decisionCardHeldBack(card, fill));
                const no = swipes ? decisionCardNo(card) : null;
                const right: SwipeSide =
                  swipes && yes.move
                    ? { label: yes.label, icon: "check", onAnswer: swipe(yes.move) }
                    : null;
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
                    below={short ? above : null}
                    scrolls={!paged || whole}
                    way={way}
                    enter={entering?.id === card.id ? entering.way : null}
                    calm={calm}
                    swipes={swipes && panel === "none"}
                    yes={right}
                    no={left}
                    onReach={() => page.current?.scrollToEnd()}
                    onReady={() => onFeedback?.("ready")}
                    onSwiping={store.swiping}
                    choiceId={choiceId}
                    onPick={(picked) => {
                      onFeedback?.("picked");
                      store.pick(card, picked);
                    }}
                    fill={fill}
                    onFill={(filled) => store.fill(card, filled)}
                    onOpenPicture={(picture) => openPicture(card, picture)}
                    titleRef={live ? title : undefined}
                    onRequestMove={(move) => answerRequest(card, move)}
                    attempt={attempts.current.get(card.id) ?? 0}
                    panelOpen={(live ? panel : (from?.panel ?? "none")) !== "none"}
                    footer={
                      <DecisionCardFooter
                        card={card}
                        choiceId={choiceId}
                        fill={fill}
                        panel={live ? panel : (from?.panel ?? "none")}
                        onPanel={live ? setPanel : nothing}
                        backCloses={live && front}
                        onMove={live ? (move) => void act(card, move) : nothing}
                        onLeave={live && stack.changing ? leave : undefined}
                        focusPanel={openedHere !== null}
                        text={live ? text : (from?.text ?? "")}
                        onText={live ? setText : nothing}
                        voice={voice}
                      />
                    }
                  />
                );
              })}
            </View>
          </ScrollView>
        </View>
        {/* Always as high, so the buttons never move under a finger. */}
        <View pointerEvents="none" style={{ height: HINT_HEIGHT, justifyContent: "flex-end" }}>
          {waits ? (
            // Their press counted; seen only where asking them takes a while.
            <Animated.View entering={FadeIn.duration(160).delay(400)}>
              <ActivityIndicator color={c["fg-muted"]} />
            </Animated.View>
          ) : hint && !paged ? (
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
        toEdge
      >
        <BottomSheetScrollView
          contentContainerStyle={{
            paddingHorizontal: 12,
            paddingTop: 4,
            paddingBottom: also ? 20 : 20 + insets.bottom,
          }}
        >
          <DecisionCardList
            stack={stack}
            moreWaiting={props.moreWaiting}
            onShow={(card) => show(card.id)}
            onBringBack={bringBack}
            onTakeBack={takeBack}
            onChange={(card) => {
              setEntering(null);
              setOpened(null);
              setListOpen(false);
              store.change(card);
            }}
            onAll={() => store.only(null)}
          />
        </BottomSheetScrollView>
        {also ? (
          <View
            style={{
              marginHorizontal: 12,
              paddingTop: 6,
              paddingBottom: Math.max(insets.bottom, 8),
              borderTopWidth: 1,
              borderTopColor: c.border,
            }}
          >
            <AlsoLine
              label={also.label}
              onPress={() => {
                setListOpen(false);
                also.onPress();
              }}
            />
          </View>
        ) : null}
      </BottomSheet>
      <PickSheet
        open={filterOpen}
        onClose={() => setFilterOpen(false)}
        title={t("decisionCards.workspace")}
        value={stack.only}
        options={[
          {
            value: null as string | null,
            label: t("decisionCards.allWorkspaces"),
            detail: String(stack.workspaces.reduce((sum, each) => sum + each.waiting, 0)),
          },
          ...stack.workspaces.map((each) => ({
            value: each.id,
            label: nameOf(each.id),
            detail: String(each.waiting),
          })),
        ]}
        onPick={(picked) => {
          setOpened(null);
          setEntering(null);
          store.only(picked);
        }}
      />
      <NativeImageViewer
        visible={viewer !== null}
        index={viewer?.index ?? 0}
        images={
          viewer
            ? decisionCardPictures(viewer.card).map((picture) =>
                storedPicture({ client, workspaceId: viewer.card.workspaceId }, picture.fileId, {
                  alt: picture.shows,
                }),
              )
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
        flexGrow: 1,
        alignItems: "center",
        gap: 8,
        padding: 24,
      }}
    >
      {/* In the middle by its margins: with too little room it then starts at the top, not above it. */}
      <View style={{ marginTop: "auto", marginBottom: 4 }}>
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
      <View style={{ marginTop: 16, marginBottom: "auto", alignItems: "center", gap: 8 }}>
        {props.children}
      </View>
    </Animated.View>
  );
}
