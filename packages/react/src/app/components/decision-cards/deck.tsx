// The person's stack of decision cards: one card at a time, answered with a
// key, a tap, a swipe or a few words, with five seconds to undo. With room for
// it, every card is listed beside the stack; otherwise the list opens over it.
import type { DecisionCard, DecisionCardPriority } from "@opengeni/sdk";
import { InboxIcon, LayersIcon, LoaderCircleIcon, XIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";

import { answeredOnCard, knownRequest } from "../../../decision-card-open-request";
import { isRequestCard, requestWordsMove, type RequestMove } from "../../../decision-card-requests";
import {
  chatGivenAccess,
  DECISION_CARD_MIN_HEIGHT,
  decisionCardChoice,
  decisionCardFill,
  decisionCardHeldBack,
  decisionCardNo,
  decisionCardsInChatDone,
  decisionCardSwipeHint,
  decisionCardSwipeShows,
  decisionCardsUnsentWords,
  decisionCardWay,
  decisionCardYes,
  finishDecisionCardDraft,
  useDecisionCardDraftEditing,
  toldWithDecisionCards,
  type DecisionCardMove,
  type DecisionCardWay,
  type DecisionStackStore,
} from "../../../decision-cards-model";
import { inertProps } from "../../../lib/inert";
import { isTextEntryTarget } from "../../../lib/keyboard-targets";
import { useOpenGeniText } from "../../../messages";
import { LightboxProvider } from "../../../timeline/screenshot-lightbox";
import { Button } from "../../../ui/button";
import { DialogTitle } from "../../../ui/dialog";
import { Sheet, SheetClose, SheetContent, SheetTitle } from "../../../ui/sheet";
import { dismissUnsentToolReview, useUnsentToolReviews } from "../../../tool-review-unsent-model";
import { useWindowBarTitle } from "../../../ui/window-bar-title";
import { useAppContext } from "../../app-context";
import { cn } from "../../lib/utils";
import { DecisionCardView, loadRequestBody, type CardMode, type SwipeSide } from "./card";
import { useChoicesSeen } from "./choices-seen";
import { DecisionCardFooter, type DecisionCardPanel } from "./footer";
import { DecisionDeckHostProvider } from "./host";
import { CARD_ROOM, useGrownRoom } from "./grown-room";
import { createInPlace } from "./in-place";
import { DecisionCardList } from "./list";
import {
  LineSlot,
  LostAnswer,
  LostLine,
  NewsLine,
  NoticeLine,
  UndoBar,
  UnsentEmail,
} from "./notice";
import { useDecisionCardVoice } from "./voice";
import {
  ElsewhereLine,
  InboxWorkspaceMenu,
  PressingElsewhere,
  waitingElsewhere,
} from "./workspaces";

export type DecisionDeckProps = {
  store: DecisionStackStore;
  /** The signed-in person. */
  subjectId: string;
  /** A card to bring on screen, such as the one a notification was about. */
  askedCardId?: string | undefined;
  /** It was asked for: take it off the address, so that naming it again counts again. */
  onAsked?: (() => void) | undefined;
  /** What else waits, between the title and the cards. */
  above?: ReactNode;
  /** Something in `above` needs the person too, so an empty stack isn't all done. */
  moreWaiting?: boolean | undefined;
  /**
   * The way to what isn't a card, new or not: at the foot of the list, always in
   * sight. Where the list isn't beside the cards, it also stands under the words
   * that say there is no card.
   */
  also?: ReactNode;
  /** Beside the title. */
  actions?: ReactNode;
  /**
   * Where the page is about the workspace the person is in: what the menu offers
   * besides every workspace where a card waits, and what a pick there does.
   * Without it the menu is there while cards from several wait.
   */
  scope?:
    | {
        workspaces: readonly string[];
        /** What waits in the workspaces that aren't shown and isn't a card. */
        elsewhere: number;
        onPick: (workspaceId: string | null) => void;
      }
    | undefined;
  /**
   * In a dialog over a chat, with that chat's cards alone (`store.enterChat`): it
   * has its own title and a button that closes it, and it closes by itself once
   * the last answer has gone out.
   */
  chat?: { onClose: () => void } | undefined;
};

type Leaving = {
  card: DecisionCard;
  way: DecisionCardWay;
  panel: DecisionCardPanel;
  text: string;
};

/** From this width the list fits beside the cards. */
const WIDE = 840;
const SWIPED = "opengeni:decision-cards:swiped";
/** A slot takes 220 ms to close; until then the page still scrolls. */
const SLOT_CLOSES_MS = 240;
const nothing = () => undefined;

function readSwiped(): boolean {
  try {
    return localStorage.getItem(SWIPED) !== null;
  } catch {
    return false;
  }
}

/** Something on top of the page has the keyboard; not the dialog the page itself is in. */
function layerOpen(page: HTMLElement | null): boolean {
  const layers = document.querySelectorAll('[role="dialog"],[role="alertdialog"],[role="menu"]');
  return [...layers].some((layer) => !layer.contains(page));
}

/** Whether the notice above the cards leaves a card less than the height it needs. */
function useShort(room: RefObject<HTMLDivElement | null>, notice: string | undefined): boolean {
  const [short, setShort] = useState(false);
  useLayoutEffect(() => {
    const node = room.current;
    if (!node || notice === undefined) return setShort(false);
    // With the gap under it.
    const told = node.querySelector<HTMLElement>("[data-lost-answer]")?.parentElement;
    const measure = () => {
      const { clientHeight } = node;
      // A page nobody sees has no height.
      const left = clientHeight - (told?.offsetHeight ?? 0);
      setShort(clientHeight > 0 && left < DECISION_CARD_MIN_HEIGHT);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measure);
    watch.observe(node);
    if (told) watch.observe(told);
    return () => watch.disconnect();
  }, [notice, room]);
  return notice !== undefined && short;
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

const atEnd = (node: HTMLElement): boolean =>
  node.scrollTop + node.clientHeight >= node.scrollHeight - 1;

export function DecisionDeck(props: DecisionDeckProps) {
  const { askedCardId, chat, onAsked, store, subjectId } = props;
  const t = useOpenGeniText();
  const titleInWindowBar = useWindowBarTitle(t("decisionCards.inbox"));
  const stack = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const { current, news, next, notice, undoable, waiting } = stack;
  const { client, workspaces } = useAppContext();

  const page = useRef<HTMLDivElement>(null);
  const deck = useRef<HTMLDivElement>(null);
  /** The room for the cards, and for an answer that didn't count above them. */
  const room = useRef<HTMLDivElement>(null);
  /** The same two, which scroll where there isn't room for both. */
  const both = useRef<HTMLDivElement>(null);
  /** Undo, and what became of a card. */
  const bar = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLElement>(null);
  const [wide, setWide] = useState(false);
  const [leaving, setLeaving] = useState<Leaving[]>([]);
  const [entering, setEntering] = useState<{ id: string; way: DecisionCardWay } | null>(null);
  const [opened, setOpened] = useState<{ id: string; panel: DecisionCardPanel } | null>(null);
  const [written, setWritten] = useState<{ id: string; text: string } | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [swiped, setSwiped] = useState(readSwiped);
  const [inPlace] = useState(createInPlace);
  const drawn = Boolean(current?.html);
  const [keysOff, setKeysOff] = useState(drawn);
  /** The stack's own keys do nothing now, except Escape. */
  const quiet = drawn || keysOff;

  useLayoutEffect(() => {
    const node = page.current;
    if (!node) return;
    const measure = () => setWide(node.clientWidth >= WIDE);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measure);
    watch.observe(node);
    return () => watch.disconnect();
  }, []);

  // A press that began on the card can end anywhere.
  useEffect(() => {
    window.addEventListener("pointerup", store.release, true);
    window.addEventListener("pointercancel", store.release, true);
    return () => {
      window.removeEventListener("pointerup", store.release, true);
      window.removeEventListener("pointercancel", store.release, true);
    };
  }, [store]);

  const currentId = current?.id ?? null;
  const text =
    currentId === null ? "" : written?.id === currentId ? written.text : store.draft(currentId);
  // A panel belongs to the card it was opened on, not to the one that follows.
  const openedHere = opened?.id === currentId ? opened : null;
  // Words begun on an approval stand where its buttons would be, so nobody
  // approves and thinks the words went along.
  const held = Boolean(current && answeredOnCard(current) && text.trim());
  const panel =
    openedHere && (openedHere.panel !== "none" || !held)
      ? openedHere.panel
      : held
        ? "write"
        : "none";

  const editing = useDecisionCardDraftEditing(current, subjectId);

  // The keyboard stays in the stack when the button it was on goes away.
  const refocus = useRef(false);
  const keepFocus = () => {
    refocus.current ||= deck.current?.contains(document.activeElement) ?? false;
  };
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    // An opened panel takes it itself.
    if (panel === "none") top.current?.focus({ preventScroll: true });
  }, [currentId, editing, panel]);
  // The same for Undo and a message's button, also when they go away by
  // themselves, unless the person has moved on to something else.
  const barFocused = useRef(false);
  useLayoutEffect(() => {
    if (!barFocused.current || bar.current?.contains(document.activeElement)) return;
    barFocused.current = false;
    if (document.activeElement === document.body) top.current?.focus({ preventScroll: true });
  }, [notice?.key, undoable?.id]);

  /** Answers `card`, the version the person acted on; false when the agent has changed it since. */
  const act = useRef((_card: DecisionCard, _move: DecisionCardMove): boolean => false);
  const { recordingsOf, dropRecordings, putRecordings, voice } = useDecisionCardVoice({
    store,
    card: current,
    text,
    onText: (value) => setText(value),
    onSpoken: (card, words) =>
      void act.current(card, { kind: "answer", answer: "words", text: words }),
  });
  const setText = (value: string) => {
    if (currentId === null) return;
    // Nothing is left of what was said.
    if (!value.trim()) dropRecordings(currentId);
    store.setDraft(currentId, value);
    setWritten({ id: currentId, text: value });
    // The field stays while its last word is deleted.
    if (panel === "write") setOpened({ id: currentId, panel });
  };
  const setPanel = useCallback(
    (to: DecisionCardPanel) => {
      if (to === "none") keepFocus();
      setOpened(currentId === null ? null : { id: currentId, panel: to });
    },
    [currentId],
  );

  act.current = (card, given) => {
    let move = given;
    if (isRequestCard(card) && given.kind === "answer") {
      // A question or an approval is answered in its own chat, in its own terms.
      const open = given.text ? knownRequest(client, card) : null;
      const words = open && given.text ? requestWordsMove(open, given.text, t) : null;
      if (!words) return false;
      move = words;
    }
    const recordings = recordingsOf(card.id);
    const sent: DecisionCardMove =
      move.kind === "answer" && recordings.length > 0
        ? { ...move, dictationRecordingIds: recordings }
        : move;
    if (!store.move(card, sent)) {
      setWritten(null);
      return false;
    }
    setKeysOff(false);
    // Put away, the card keeps its words and the recording behind them.
    if (move.kind !== "away") dropRecordings(card.id);
    keepFocus();
    setEntering(null);
    setOpened(null);
    setWritten(null);
    setLeaving((now) => [
      ...now.filter((each) => each.card.id !== card.id),
      { card, way: decisionCardWay(move), panel, text },
    ]);
    return true;
  };

  /** From a question's or an approval's own buttons, which wait to hear that it counts. */
  const answerRequest = async (card: DecisionCard, move: RequestMove) => {
    if (!act.current(card, move)) throw new Error(t("decisionCards.noticeChanged"));
    if (!(await store.sent(card.id))) throw new Error(t("decisionCards.noticeNotSent"));
  };
  /** How often each card was taken back: its form then starts over. */
  const attempts = useRef(new Map<string, number>());

  const undo = () => {
    const card = store.undo();
    if (!card || !undoable) return;
    const { move } = undoable;
    if (move.kind === "answer" && move.text) {
      putRecordings(card.id, move.dictationRecordingIds ?? []);
    }
    attempts.current.set(card.id, (attempts.current.get(card.id) ?? 0) + 1);
    setKeysOff(false);
    keepFocus();
    setLeaving((now) => now.filter((each) => each.card.id !== card.id));
    setEntering({ id: card.id, way: decisionCardWay(move) });
    setOpened(null);
    setWritten(null);
  };

  /** Brings the card on top wholly on screen; true when it already was. */
  const reach = useCallback((): boolean => {
    const node = both.current;
    if (!node || atEnd(node)) return true;
    node.scrollTop = node.scrollHeight;
    return false;
  }, []);
  const show = useCallback(
    (cardId: string) => {
      keepFocus();
      setEntering(null);
      setOpened(null);
      setListOpen(false);
      setKeysOff(false);
      store.show(cardId);
      reach();
    },
    [reach, store],
  );
  /** What the agent chose stands. */
  const leave = () => {
    keepFocus();
    setOpened(null);
    store.leave();
    setKeysOff(false);
  };
  const bringBack = useCallback(
    async (card: DecisionCard) => {
      // Now, and not when the server has answered: by then they may write in a page.
      setKeysOff(false);
      await store.bringBack(card);
      setEntering(null);
      setOpened(null);
      setListOpen(false);
    },
    [store],
  );
  const takeBack = useCallback(
    async (card: DecisionCard) => {
      // Now, and not when the server has answered: by then they may write in a page.
      setKeysOff(false);
      await store.takeBack(card);
      setEntering(null);
      setOpened(null);
      setListOpen(false);
    },
    [store],
  );
  const asked = useRef(onAsked);
  asked.current = onAsked;
  useEffect(() => {
    if (!askedCardId) return;
    setListOpen(false);
    store.open(askedCardId);
    asked.current?.();
  }, [askedCardId, store]);

  const openRequest = current ? knownRequest(client, current) : null;
  const takesWords =
    !current ||
    !isRequestCard(current) ||
    Boolean(openRequest && requestWordsMove(openRequest, "?", t));
  const hasRequests = waiting.some(answeredOnCard);
  useEffect(() => {
    if (hasRequests) void loadRequestBody().catch(nothing);
  }, [hasRequests]);

  // A key meant for the page of an agent's own HTML must never answer, and no browser
  // says for certain which page a key was meant for: a page can hand its keys on, or go
  // away under the person's hands. So on such a card the stack's keys are off. When it
  // goes away by itself, they stay off until the person presses something here.
  useLayoutEffect(() => {
    if (drawn && !keysOff) setKeysOff(true);
  }, [drawn, keysOff]);
  useEffect(() => {
    if (drawn || !keysOff) return;
    // A press in the page itself is never seen here. A click is also Enter on a button.
    const pressed = () => setKeysOff(false);
    document.addEventListener("pointerdown", pressed, true);
    document.addEventListener("click", pressed, true);
    return () => {
      document.removeEventListener("pointerdown", pressed, true);
      document.removeEventListener("click", pressed, true);
    };
  }, [drawn, keysOff]);

  // Nothing under the agent's own page shows before that page has its room. What
  // the person set in it is known sooner: it is kept from the last time.
  const [rooms, setRooms] = useState<Readonly<Record<string, number | null>>>({});
  const onRoom = useCallback(
    (cardId: string, revision: number | null) =>
      setRooms((now) => (now[cardId] === revision ? now : { ...now, [cardId]: revision })),
    [],
  );
  const drawing =
    current !== null && Boolean(current.html) && rooms[current.id] !== current.revision;
  const choices = useChoicesSeen(top, drawing ? null : current, wide);
  const shows =
    current && !isRequestCard(current)
      ? decisionCardSwipeShows(current, decisionCardChoice(current, stack))
      : null;
  /** What a swipe to the right does until what it would send has been on screen. */
  const showChoices =
    shows === null || choices.seen(shows)
      ? undefined
      : () => {
          // They move under the finger, so nothing there counts for a moment.
          inPlace.begin();
          reach();
          choices.show(shows);
        };

  const onKey = useRef(nothing as (event: KeyboardEvent) => void);
  onKey.current = (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const { target } = event;
    // The dialog itself has the keyboard until something in it is pressed.
    const around = chat && target instanceof Element && target.contains(page.current);
    if (target !== document.body && !around && !page.current?.contains(target as Node)) return;
    if (layerOpen(page.current)) return;
    if (event.key === "Escape") {
      if (panel === "none") {
        if (!current || !editing) return;
        keepFocus();
        finishDecisionCardDraft(current, subjectId);
        event.preventDefault();
        return;
      }
      // Words held on an approval are sent or thrown away with their own button.
      if (panel === "write" && held) return;
      if (panel === "speak") voice?.discard();
      setPanel("none");
      event.preventDefault();
      return;
    }
    if (quiet) return;
    const radio = target instanceof HTMLInputElement && target.type === "radio";
    if (!radio && isTextEntryTarget(target)) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const browse = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[key];
    if (browse !== undefined) {
      // On a choice, up and down go through the choices.
      if (radio && event.key.startsWith("Arrow")) return;
      if (panel !== "none") return;
      event.preventDefault();
      const to = waiting[waiting.findIndex((card) => card.id === currentId) + browse];
      if (to) show(to.id);
      return;
    }
    if (event.repeat) return;
    const run = (what: () => void) => {
      event.preventDefault();
      what();
    };
    if (key === "u" || key === "z") {
      if (undoable) run(undo);
      return;
    }
    if (!current || panel !== "none" || !inPlace.counts()) return;
    // No key answers a card: one pressed in passing must never say yes. A digit
    // picks, and the button sends. A key works on what can be seen: the first one
    // brings the card there.
    const works = ["l", "m"].includes(key) || /^[1-9]$/u.test(key);
    if (works && short && !reach()) return run(inPlace.begin);
    if (key === "l") run(() => setPanel("later"));
    else if (key === "m" && voice && takesWords) run(() => setPanel("speak"));
    else if (/^[1-9]$/u.test(key) && !isRequestCard(current)) {
      const choice = current.choices[Number(key) - 1];
      if (choice) run(() => store.pick(current, choice.id));
    }
  };
  useEffect(() => {
    const listen = (event: KeyboardEvent) => onKey.current(event);
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, []);
  // Escape closes what is open on the card first, and only then the dialog around
  // it, which hears the key before anything in it does.
  const inDialog = chat !== undefined && (panel !== "none" || editing);
  useEffect(() => {
    if (!inDialog) return;
    const first = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || layerOpen(page.current)) return;
      event.stopPropagation();
      onKey.current(event);
    };
    window.addEventListener("keydown", first, true);
    return () => window.removeEventListener("keydown", first, true);
  }, [inDialog]);

  const swipe = (move: DecisionCardMove) => (card: DecisionCard) => {
    if (!swiped) {
      try {
        localStorage.setItem(SWIPED, "1");
      } catch {
        // The hint shows again next time.
      }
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
  // What hasn't gone out matters more than how to answer.
  const unsent = decisionCardsUnsentWords(stack, t);
  const swipeHint =
    current && !swiped && !isRequestCard(current)
      ? decisionCardSwipeHint(
          current,
          decisionCardChoice(current, stack),
          t,
          decisionCardHeldBack(current, decisionCardFill(current, stack)),
        )
      : null;
  const undoCard =
    undoable &&
    (stack.withAgents.find((card) => card.id === undoable.cardId) ??
      stack.away.find((card) => card.id === undoable.cardId));
  // Only for its few seconds; everything else is told beside the controls.
  const busy = Boolean(undoCard);

  const { only } = stack;
  const mixed = only === null && stack.workspaces.length > 1;
  const workspaceName = useCallback(
    (id: string) => workspaces.find((each) => each.id === id)?.name ?? null,
    [workspaces],
  );
  const { accessGiven } = stack;
  const host = useMemo(
    () => ({
      subjectId,
      wide,
      fromWorkspace: (card: DecisionCard) =>
        !chat && (mixed || (only !== null && card.workspaceId !== only))
          ? workspaceName(card.workspaceId)
          : null,
      onPriority: (card: DecisionCard, priority: DecisionCardPriority) =>
        void store.setPriority(card, priority),
      accessGiven: (card: DecisionCard) => chatGivenAccess({ accessGiven }, card),
      onStale: () => void store.refresh(),
    }),
    [accessGiven, chat, mixed, only, store, subjectId, wide, workspaceName],
  );
  // While they write on a small screen there is no room for all of it: then only
  // what happened to this card is told, in a line.
  const roomy = wide || panel === "none";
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
  const short = useShort(room, above);
  const paged = useLingering(short, SLOT_CLOSES_MS);
  useEffect(() => {
    // It moved, so it counts as having just come up.
    inPlace.begin();
  }, [inPlace, short]);
  // A few words or a later time take their room from the card's text for a moment.
  const roomFor = wide && current && panel === "none" ? `${current.id}:${current.revision}` : null;
  const grown = useGrownRoom(room, roomFor, inPlace.begin);
  /** The page is at its end, so all of the card is on screen. */
  const [whole, setWhole] = useState(false);
  useEffect(() => setWhole(false), [paged]);
  const put = useRef(false);
  useEffect(() => {
    // The notice is read first.
    if (above && both.current) both.current.scrollTop = 0;
    // Where they put the notice away, the card is next.
    if (put.current) top.current?.focus({ preventScroll: true });
    put.current = false;
    // Once for each answer.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [above]);
  // The last card is gone from the screen too, and nobody looks at the others in the list.
  const over =
    chat !== undefined &&
    leaving.length === 0 &&
    !listOpen &&
    !email &&
    decisionCardsInChatDone(stack);
  const close = useRef(chat?.onClose);
  close.current = chat?.onClose;
  useEffect(() => {
    if (over) close.current?.();
  }, [over]);
  const told = lostHere ? (
    <LostLine key={lostHere.id} lost={lostHere} onClose={() => store.dismissLost(lostHere.id)} />
  ) : news ? (
    <NewsLine
      key={news.id}
      card={news}
      workspace={
        only !== null && news.workspaceId !== only ? workspaceName(news.workspaceId) : null
      }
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
  ) : null;
  /** For now, or from the page's menu for good. */
  const look = (pick: (workspaceId: string | null) => void) => (workspaceId: string | null) => {
    setOpened(null);
    setEntering(null);
    pick(workspaceId);
  };
  const waitsIn = new Map(stack.workspaces.map((each) => [each.id, each.waiting]));
  const offered = [...new Set([...(props.scope?.workspaces ?? []), ...waitsIn.keys()])];
  const filter =
    !chat && (offered.length > 1 || (only !== null && !props.scope)) ? (
      <InboxWorkspaceMenu
        only={only}
        workspaces={offered.map((id) => ({ id, waiting: waitsIn.get(id) ?? 0 }))}
        workspaceName={workspaceName}
        onPick={look(props.scope?.onPick ?? store.only)}
      />
    ) : null;
  const others = waitingElsewhere(stack, props.scope?.elsewhere ?? 0);
  const othersIn = others?.workspaceId ? workspaceName(others.workspaceId) : null;
  const othersWords =
    others &&
    (othersIn
      ? t("decisionCards.waitingInWorkspace", { count: others.count, workspace: othersIn })
      : t("decisionCards.waitingInOthers", { count: others.count }));
  const showOthers = () => look(store.only)(others?.workspaceId ?? null);
  const empty = stack.loaded && !current;
  // One that has just come is told above the cards.
  const pressing = others ? stack.here.pressing.filter((card) => card.id !== news?.id) : [];
  const elsewhere =
    pressing.length > 0 || (othersWords && !empty) ? (
      <div className={cn("flex flex-col gap-0.5", wide ? "pb-3" : "pb-2")}>
        {pressing.length > 0 ? (
          <PressingElsewhere
            cards={pressing}
            workspaceName={workspaceName}
            onShow={(card) => show(card.id)}
          />
        ) : null}
        {/* An empty page says it itself, and a small one keeps its room for the card. */}
        {othersWords && !empty && (wide || pressing.length === 0) ? (
          <ElsewhereLine words={othersWords} onShow={showOthers} />
        ) : null}
      </div>
    ) : null;
  /** The workspace an empty page is about, where there are others. */
  const emptyIn = filter && only ? workspaceName(only) : null;
  const list = (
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
    />
  );
  const foot = props.also ? (
    <div className="shrink-0 border-t border-og-border pt-1.5">{props.also}</div>
  ) : null;
  const title = chat ? (
    <DialogTitle className="min-w-0 flex-1 truncate text-lg leading-7 tracking-[-0.01em]">
      {t("decisionCards.inThisChat")}
    </DialogTitle>
  ) : (
    // A long workspace name beside it is cut, never the title.
    <div className="flex-[1_0_auto]">
      <h1
        className={cn(
          "truncate text-xl leading-7 font-semibold tracking-[-0.01em] text-og-fg",
          // Kept for assistive tech; the desktop app's window bar shows it.
          titleInWindowBar && "sr-only",
        )}
      >
        {t("decisionCards.inbox")}
      </h1>
    </div>
  );

  return (
    <LightboxProvider>
      <DecisionDeckHostProvider value={host}>
        <div
          ref={page}
          data-decision-deck
          data-workspace-scroll-owner="page"
          className="relative flex min-h-0 w-full min-w-0 flex-1 overflow-clip"
        >
          {wide ? (
            // Above the cards: one that leaves to the left goes under it.
            <aside
              aria-label={t("decisionCards.allCards")}
              className="relative z-[5] flex w-[clamp(280px,32%,380px)] shrink-0 flex-col border-r border-og-border bg-og-canvas pt-7 pl-[var(--og-content-page-start,24px)]"
            >
              <div className="flex items-center gap-1 pr-3 pb-3 pl-2">
                {title}
                {filter}
                {props.actions}
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-3 pb-6">
                {elsewhere}
                {props.above}
                {stack.loaded ? list : null}
              </div>
              {foot && <div className="shrink-0 pr-3 pb-1.5">{foot}</div>}
            </aside>
          ) : null}
          <div
            style={
              wide
                ? { gridTemplateRows: `auto minmax(0, ${grown ?? CARD_ROOM}px) auto` }
                : undefined
            }
            className={cn(
              "mx-auto grid h-full min-h-0 w-full max-w-[688px] min-w-0 grid-cols-[minmax(0,1fr)]",
              wide
                ? "content-start px-6 pt-5 pb-3"
                : "grid-rows-[auto_auto_minmax(0,1fr)_auto] px-3 pt-2.5 pb-[max(4px,env(safe-area-inset-bottom))]",
            )}
          >
            <div className="mb-2 flex h-[54px] items-center gap-1">
              <div className="relative h-full min-w-0 flex-1">
                {wide ? null : (
                  <div
                    {...inertProps(busy)}
                    className={cn(
                      "flex h-full items-center gap-1 px-1 transition-opacity duration-[120ms]",
                      chat && "pr-0",
                      busy && "opacity-0",
                    )}
                  >
                    {title}
                    {filter}
                    {props.actions}
                    {stack.loaded ? (
                      <button
                        type="button"
                        aria-haspopup="dialog"
                        aria-label={
                          waiting.length === 0
                            ? t("decisionCards.seeAllCards")
                            : t("decisionCards.waitingCount", { count: waiting.length })
                        }
                        onClick={() => setListOpen(true)}
                        className="flex h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-og-border bg-og-surface-1 px-3.5 text-[15px] leading-5 font-semibold text-og-fg tabular-nums transition-colors duration-[120ms] hover:bg-og-surface-2"
                      >
                        <LayersIcon aria-hidden="true" className="size-4 text-og-fg-muted" />
                        {waiting.length}
                      </button>
                    ) : null}
                  </div>
                )}
                <div
                  ref={bar}
                  role="status"
                  onFocus={() => {
                    barFocused.current = true;
                  }}
                >
                  {undoable && undoCard ? (
                    <UndoBar key={undoable.id} card={undoCard} unsent={undoable} onUndo={undo} />
                  ) : wide ? (
                    told
                  ) : null}
                </div>
              </div>
              {chat && !wide ? (
                // Beside Undo too: they needn't wait for it to go.
                <button
                  type="button"
                  aria-label={t("decisionCards.close")}
                  onClick={chat.onClose}
                  className="-mr-0.5 grid size-11 shrink-0 cursor-pointer place-items-center rounded-[10px] text-og-fg-muted transition-colors duration-[120ms] hover:bg-og-hover hover:text-og-fg"
                >
                  <XIcon aria-hidden="true" className="size-[18px]" />
                </button>
              ) : null}
            </div>
            {wide ? null : (
              <div>
                {elsewhere}
                {props.above}
                <LineSlot>{told}</LineSlot>
              </div>
            )}
            {/* It takes its room from the card's text: the buttons stay where they are. */}
            <div ref={room} className="relative min-h-0">
              <div
                ref={both}
                data-scrolls={paged ? "" : undefined}
                // A drag brings up the card itself before it scrolls the card's text.
                data-below={paged && !whole ? "" : undefined}
                onScroll={(event) => setWhole(atEnd(event.currentTarget))}
                className={cn(
                  "group/page absolute flex flex-col",
                  paged
                    ? // To the sides, or a card on its way out would be cut off, and over
                      // the hint, which waits meanwhile: there it shows that more follows.
                      "top-0 -bottom-10 overflow-x-hidden overflow-y-auto overscroll-contain pb-10 **:overscroll-auto motion-safe:scroll-smooth"
                    : "inset-0",
                  paged && (wide ? "-inset-x-6 px-6" : "-inset-x-3 px-3"),
                )}
              >
                <LineSlot>
                  {lost ? (
                    <LostAnswer
                      key={lost.id}
                      lost={lost}
                      onDismiss={() => {
                        store.dismissLost(lost.id);
                        put.current = true;
                      }}
                    />
                  ) : email ? (
                    <UnsentEmail
                      key={email.id}
                      entry={email}
                      onDismiss={() => {
                        dismissUnsentToolReview(email.id);
                        put.current = true;
                      }}
                    />
                  ) : null}
                </LineSlot>
                <div
                  ref={deck}
                  onPointerDownCapture={() => store.press(current)}
                  onKeyDownCapture={() => store.press(null)}
                  className={cn("relative flex-1", paged ? "min-h-[320px] shrink-0" : "min-h-0")}
                >
                  {current ? (
                    <>
                      <Edge className="inset-x-5 -bottom-[11px]" shown={under > 1} />
                      <Edge className="inset-x-2.5 -bottom-1.5" shown={under > 0} />
                    </>
                  ) : stack.loading ? (
                    <div className="grid h-full place-items-center" aria-busy="true">
                      <LoaderCircleIcon
                        aria-hidden="true"
                        className="size-5 text-og-fg-muted motion-safe:animate-og-tw-spin"
                      />
                    </div>
                  ) : !stack.loaded ? (
                    <Empty title={t("decisionCards.couldnTLoad")}>
                      <Button
                        type="button"
                        variant="outline"
                        className="pointer-coarse:h-11 pointer-coarse:rounded-[12px]"
                        onClick={() => void store.refresh()}
                      >
                        {t("decisionCards.tryAgain")}
                      </Button>
                      {wide ? null : props.also}
                    </Empty>
                  ) : (
                    <Empty
                      title={
                        emptyIn
                          ? t(
                              props.moreWaiting
                                ? "decisionCards.noCardsWaitIn"
                                : "decisionCards.nothingWaitsIn",
                              { workspace: emptyIn },
                            )
                          : t(
                              chat
                                ? "decisionCards.nothingMoreInChat"
                                : props.moreWaiting
                                  ? "decisionCards.noCardsWaiting"
                                  : "decisionCards.nothingIsWaiting",
                            )
                      }
                      detail={[
                        othersWords,
                        stack.withAgents.length > 0 &&
                          t("decisionCards.withAgentsCount", { count: stack.withAgents.length }),
                        stack.away.length > 0 &&
                          t("decisionCards.awayCount", { count: stack.away.length }),
                      ]
                        .filter(Boolean)
                        .join(". ")}
                    >
                      {chat ? (
                        <Button
                          type="button"
                          className="pointer-coarse:h-11 pointer-coarse:rounded-[12px]"
                          onClick={chat.onClose}
                        >
                          {t("decisionCards.backToChat")}
                        </Button>
                      ) : null}
                      {others ? (
                        <Button
                          type="button"
                          variant="outline"
                          className="pointer-coarse:h-11 pointer-coarse:rounded-[12px]"
                          onClick={showOthers}
                        >
                          {t("decisionCards.showThem")}
                        </Button>
                      ) : null}
                      {!wide &&
                      stack.withAgents.length + stack.away.length + stack.settled.length ? (
                        <Button
                          type="button"
                          variant="outline"
                          className="pointer-coarse:h-11 pointer-coarse:rounded-[12px]"
                          onClick={() => setListOpen(true)}
                        >
                          {t("decisionCards.seeAllCards")}
                        </Button>
                      ) : null}
                      {wide ? null : props.also}
                    </Empty>
                  )}
                  {shown.map(({ card, mode, way, from }) => {
                    const choiceId = decisionCardChoice(card, stack);
                    const swipes = !isRequestCard(card);
                    const fill = decisionCardFill(card, stack);
                    const yes = decisionCardYes(
                      card,
                      choiceId,
                      t,
                      decisionCardHeldBack(card, fill),
                    );
                    const no = swipes ? decisionCardNo(card) : null;
                    const live = mode === "current";
                    const first = live ? showChoices : undefined;
                    const right: SwipeSide =
                      !swipes || !(yes.move || first)
                        ? null
                        : {
                            label: yes.label,
                            icon: "check",
                            onAnswer: yes.move ? swipe(yes.move) : () => false,
                            first,
                          };
                    const left: SwipeSide = no
                      ? { label: no.label, icon: "x", onAnswer: swipe(no.move) }
                      : // Something to know has one answer, whichever way it goes.
                        card.kind === "fyi"
                        ? right
                        : null;
                    return (
                      <DecisionCardView
                        key={card.id}
                        ref={live ? top : undefined}
                        card={card}
                        mode={mode}
                        inPlace={inPlace}
                        way={way}
                        enter={entering?.id === card.id ? entering.way : null}
                        swipes={swipes && panel === "none" && !editing}
                        yes={right}
                        no={left}
                        choiceId={choiceId}
                        onPick={(picked) => store.pick(card, picked)}
                        fill={fill}
                        onFill={(filled) => store.fill(card, filled)}
                        onRoom={onRoom}
                        onGone={() =>
                          setLeaving((now) => now.filter((each) => each.card.id !== card.id))
                        }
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
                            onMove={live ? (move) => void act.current(card, move) : nothing}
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
                </div>
              </div>
            </div>
            {/* Always as high, so the buttons never move under a finger. */}
            <div
              aria-hidden={unsent ? undefined : true}
              className={cn(
                "pointer-events-none text-center text-xs leading-4 text-og-fg-muted",
                wide ? "h-[42px] pt-5" : "h-10 pt-4",
              )}
            >
              {unsent && !paged ? <p className="truncate">{unsent}</p> : null}
              {/* A card doesn't swipe while you write, speak or pick a date. */}
              {swipeHint && !unsent && !paged ? (
                <p
                  className={cn(
                    "hidden truncate pointer-coarse:block",
                    (panel !== "none" || editing) && "invisible",
                  )}
                >
                  {swipeHint}
                </p>
              ) : null}
              {wide && current && !unsent && !paged && !(quiet && panel === "none") ? (
                <p className="flex items-center justify-center gap-3.5 pointer-coarse:hidden">
                  {panel === "none" && !editing ? (
                    <>
                      {voice && takesWords ? (
                        <Key keys={["M"]} does={t("decisionCards.hintSpeak")} />
                      ) : null}
                      <Key keys={["L"]} does={t("decisionCards.hintLater")} />
                      <Key keys={["U"]} does={t("decisionCards.hintUndo")} />
                      <Key keys={["↑", "↓"]} does={t("decisionCards.hintLook")} />
                    </>
                  ) : panel === "write" && held ? null : (
                    <Key keys={["Esc"]} does={t("decisionCards.hintClose")} />
                  )}
                </p>
              ) : null}
            </div>
          </div>
        </div>
        <Sheet open={listOpen && !wide} onOpenChange={setListOpen}>
          <SheetContent
            side="bottom"
            showCloseButton={false}
            aria-describedby={undefined}
            className="max-h-[85dvh] gap-0 rounded-t-[20px] border-og-border data-[state=closed]:duration-200 data-[state=open]:duration-300"
          >
            <div className="flex shrink-0 items-center justify-between pt-3 pr-2 pb-1 pl-5">
              <SheetTitle className="text-base leading-6">{t("decisionCards.allCards")}</SheetTitle>
              <SheetClose
                aria-label={t("decisionCards.close")}
                className="grid size-11 cursor-pointer place-items-center rounded-[10px] text-og-fg-muted transition-colors duration-[120ms] hover:text-og-fg"
              >
                <XIcon aria-hidden="true" className="size-[18px]" />
              </SheetClose>
            </div>
            <div
              className={cn(
                "min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-1",
                foot ? "pb-5" : "pb-[max(20px,env(safe-area-inset-bottom))]",
              )}
            >
              {list}
            </div>
            {foot && (
              <div className="shrink-0 px-3 pb-[max(8px,env(safe-area-inset-bottom))]">{foot}</div>
            )}
          </SheetContent>
        </Sheet>
      </DecisionDeckHostProvider>
    </LightboxProvider>
  );
}

/** The edge of a card further down. */
function Edge({ className, shown }: { className: string; shown: boolean }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "absolute top-10 rounded-[20px] border border-og-border bg-og-surface-1 transition-opacity duration-200",
        className,
        !shown && "opacity-0",
      )}
    />
  );
}

function Key({ does, keys }: { does: string; keys: string[] }) {
  return (
    <span className="inline-flex items-center gap-1">
      {keys.map((key) => (
        <kbd
          key={key}
          className="inline-block min-w-5 rounded-[5px] border border-og-border bg-og-surface-1 px-[5px] text-center font-og-sans text-[11px] leading-[18px] font-medium text-og-fg-label"
        >
          {key}
        </kbd>
      ))}
      <span className="ml-0.5">{does}</span>
    </span>
  );
}

function Empty(props: { title: string; detail?: string | undefined; children?: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center p-6 text-center animate-in fade-in-0 fill-mode-backwards delay-[120ms] duration-300">
      <InboxIcon aria-hidden="true" className="mb-3 size-7 text-og-fg-muted" strokeWidth={1.75} />
      <h2 className="text-xl leading-7 font-semibold text-balance text-og-fg">{props.title}</h2>
      {props.detail ? (
        <p className="mt-2 text-[15px] leading-[22px] text-og-fg-muted">{props.detail}.</p>
      ) : null}
      <div className="mt-5 flex flex-col items-center gap-2">{props.children}</div>
    </div>
  );
}
