// The person's stack of decision cards (docs/decision-cards.md) as every app
// shows it: which card is on screen, which come next, the five seconds in
// which an answer can be undone, and the answers that still have to reach the
// server. No DOM and no React Native, so web, desktop and phone behave alike.
import {
  OpenGeniApiError,
  type AnswerDecisionCardRequest,
  type AnsweredDecisionCardRequest,
  type DecisionCard,
  type DecisionCardAnswer,
  type DecisionCardConflict,
  type DecisionCardDraftVersion,
  type DecisionCardPicture,
  type DecisionCardPriority,
  type OpenGeniClient,
} from "@opengeni/sdk";
import {
  answeredOnCard,
  decidesSkillChanges,
  isOwnOutcome,
  isRequestCard,
  readDecisionCardRequestOutcome,
  approvalAnswered,
  buttonAndWords,
  chatHasAccess,
  requestAnsweredWords,
  refusal,
  sendRequestMove,
  sentOnce,
  type DecisionCardRequestAnswered,
  type DecisionCardRequestOutcome,
  type DecisionCardRequestsClient,
  type RequestAddress,
  type RequestCard,
  type RequestMove,
} from "./decision-card-requests";
import {
  chatStandsUnder,
  DECISION_CARDS_OFF_RECHECK_MS,
  DECISION_CARDS_UNSENT_PREFIX,
  rememberDecisionCards,
  rememberedDecisionCards,
  type DecisionCardStorage,
} from "./decision-cards-enabled";
import { type DecisionCardFieldValues, type DecisionCardFilled } from "./decision-card-controls";
import {
  changedDecisionCardDrafts,
  closeDecisionCardDraft,
  decisionCardDraftCopyText,
  decisionCardDraftVersion,
  dropDecisionCardDraft,
  sameDecisionCardDraft,
} from "./decision-card-draft-model";
import type { OpenGeniText } from "./messages/runtime";
import { notificationPlainText } from "./notification-text";
import { settleEditConflict } from "./tool-review-conflict";
import { settleToolReviewDraft } from "./tool-review-edit-model";
import { addUnsentToolReview, dismissUnsentToolReview } from "./tool-review-unsent-model";

export { readDecisionCardControls, type DecisionCardFilled } from "./decision-card-controls";
export {
  finishDecisionCardDraft,
  forgetDecisionCardDrafts,
  useDecisionCardDraft,
  useDecisionCardDraftEditing,
  type DecisionCardDraftEdit,
} from "./decision-card-draft-model";
export {
  DECISION_CARDS_UNSENT_PREFIX,
  decisionCardsInChat,
  decisionCardsNeedingYou,
  entriesBesideCards,
  entriesInScope,
  type DecisionCardStorage,
} from "./decision-cards-enabled";

/** How long an answer waits on the device before it is sent, so it can be undone. */
export const DECISION_CARD_UNDO_MS = 5_000;

/** How long a card takes to its place on top. */
export const DECISION_CARD_ARRIVES_MS = 280;
/**
 * A press, a swipe or a key counts only on a card that has been in its place
 * this long: the second half of a double press never answers the next card.
 */
export const DECISION_CARD_IN_PLACE_MS = 600;
/** The least a card is given: lower, it shows its buttons and not what they are about. */
export const DECISION_CARD_MIN_HEIGHT = 320;

/** Waits between tries of an answer the network lost; the last one repeats. */
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;

/** How soon after the finger is up a press or swipe has done what it does. */
const PRESS_LASTS_MS = 500;

/** Where an app keeps what the person wrote on cards and has not sent, one entry per person. */
export const DECISION_CARDS_DRAFTS_PREFIX = "opengeni:decision-cards:drafts:";

export type DecisionCardsClient = Pick<
  OpenGeniClient,
  "listDecisionCards" | "answerDecisionCard" | "updateDecisionCard" | "takeBackDecisionCardAnswer"
> &
  DecisionCardRequestsClient;

/** What the person did with a card. */
export type DecisionCardMove =
  | {
      kind: "answer";
      answer: AnswerDecisionCardRequest["answer"];
      choiceId?: string | undefined;
      text?: string | undefined;
      /** What the controls in the card's own HTML said, and the same in words. */
      fields?: DecisionCardFieldValues | undefined;
      fieldsSaid?: string | undefined;
      /** Their version of the card's draft, when they changed it. */
      draft?: DecisionCardDraftVersion | undefined;
      dictationRecordingIds?: string[] | undefined;
    }
  | { kind: "away"; until: string }
  /** Closed without an answer. */
  | { kind: "dismiss" }
  /** An answer to a question or an approval in its chat. */
  | RequestMove;

/** What a card offered when it was answered, so that the answer can still be put in words without it. */
export type DecisionCardAsked = Pick<
  DecisionCard,
  "title" | "kind" | "yesLabel" | "wordsOnly" | "noLabel" | "suggestedChoiceId"
> & { choices: readonly Pick<DecisionCard["choices"][number], "id" | "label">[] };

const askedBy = (card: DecisionCard): DecisionCardAsked => ({
  title: card.title,
  kind: card.kind,
  yesLabel: card.yesLabel,
  noLabel: card.noLabel,
  suggestedChoiceId: card.suggestedChoiceId,
  choices: card.choices.map(({ id, label }) => ({ id, label })),
});

/** What the person wrote or said with a move; it is back on the card when the move doesn't count. */
const wordsOf = (move: DecisionCardMove): string => {
  if (move.kind === "away" || move.kind === "dismiss") return "";
  return (move.kind === "answer" ? move.text : move.words) ?? "";
};

/** A move that has not reached the server yet. */
export type UnsentDecisionCardMove = {
  /** Made once on this device; the server takes a repeat of it as the same answer. */
  id: string;
  workspaceId: string;
  cardId: string;
  revision: number;
  move: DecisionCardMove;
  /** What it answers: the card may be gone before the answer is sent. */
  asked: DecisionCardAsked;
  /** Set when it goes to a chat's question or approval. */
  request?: Pick<RequestAddress, "sessionId" | "request"> | undefined;
  /** Not sent before this moment (epoch ms); until then it can be undone. */
  sendAt: number;
  timeZone?: string | undefined;
  /** The last try didn't get through; it is tried again. */
  delayed?: boolean | undefined;
};

/** An answer the server has, as it is put in words. */
type DecisionCardGiven = Pick<DecisionCardAnswer, "answer" | "said" | "draft">;

/** What happened to a card instead of the person's answer. */
export type DecisionCardInstead =
  | {
      kind: "answered";
      /** By the person themselves, on another device. */
      mine: boolean;
      /** By an agent, for the person. */
      agent: boolean;
      /** Null when only their chat knows who it was. */
      by: string | null;
      given: DecisionCardGiven | DecisionCardRequestAnswered;
    }
  /** The agent changed it; it waits again. */
  | { kind: "changed" }
  | { kind: "withdrawn"; because: string | null }
  | { kind: "expired" }
  /** It didn't get through and isn't kept; the card waits again. */
  | { kind: "not_sent" }
  | { kind: "refused"; message: string };

/** An answer that didn't count. It is told until the person has put it away. */
export type DecisionCardLost = {
  /** Of the move. */
  id: string;
  cardId: string;
  asked: DecisionCardAsked;
  move: DecisionCardMove;
  instead: DecisionCardInstead;
  /** The card's chat, where it was known. */
  sessionId?: string | undefined;
};

/** Something about a card on screen that the person should hear about once. */
export type DecisionCardNotice = { key: number; card: DecisionCard } & (
  | ({
      /** Someone else, or the person on another device, answered it. */
      kind: "answered";
      by: string;
    } & DecisionCardGiven)
  /** An agent answered it for the person, who can take that back. */
  | ({ kind: "answered_for_you" } & DecisionCardGiven)
  /** The person answered it themselves since, on another device. */
  | ({ kind: "answered_by_you" } & DecisionCardGiven)
  /** The agent changed the card; it waits again. */
  | { kind: "changed" }
  | { kind: "withdrawn" }
  /** Nobody answered in time, so the agent went on. */
  | { kind: "assumed"; pick: string }
  /** A question or approval that was answered in its chat, or on another device. */
  | { kind: "settled"; answer: DecisionCardRequestAnswered }
  /** A question or approval whose time ran out. */
  | { kind: "expired" }
  /** What the person did with the card, other than answering it, didn't get through. */
  | { kind: "not_sent" }
  | { kind: "refused"; message: string }
);

export type DecisionStackSnapshot = {
  /**
   * Whether any of the person's workspaces has decision cards on. Before the
   * first read, what this device knew last time; null when it knew nothing.
   */
  enabled: boolean | null;
  /** Whether the stack was read since the app started. */
  loaded: boolean;
  loading: boolean;
  error: unknown;
  /** The card on screen. */
  current: DecisionCard | null;
  /** The card shown underneath, which comes up after this one. */
  next: DecisionCard | null;
  /** Every card waiting for the person, in order; with a filter, those of that workspace. */
  waiting: readonly DecisionCard[];
  /** Every card waiting for the person, whatever the filter. */
  everywhere: readonly DecisionCard[];
  /** The workspace the person looks at alone; null for all of them. */
  only: string | null;
  /** The chat whose cards, and those of the chats below it, the person looks at alone. */
  chat: string | null;
  /** Which chat each chat here was started from, as far up as the person can open them. */
  sessionParents: ReadonlyMap<string, string>;
  /** Whether an answer from that chat still has to go out, or what became of its card is being read. */
  underway: boolean;
  /** Every workspace where something waits, and how much; also the one looked at alone when nothing does. */
  workspaces: readonly { id: string; waiting: number }[];
  /** How much waits in the workspaces the filter leaves out. */
  elsewhere: number;
  /** What an answer is needed for, in every workspace. */
  needsYou: number;
  /**
   * The stack as an app's menu counts it: what the filter shows, also while the
   * person looks at one chat's cards.
   */
  here: {
    /** The workspace alone, or null for all of them. */
    workspaceId: string | null;
    /** What an answer is needed for there. */
    needsYou: number;
    /** What can't wait in the workspaces left out, the most pressing first. */
    pressing: readonly DecisionCard[];
  };
  /** The questions, approvals and other requests that stand or just stood here, so nothing else lists them too. */
  requestIds: ReadonlySet<string>;
  /** Something pressing that came while another card was on screen. */
  news: DecisionCard | null;
  /** An answer the agent went on without is being changed: it is on screen, though it isn't waiting. */
  changing: boolean;
  /** What agents answered for the person lately, newest first; in no other list. */
  forYou: readonly DecisionCard[];
  /** Answered; the agent has it, or gets it as soon as it is sent. */
  withAgents: readonly DecisionCard[];
  /** Put away until a time, soonest first. */
  away: readonly DecisionCard[];
  /** Finished, taken back or gone on without lately, newest first. */
  settled: readonly DecisionCard[];
  /** Chats given full access with an answer here, and until when their cards were made before that. */
  accessGiven: ReadonlyMap<string, number>;
  /** The move that can still be undone. */
  undoable: UnsentDecisionCardMove | null;
  unsent: ReadonlyMap<string, UnsentDecisionCardMove>;
  /** What the person picked, by card; it counts on that version of the card only. */
  picks: ReadonlyMap<string, DecisionCardPick>;
  /** What the controls in a card's own HTML say, by card; on that version of it only. */
  filled: ReadonlyMap<string, DecisionCardFill>;
  notice: DecisionCardNotice | null;
  /** Answers that didn't count and that the person hasn't put away, oldest first. */
  lost: readonly DecisionCardLost[];
  /** By answer: what the agent got for a question, when that isn't what was pressed here. */
  given: ReadonlyMap<string, DecisionCardRequestAnswered>;
};

/** A choice the person picked, and the version of the card they picked it on. */
export type DecisionCardPick = { revision: number; choiceId: string };

/** What a card's own controls say, and the version of the card they are on. */
export type DecisionCardFill = DecisionCardFilled & {
  revision: number;
  /** The HTML couldn't be drawn: the card says it in words instead. */
  failed: boolean;
};

/** From here a card can't wait to be found: a new one is told about while another is read. */
const PRESSING = 4;
/** So that an inbox read a moment before a request left the stack doesn't list it as something new. */
const REQUEST_REMEMBERED_MS = 60_000;
/** What the person answered in chats, remembered until the app starts again. */
const ANSWERED_MAX = 50;
/** Nobody reads more than a few of these; the oldest goes first. */
const LOST_MAX = 20;

/** A question or approval as it was answered; the next one of the same call is another. */
const requestKey = (card: RequestCard): string => `${card.id}:${card.request.round ?? 0}`;

/** Whether two copies of a card ask the same thing in the same words. */
const sameVersion = (a: DecisionCard, b: DecisionCard): boolean =>
  a.revision === b.revision &&
  a.request?.round === b.request?.round &&
  a.request?.skill?.expectedRevisionId === b.request?.skill?.expectedRevisionId &&
  a.request?.skill?.expectedScopeVersion === b.request?.skill?.expectedScopeVersion;

/**
 * While a server is updated, one that doesn't know drafts can be changed may answer
 * the next read. A card that hasn't changed is still what it was.
 */
const withDraftAsKnown = (card: DecisionCard, known: DecisionCard | undefined): DecisionCard =>
  card.draftEditable === undefined && known?.draftEditable && known.revision === card.revision
    ? { ...card, draftEditable: true }
    : card;

/** The levels a card can stand at, the most pressing first. */
export const DECISION_CARD_PRIORITIES = [5, 4, 3, 2, 1] as const satisfies DecisionCardPriority[];

/** Whether an answer here already gave this card's chat full access, so the card doesn't offer it. */
export function chatGivenAccess(
  stack: Pick<DecisionStackSnapshot, "accessGiven">,
  card: Pick<DecisionCard, "sessionId" | "createdAt">,
): boolean {
  // One made later asks after that, so the access may have been turned off again.
  return Date.parse(card.createdAt) <= (stack.accessGiven.get(card.sessionId) ?? -Infinity);
}

/** What a card stands at: a server from before priorities says nothing. */
export const decisionCardPriority = (card: DecisionCard): DecisionCardPriority =>
  card.priority ?? (card.kind === "fyi" ? 1 : 2);

/** The deadline, or when the agent goes on without them, whichever comes first. */
const dueBy = (card: DecisionCard): number =>
  Math.min(...[card.decideBy, card.assume?.at].map((time) => (time ? Date.parse(time) : Infinity)));

/** The server's order: the most pressing first, then the nearest deadline, then the oldest. */
function compareInStack(a: DecisionCard, b: DecisionCard): number {
  const deadlines = dueBy(a) === dueBy(b) ? 0 : dueBy(a) - dueBy(b);
  return (
    decisionCardPriority(b) - decisionCardPriority(a) ||
    deadlines ||
    Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
    (a.id < b.id ? -1 : 1)
  );
}

/** The server's list, before what happened on this device. */
type Loaded = {
  enabled: boolean;
  cards: readonly DecisionCard[];
  /** Questions and approvals the person answered lately, wherever they did. */
  answered: readonly AnsweredDecisionCardRequest[];
  /** Which chat each of their chats was started from, and those in turn. */
  parents: ReadonlyMap<string, string>;
};

const NO_PARENTS: ReadonlyMap<string, string> = new Map();

/**
 * Whether what happened in a chat is told with the cards the person looks at.
 * Always where that isn't known, and while they look at more than one chat's.
 */
export function toldWithDecisionCards(
  stack: Pick<DecisionStackSnapshot, "chat" | "sessionParents">,
  sessionId: string | undefined,
): boolean {
  if (stack.chat === null || sessionId === undefined) return true;
  return chatStandsUnder(sessionId, stack.chat, stack.sessionParents);
}

/**
 * Whether one chat's cards are dealt with, so that they can close by themselves:
 * nothing waits, can be undone, is on its way or still has to be told.
 */
export function decisionCardsInChatDone(
  stack: Pick<
    DecisionStackSnapshot,
    "chat" | "current" | "loaded" | "lost" | "notice" | "underway"
  >,
): boolean {
  const { chat, current, loaded, lost, notice, underway } = stack;
  return chat !== null && loaded && !current && !notice && lost.length === 0 && !underway;
}

/** As a row to look back on. Its words come from the answer itself, in the reader's language. */
function answeredCard(
  { kind, sourceKey, answer: _answer, answeredAt, ...each }: AnsweredDecisionCardRequest,
  subjectId: string,
): DecisionCard {
  const id = `${each.sessionId}:${sourceKey}`;
  return {
    ...each,
    id,
    kind: "decision",
    body: "",
    ifYouWait: null,
    suggestion: null,
    facts: [],
    draft: null,
    pictures: [],
    choices: [],
    suggestedChoiceId: null,
    link: null,
    yesLabel: "",
    noLabel: null,
    changed: null,
    decideBy: null,
    state: "done",
    revision: 1,
    awayUntil: null,
    failed: false,
    request: { kind, sourceKey, round: null },
    answers: [
      {
        id,
        revision: 1,
        by: { subjectId, label: "" },
        agentSessionId: null,
        answer: "words",
        choiceId: null,
        said: "",
        createdAt: answeredAt,
      },
    ],
    eventSequence: null,
    updatedAt: answeredAt,
  };
}

type StoredMoves = {
  version: 1;
  moves: UnsentDecisionCardMove[];
  lost?: DecisionCardLost[] | undefined;
  /** What the person set in cards' own controls and hasn't sent. */
  filled?: Record<string, DecisionCardFill> | undefined;
};

/**
 * The card that comes up when `current` leaves: the first one from the top
 * that the person hasn't looked past, or the top one when they have looked
 * past them all. A card that arrived while they read is therefore next when it
 * matters more, and never replaces the one on screen.
 */
export function nextDecisionCard(
  waiting: readonly DecisionCard[],
  currentId: string | null,
  passed: ReadonlySet<string>,
): DecisionCard | null {
  const others = waiting.filter((card) => card.id !== currentId);
  return others.find((card) => !passed.has(card.id)) ?? others[0] ?? null;
}

/** What is selected on a card: the person's pick on this version of it, else what the agent suggests. */
export function decisionCardChoice(
  card: DecisionCard,
  stack: Pick<DecisionStackSnapshot, "picks">,
): string | null {
  const pick = stack.picks.get(card.id);
  return pick?.revision === card.revision ? pick.choiceId : card.suggestedChoiceId;
}

/** What the card's own controls say now; null until they are drawn. */
export function decisionCardFill(
  card: DecisionCard,
  stack: Pick<DecisionStackSnapshot, "filled">,
): DecisionCardFill | null {
  const fill = stack.filled.get(card.id);
  return card.html && fill?.revision === card.revision ? fill : null;
}

/** Whether a yes has to wait: its own HTML isn't drawn yet, or a control in it isn't filled in. */
export function decisionCardHeldBack(card: DecisionCard, fill: DecisionCardFill | null): boolean {
  if (!card.html || card.kind === "fyi") return false;
  return fill === null || (!fill.failed && fill.problem !== null);
}

/** The answer the person gave last, when the agent has come back with the card since. */
export function decisionCardEarlierAnswer(card: DecisionCard) {
  if (card.state !== "waiting" && card.state !== "away") return null;
  return card.answers.at(-1) ?? null;
}

/** The answer an agent gave for this person, while it counts and they can take it back. */
export function decisionCardAnsweredForYou(
  card: DecisionCard,
  subjectId: string,
): DecisionCardAnswer | null {
  if (card.state !== "with_agent" && card.state !== "done") return null;
  const last = card.answers.at(-1);
  return last?.agentSessionId && last.by.subjectId === subjectId ? last : null;
}

/** A time a card can be put away until. */
export type DecisionCardAwayOption = {
  key: "hours" | "tonight" | "tomorrow" | "week" | "month";
  until: Date;
  /** It comes back after the moment an answer is too late. */
  tooLate: boolean;
};

const dayAt = (from: Date, days: number, hour: number): Date => {
  const date = new Date(from);
  date.setDate(date.getDate() + days);
  date.setHours(hour, 0, 0, 0);
  return date;
};

/** The same day of next month, or its last day when that month is shorter. */
const nextMonth = (from: Date): Date => {
  const date = dayAt(from, 0, 8);
  const day = date.getDate();
  date.setDate(1);
  date.setMonth(date.getMonth() + 2, 0);
  date.setDate(Math.min(day, date.getDate()));
  return date;
};

/** When a card can come back, in the person's own time zone. */
export function decisionCardAwayOptions(
  now: Date,
  decideBy: string | null,
): DecisionCardAwayOption[] {
  const late = decideBy === null ? Number.POSITIVE_INFINITY : Date.parse(decideBy);
  const option = (key: DecisionCardAwayOption["key"], until: Date): DecisionCardAwayOption => ({
    key,
    until,
    tooLate: until.getTime() > late,
  });
  return [
    // From seven in the evening, eight o'clock is no longer worth waiting for.
    now.getHours() < 19
      ? option("tonight", dayAt(now, 0, 20))
      : option("hours", new Date(now.getTime() + 2 * 3_600_000)),
    option("tomorrow", dayAt(now, 1, 8)),
    option("week", dayAt(now, 7, 8)),
    option("month", nextMonth(now)),
  ];
}

/** Eight in the morning of a day picked in a calendar. */
export function decisionCardAwayDay(day: Date): Date {
  return dayAt(day, 0, 8);
}

/** What the server said, without the status and reference that are for support. */
function refusalWords(error: OpenGeniApiError): string {
  try {
    const body = JSON.parse(error.body) as { error?: { message?: unknown }; message?: unknown };
    const message = body.error?.message ?? body.message;
    if (typeof message === "string" && message.trim()) return message;
  } catch {
    // Not the server's own answer.
  }
  return error.message;
}

function conflictOf(error: OpenGeniApiError): DecisionCardConflict | null {
  if (error.status !== 409) return null;
  try {
    const body = JSON.parse(error.body) as Partial<DecisionCardConflict>;
    return body.card && body.reason ? (body as DecisionCardConflict) : null;
  } catch {
    return null;
  }
}

/** Whether an answer the server has is the one the person gave here too. */
function sameAnswer(
  given: DecisionCardAnswer,
  move: Extract<DecisionCardMove, { kind: "answer" }>,
): boolean {
  if (given.answer !== move.answer || given.choiceId !== (move.choiceId ?? null)) return false;
  if (!sameDecisionCardDraft(given.draft, move.draft)) return false;
  const words = [move.answer === "words" ? "" : move.fieldsSaid, move.text?.trim()]
    .filter(Boolean)
    .join("\n\n");
  if (move.answer === "words") {
    return given.said.trim() === [words, move.fieldsSaid].filter(Boolean).join("\n\n");
  }
  return words ? given.said.endsWith(`\n\n${words}`) : !given.said.includes("\n\n");
}

const givenOf = ({ answer, draft, said }: DecisionCardAnswer): DecisionCardGiven => ({
  answer,
  said,
  ...(draft ? { draft } : {}),
});

export type DecisionStackOptions = {
  client: DecisionCardsClient;
  /** The signed-in person: their unsent answers are kept apart from anyone else's. */
  subjectId: string;
  storage?: DecisionCardStorage | null | undefined;
};

/** One person's stack in one app. Every screen that shows it shares one store. */
export class DecisionStackStore {
  private loaded: Loaded | null = null;
  private error: unknown = null;
  private moves: UnsentDecisionCardMove[];
  private currentId: string | null = null;
  /** Cards the person looked past to reach a later one. */
  private passed = new Set<string>();
  private notice: DecisionCardNotice | null = null;
  private noticeKey = 0;
  private listeners = new Set<() => void>();
  private cached: DecisionStackSnapshot | null = null;
  private reads = 0;
  private reading: Promise<void> | null = null;
  private readAgain = false;
  /** The move made here that can still be undone; another window's is its own. */
  private latestId: string | null = null;
  private sending = new Map<string, Promise<void>>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private tries = new Map<string, number>();
  private picks: ReadonlyMap<string, DecisionCardPick> = new Map();
  private filled: ReadonlyMap<string, DecisionCardFill>;
  /** The card the person is speaking on, as it was when they began. */
  private speech: {
    card: DecisionCard;
    /** They sent it; what the card's controls said then. */
    send: { fill: DecisionCardFill | null } | null;
  } | null = null;
  /** What a card's controls said when the press or swipe on it began. */
  private pressed: {
    /** The card as it stood there. */
    card: DecisionCard;
    fill: DecisionCardFill | null;
    until: number;
    swiping?: boolean;
  } | null = null;
  /** What the person wrote on a card and has not sent. */
  private drafts: Map<string, string>;
  /** A card an address or a notification named, and the last read that may not have it yet. */
  private asked: { id: string; after: number } | null = null;
  /** When the last read began (epoch ms). */
  private readAt: number | null = null;
  private stopped = false;
  /** The workspace whose cards alone they come back to; null for all of them. */
  private home: string | null = null;
  /** Another one, or all of them (null), that they look at for now. */
  private look: string | null | undefined = undefined;
  /** A card opened from outside the workspace they look at: it stands among the others here. */
  private guestId: string | null = null;
  /** The chat they look at alone, and where they were in their stack before that. */
  private chat: {
    sessionId: string;
    before: { currentId: string | null; passed: Set<string>; changingId: string | null };
  } | null = null;
  /** Something pressing that came while another card was on screen. */
  private newsId: string | null = null;
  /** The requests in the stack, and those that left it lately, with when they were last read. */
  private readonly requestsSeen = new Map<string, number>();
  /** The card whose answer the person changes after its agent went on without one. */
  private changingId: string | null = null;
  /** Priorities the person chose that the server hasn't confirmed. */
  private chosen = new Map<string, DecisionCardPriority>();
  /** Questions and approvals the person answered here: gone from the server's list, kept in ours. */
  private answered = new Map<string, DecisionCard>();
  /** What each unsent move answers: a read may take the card away before it is sent. */
  private moved = new Map<string, DecisionCard>();
  /** What left the screen without the person, while its chat is asked why. */
  private readonly asking = new Set<RequestCard>();
  /** What the agent got for them, when that is not what was pressed here. */
  private given: ReadonlyMap<string, DecisionCardRequestAnswered> = new Map();
  /** Answers that didn't count, until the person has put them away. */
  private lost: DecisionCardLost[];
  private accessGiven: ReadonlyMap<string, number> = new Map();
  /** Who waits to hear whether a move went out. */
  private waiters = new Map<string, ((sent: boolean) => void)[]>();
  /** Whether the last write to storage worked, so it can be believed. */
  private storing: boolean;
  private readonly storageKey: string;
  private readonly draftsKey: string;
  private remembered: boolean | null;

  constructor(private readonly options: DecisionStackOptions) {
    this.storageKey = `${DECISION_CARDS_UNSENT_PREFIX}${options.subjectId}`;
    this.storing = Boolean(options.storage);
    const stored = this.readStored();
    this.moves = stored.moves;
    this.lost = stored.lost ?? [];
    this.filled = new Map(Object.entries(stored.filled ?? {}));
    this.draftsKey = `${DECISION_CARDS_DRAFTS_PREFIX}${options.subjectId}`;
    this.drafts = new Map(Object.entries(this.readDrafts()));
    this.remembered = rememberedDecisionCards(options.storage, options.subjectId);
  }

  private remember(enabled: boolean): void {
    if (this.remembered === enabled) return;
    this.remembered = enabled;
    rememberDecisionCards(this.options.storage, this.options.subjectId, enabled);
  }

  /** Read the stack, and send what an earlier run of the app left unsent. */
  start = (): Promise<void> => {
    this.stopped = false;
    for (const move of this.moves) this.schedule(move);
    return this.refresh();
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): DecisionStackSnapshot => (this.cached ??= this.build());

  /** The server's cards as they are here: without what was answered, at the priority the person chose. */
  private cards(): DecisionCard[] {
    const cards = (this.loaded?.cards ?? []).filter(
      (card) => !isRequestCard(card) || !this.answered.has(requestKey(card)),
    );
    // Only a card the person moved changes place; the rest keep the server's order.
    for (const [id, priority] of this.chosen) {
      const from = cards.findIndex((card) => card.id === id);
      if (from < 0) continue;
      const [card] = cards.splice(from, 1);
      const moved = { ...card!, priority, priorityReason: null };
      const below = cards.findIndex(
        (each) => each.state !== "waiting" || compareInStack(moved, each) < 0,
      );
      cards.splice(moved.state !== "waiting" ? from : below < 0 ? cards.length : below, 0, moved);
    }
    return cards;
  }

  /** The workspace the person looks at alone. */
  private get filter(): string | null {
    return this.look === undefined ? this.home : this.look;
  }

  private inFilter(card: Pick<DecisionCard, "id" | "workspaceId">): boolean {
    const { filter } = this;
    return !filter || card.workspaceId === filter || card.id === this.guestId;
  }

  /** Whether the person sees this card with the chat or the workspace they look at alone. */
  private among(card: Pick<DecisionCard, "id" | "sessionId" | "workspaceId">): boolean {
    const { chat, loaded } = this;
    if (chat) return chatStandsUnder(card.sessionId, chat.sessionId, loaded?.parents ?? NO_PARENTS);
    return this.inFilter(card);
  }

  /** Whether something the person looks at isn't settled yet, also where a read took its card away. */
  private isUnderway(): boolean {
    const answering = this.moves.flatMap(
      ({ cardId, id }) =>
        this.moved.get(id) ?? this.loaded?.cards.find((card) => card.id === cardId) ?? [],
    );
    return [...this.asking, ...answering].some((card) => this.among(card));
  }

  /** A card that comes on screen ends a look at something it isn't among. */
  private reveal(card: DecisionCard): void {
    if (this.among(card)) return;
    this.chat = null;
    if (!this.among(card)) {
      // At home in one workspace, they stay there: the card is only visiting.
      if (this.home) this.guestId = card.id;
      else this.look = undefined;
    }
    this.cached = null;
  }

  private build(): DecisionStackSnapshot {
    const unsent = new Map(this.moves.map((move) => [move.cardId, move]));
    const waitingEverywhere: DecisionCard[] = [];
    const forYou: DecisionCard[] = [];
    const withAgents: DecisionCard[] = [];
    const away: DecisionCard[] = [];
    const settled: DecisionCard[] = [];
    const inView = (card: DecisionCard) => this.among(card);
    const chat = this.chat?.sessionId ?? null;
    const sessionParents = this.loaded?.parents ?? NO_PARENTS;
    let changing: DecisionCard | null = null;
    for (const card of this.cards()) {
      const open = card.state === "waiting" || card.state === "away" || card.state === "assumed";
      const move = open ? unsent.get(card.id) : null;
      if (!move && card.state === "waiting") waitingEverywhere.push(card);
      if (!inView(card)) continue;
      if (move?.move.kind === "away") {
        away.push({ ...card, state: "away", awayUntil: move.move.until });
      } else if (move) withAgents.unshift(card);
      else if (card.state === "away") away.push(card);
      else if (decisionCardAnsweredForYou(card, this.options.subjectId)) forYou.push(card);
      else if (card.state === "with_agent") withAgents.push(card);
      else if (card.state !== "waiting") {
        settled.push(card);
        if (card.id === this.changingId && card.state === "assumed") changing = card;
      }
    }
    for (const card of this.answered.values()) if (inView(card)) settled.unshift(card);
    const given = new Map(this.given);
    for (const each of this.loaded?.answered ?? []) {
      // What was answered here is already in the list, in the words it was answered with.
      const here = [...this.answered.values()].some(
        ({ request, sessionId }) =>
          sessionId === each.sessionId &&
          request?.kind === each.kind &&
          request.sourceKey === each.sourceKey,
      );
      const card = answeredCard(each, this.options.subjectId);
      if (here || !inView(card)) continue;
      settled.push(card);
      given.set(card.id, each.answer);
    }
    settled.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const answeredAt = (card: DecisionCard) => Date.parse(card.answers.at(-1)!.createdAt);
    forYou.sort((a, b) => answeredAt(b) - answeredAt(a));
    away.sort((a, b) => (a.awayUntil ?? "").localeCompare(b.awayUntil ?? ""));
    const waiting = waitingEverywhere.filter(inView);
    const reading =
      waiting.find((card) => card.id === this.currentId) ??
      nextDecisionCard(waiting, null, this.passed);
    // Remembered, so a card that lands on top later doesn't push it away.
    this.currentId = reading?.id ?? null;
    if (!changing) this.changingId = null;
    const current = changing ?? reading;
    const counts = new Map<string, number>();
    for (const { workspaceId } of waitingEverywhere) {
      counts.set(workspaceId, (counts.get(workspaceId) ?? 0) + 1);
    }
    const { filter } = this;
    // The way back to all of them stays when the last one here is answered.
    if (filter && !counts.has(filter)) counts.set(filter, 0);
    const needsAnswer = (card: DecisionCard) => card.kind === "decision";
    const here = waitingEverywhere.filter((card) => this.inFilter(card));
    return {
      enabled: this.loaded?.enabled ?? this.remembered,
      loaded: this.loaded !== null,
      loading: this.loaded === null && this.error === null,
      error: this.error,
      current,
      next: changing
        ? reading
        : reading
          ? nextDecisionCard(waiting, reading.id, this.passed)
          : null,
      waiting,
      only: chat ? null : filter,
      chat,
      sessionParents,
      underway: chat !== null && this.isUnderway(),
      everywhere: waitingEverywhere,
      // One chat's cards are shown without the rest.
      workspaces: chat ? [] : [...counts].map(([id, count]) => ({ id, waiting: count })),
      elsewhere: chat ? 0 : waitingEverywhere.length - waiting.length,
      needsYou: waitingEverywhere.filter(needsAnswer).length,
      here: {
        workspaceId: filter,
        needsYou: here.filter(needsAnswer).length,
        pressing: waitingEverywhere.filter(
          (card) => decisionCardPriority(card) >= PRESSING && !this.inFilter(card),
        ),
      },
      requestIds: new Set(this.requestsSeen.keys()),
      news:
        (chat ? waiting : waitingEverywhere).find(
          (card) => card.id === this.newsId && card.id !== current?.id,
        ) ?? null,
      changing: changing !== null,
      forYou,
      withAgents,
      away,
      settled,
      accessGiven: this.accessGiven,
      undoable: this.undoable(),
      unsent,
      picks: this.picks,
      filled: this.filled,
      // What is about another chat's card is told where that card is.
      notice: this.notice && (!chat || inView(this.notice.card)) ? this.notice : null,
      lost: this.lost.filter(({ sessionId }) =>
        toldWithDecisionCards({ chat, sessionParents }, sessionId),
      ),
      given,
    };
  }

  private undoable(): UnsentDecisionCardMove | null {
    const latest = this.moves.find((move) => move.id === this.latestId);
    const card = latest && this.moved.get(latest.id);
    if (this.chat && !(card && this.among(card))) return null;
    return latest && latest.sendAt > Date.now() && !this.sending.has(latest.id) ? latest : null;
  }

  private changed(): void {
    this.cached = null;
    for (const listener of [...this.listeners]) listener();
  }

  private readStored(): StoredMoves {
    let stored: Partial<StoredMoves> | null = null;
    try {
      const raw = this.options.storage?.getItem(this.storageKey);
      stored = raw ? (JSON.parse(raw) as Partial<StoredMoves>) : null;
    } catch {
      // Unreadable: nothing is left of it.
    }
    const { filled, moves, lost } = stored?.version === 1 ? stored : {};
    return {
      version: 1,
      moves: Array.isArray(moves) ? moves : [],
      lost: Array.isArray(lost) ? lost : [],
      filled: filled && typeof filled === "object" ? filled : {},
    };
  }

  /**
   * Change the unsent moves here and in storage. Another window of the app
   * may have stored some too, so each list gets the change, not a copy.
   */
  private keep(change: (moves: UnsentDecisionCardMove[]) => UnsentDecisionCardMove[]): void {
    this.moves = change(this.moves);
    this.write((stored) => ({ ...stored, moves: change(stored.moves) }));
  }

  /** The same for the answers that didn't count. */
  private keepLost(change: (lost: DecisionCardLost[]) => DecisionCardLost[]): void {
    this.lost = change(this.lost);
    this.write((stored) => ({ ...stored, lost: change(stored.lost ?? []) }));
  }

  private write(change: (stored: StoredMoves) => StoredMoves): void {
    const { storage } = this.options;
    if (!storage) return;
    try {
      const changed = change(this.readStored());
      // What goes out once at most is never written down.
      const moves = changed.moves.filter(({ move }) => !sentOnce(move));
      const lost = (changed.lost ?? []).filter(({ move }) => !sentOnce(move));
      const filled = changed.filled ?? {};
      const fills = Object.keys(filled).length;
      const stored: StoredMoves = {
        version: 1,
        moves,
        ...(lost.length > 0 ? { lost } : {}),
        ...(fills > 0 ? { filled } : {}),
      };
      if (moves.length + lost.length + fills === 0) storage.removeItem(this.storageKey);
      else storage.setItem(this.storageKey, JSON.stringify(stored));
      this.storing = true;
    } catch {
      // Full or closed storage: the answer still goes out while the app is open.
      this.storing = false;
    }
  }

  private readDrafts(): Record<string, string> {
    try {
      const raw = this.options.storage?.getItem(this.draftsKey);
      const stored: unknown = raw ? JSON.parse(raw) : null;
      if (typeof stored !== "object" || stored === null) return {};
      return Object.fromEntries(
        Object.entries(stored).filter((each): each is [string, string] => {
          return typeof each[1] === "string";
        }),
      );
    } catch {
      return {};
    }
  }

  /** Whether another window of the app has sent this move, or taken it back. */
  private goneElsewhere({ id, move }: UnsentDecisionCardMove): boolean {
    return (
      this.storing && !sentOnce(move) && !this.readStored().moves.some((each) => each.id === id)
    );
  }

  /**
   * Read the stack at a routine moment, such as a timer. Where nobody has
   * decision cards that asks only now and then; a hint that something
   * changed calls {@link refresh}.
   */
  poll = async (): Promise<void> => {
    const { enabled } = this.getSnapshot();
    const age = this.readAt === null ? Number.POSITIVE_INFINITY : Date.now() - this.readAt;
    if (enabled === false && age < DECISION_CARDS_OFF_RECHECK_MS) return;
    return await this.refresh();
  };

  /** Read the stack again. A read already on its way is followed by another. */
  refresh = async (): Promise<void> => {
    if (this.stopped) return;
    this.readAt = Date.now();
    if (this.reading) {
      this.readAgain = true;
      return await this.reading;
    }
    // One asked for while this one ran, also at its very end, comes after it.
    this.reading = this.read().finally(() => {
      this.reading = null;
      return this.readAgain ? this.refresh() : undefined;
    });
    return await this.reading;
  };

  private async read(): Promise<void> {
    this.readAgain = false;
    const read = ++this.reads;
    try {
      const { answered, cards, enabled, sessionParents } =
        await this.options.client.listDecisionCards({
          requests: true,
          skillChanges: decidesSkillChanges(this.options.client),
        });
      if (this.outdated(read)) return;
      const shown = this.getSnapshot().current;
      const before = this.loaded;
      const known = new Map(before?.cards.map((card) => [card.id, card]));
      this.loaded = {
        enabled: enabled === true,
        cards: (Array.isArray(cards) ? cards : []).map((card) =>
          withDraftAsKnown(card, known.get(card.id)),
        ),
        answered: answered ?? [],
        // A chat never moves. One whose last card has left is still to be placed, for
        // what became of that card.
        parents: new Map([...(before?.parents ?? []), ...Object.entries(sessionParents ?? {})]),
      };
      this.remember(this.loaded.enabled);
      this.error = null;
      this.noteRequests(this.loaded.cards);
      this.forgetOldDrafts();
      this.tellUnsentVersions(before?.cards ?? []);
      if (before) this.noteNews(before.cards, shown);
      if (shown) this.tellWhatBecameOf(shown);
      this.showAsked(read);
    } catch (error) {
      if (this.outdated(read)) return;
      // A server from before decision cards has none.
      if (error instanceof OpenGeniApiError && error.status === 404) {
        this.loaded = { enabled: false, cards: [], answered: [], parents: NO_PARENTS };
        this.remember(false);
        this.error = null;
      } else this.error = error;
    }
    this.changed();
  }

  /** An answer that landed while a read was on its way is newer than it: read again. */
  private outdated(read: number): boolean {
    if (read === this.reads && !this.stopped) return false;
    this.readAgain = !this.stopped;
    return true;
  }

  /**
   * Bring the card an address or a notification named on screen. One that
   * isn't here yet is looked for once: if it comes to wait later, it takes
   * its place like any other card instead of replacing the one being read.
   */
  open = (cardId: string): void => {
    this.asked = null;
    if (this.waits(cardId)) return this.show(cardId);
    this.asked = { id: cardId, after: this.reads };
    void this.refresh();
  };

  private showAsked(read: number): void {
    const { asked } = this;
    if (!asked) return;
    this.cached = null;
    const here = this.waits(asked.id);
    if (here || read > asked.after) this.asked = null;
    if (here) this.show(asked.id);
  }

  /** Whether this card waits for the person, in any workspace. */
  private waits(cardId: string): boolean {
    const unsent = this.moves.some((move) => move.cardId === cardId);
    return !unsent && this.cards().some((card) => card.id === cardId && card.state === "waiting");
  }

  /** Look at another waiting card. Those above it count as looked past. */
  show = (cardId: string): void => {
    const card = this.waits(cardId) && this.cards().find((each) => each.id === cardId);
    if (!card) return;
    const { chat, filter, guestId } = this;
    this.reveal(card);
    if (this.newsId === cardId) this.newsId = null;
    const { waiting, current } = this.getSnapshot();
    if (cardId === current?.id) {
      const moved = this.filter !== filter || this.chat !== chat || this.guestId !== guestId;
      return moved ? this.changed() : undefined;
    }
    const index = waiting.findIndex((each) => each.id === cardId);
    this.passed = new Set(waiting.slice(0, index).map((each) => each.id));
    this.changingId = null;
    this.currentId = cardId;
    this.changed();
  };

  /**
   * Look at one workspace's cards alone, or at all of them again: for now, where
   * {@link settleIn} says what they come back to.
   */
  only = (workspaceId: string | null): void => {
    if (this.filter === workspaceId) return;
    this.look = workspaceId === this.home ? undefined : workspaceId;
    this.guestId = null;
    this.changingId = null;
    this.changed();
  };

  /**
   * What the stack shows until the person picks something else, and again after
   * that: one workspace's cards, or all of them (null), as in an app that never
   * says. Whatever they looked at for now ends. A card opened from outside a
   * workspace stands among the ones there, and the filter stays as it is.
   */
  settleIn = (workspaceId: string | null): void => {
    const before = this.filter;
    if (this.home === workspaceId && this.look === undefined && !this.guestId) return;
    this.home = workspaceId;
    this.look = undefined;
    this.guestId = null;
    if (before !== workspaceId) {
      // What they looked past elsewhere says nothing about these.
      this.changingId = null;
      this.passed = new Set();
    }
    this.changed();
  };

  /**
   * Look at the cards of one chat and the chats below it alone, from the top,
   * until {@link leaveChat}. What they looked at before is there again then.
   */
  enterChat = (sessionId: string): void => {
    if (this.chat?.sessionId === sessionId) return;
    const { changingId, currentId, passed } = this;
    this.chat = { sessionId, before: this.chat?.before ?? { changingId, currentId, passed } };
    this.changingId = null;
    this.currentId = null;
    this.passed = new Set();
    this.changed();
  };

  /**
   * Look at the whole stack again, where they were. With a chat, nothing when
   * they look at something else already.
   */
  leaveChat = (sessionId?: string): void => {
    if (!this.chat || (sessionId ?? this.chat.sessionId) !== this.chat.sessionId) return;
    const { before } = this.chat;
    this.chat = null;
    this.changingId = before.changingId;
    this.currentId = before.currentId;
    this.passed = before.passed;
    this.changed();
  };

  /** The person has seen that something pressing came, and reads on. */
  heard = (): void => {
    if (!this.newsId) return;
    this.newsId = null;
    this.changed();
  };

  private noteRequests(cards: readonly DecisionCard[]): void {
    const now = Date.now();
    for (const card of cards) if (isRequestCard(card)) this.requestsSeen.set(card.id, now);
    for (const [id, at] of this.requestsSeen) {
      if (now - at > REQUEST_REMEMBERED_MS) this.requestsSeen.delete(id);
    }
  }

  private noteNews(before: readonly DecisionCard[], shown: DecisionCard | null): void {
    const waited = new Set(
      before.filter((card) => card.state === "waiting").map((card) => card.id),
    );
    const fresh = this.cards().find(
      (card) =>
        card.state === "waiting" &&
        card.id !== shown?.id &&
        !waited.has(card.id) &&
        decisionCardPriority(card) >= PRESSING,
    );
    if (fresh) this.newsId = fresh.id;
  }

  /** Bring a card its agent went on without on screen, to answer it after all. */
  change = (card: DecisionCard): void => {
    if (card.state !== "assumed") return;
    this.changingId = card.id;
    this.changed();
  };

  /** Leave the agent's choice as it is. */
  leave = (): void => {
    if (!this.changingId) return;
    this.changingId = null;
    this.changed();
  };

  /**
   * How much waiting costs, in the person's own judgement: the card takes its
   * place at once, and the one on screen stays there.
   */
  setPriority = async (card: DecisionCard, priority: DecisionCardPriority): Promise<void> => {
    if (decisionCardPriority(card) === priority && !this.chosen.has(card.id)) return;
    this.chosen.set(card.id, priority);
    this.changed();
    try {
      const now = await this.options.client.updateDecisionCard(card, { priority });
      // A later choice of theirs is on its way.
      if (this.chosen.get(card.id) !== priority) return;
      this.chosen.delete(card.id);
      this.replace(now);
      void this.refresh();
    } catch (error) {
      if (this.stopped || this.chosen.get(card.id) !== priority) return;
      this.chosen.delete(card.id);
      const refused = refusal(error);
      const base = { key: ++this.noticeKey, card };
      this.notice = refused
        ? { ...base, kind: "refused", message: refusalWords(refused) }
        : { ...base, kind: "not_sent" };
    }
    this.changed();
  };

  /** Look `by` cards down (or up) the stack. */
  browse = (by: number): void => {
    const { waiting, current } = this.getSnapshot();
    const target = waiting[waiting.findIndex((card) => card.id === current?.id) + by];
    if (current && target) this.show(target.id);
  };

  /** Pick one of a card's choices. */
  pick = (card: DecisionCard, choiceId: string): void => {
    this.picks = new Map(this.picks).set(card.id, { revision: card.revision, choiceId });
    this.changed();
  };

  /**
   * What the controls in the card's own HTML say now; null when it couldn't be
   * drawn. What the person set is kept on the device until the card is finished,
   * also when it couldn't be drawn this time.
   */
  fill = (card: DecisionCard, said: DecisionCardFilled | null): void => {
    const known = decisionCardFill(card, { filled: this.filled });
    // Drawn again, it has what the person had set, so it is still theirs.
    const edited = known?.edited === true || said?.edited === true;
    const now: DecisionCardFill = {
      ...(said ?? known ?? { fields: {}, said: "", lines: [], problem: null }),
      edited,
      failed: said === null,
      revision: card.revision,
    };
    if (JSON.stringify(known) === JSON.stringify(now)) return;
    this.filled = new Map(this.filled).set(card.id, now);
    if (edited && said) {
      this.write((stored) => ({ ...stored, filled: { ...stored.filled, [card.id]: now } }));
    }
    this.changed();
  };

  /**
   * The person's press or swipe on this card begins. The card and what its controls
   * say now is what they read, so that is what they answer, also when the press itself
   * makes the page change them. Null for a key, which acts at once.
   */
  press = (card: DecisionCard | null): void => {
    this.pressed = card && { card, fill: this.fillNow(card), until: Infinity };
  };

  /** Their finger is up; what it did comes right after. */
  release = (): void => {
    if (this.pressed) this.pressed.until = Date.now() + PRESS_LASTS_MS;
  };

  /** A phone calls the press off when it becomes a swipe, which can last longer. */
  swiping = (on: boolean): void => {
    if (!this.pressed) return;
    this.pressed.swiping = on;
    if (!on) this.release();
  };

  private fillNow(card: DecisionCard): DecisionCardFill | null {
    return decisionCardFill(card, { filled: this.filled });
  }

  /** The card and what its controls said when the person last looked before acting. */
  private inView(card: DecisionCard): { card: DecisionCard; fill: DecisionCardFill | null } {
    const { pressed } = this;
    return pressed?.card.id === card.id && (pressed.swiping || Date.now() <= pressed.until)
      ? pressed
      : { card, fill: this.fillNow(card) };
  }

  /** The person starts speaking an answer to this card. */
  speak = (card: DecisionCard): void => {
    this.speech = { card, send: null };
  };

  /** What they are saying goes out once it is written down. */
  sendSpeech = (): void => {
    if (this.speech) this.speech.send = { fill: this.inView(this.speech.card).fill };
  };

  /** They left it, or threw it away: what is still written down stays on the card. */
  endSpeech = (): void => {
    this.speech = null;
  };

  /**
   * What they said is written down on this card. When it is to be sent, this
   * is the card it answers, as it was when they began to speak; else null.
   */
  spokenTo = (cardId: string): DecisionCard | null => {
    const { speech } = this;
    if (!speech?.send || speech.card.id !== cardId) return null;
    this.speech = null;
    this.pressed = {
      card: speech.card,
      fill: speech.send.fill,
      until: Date.now() + PRESS_LASTS_MS,
    };
    return speech.card;
  };

  /**
   * Answer a card or put it away. It leaves the stack at once and is sent when
   * the time to undo it has passed; the one before it is sent now.
   *
   * `on` is the version the person had in front of them, or the one they pressed
   * just before. When the agent has changed it since, nothing is sent: what they wrote stays on the card, they
   * are told, and this returns false.
   *
   * What they had written on the card goes along with a button, so nobody says
   * yes to something with a condition that the agent never gets. So does what
   * the card's own controls say: always with a yes, and with their own words when
   * they changed something. A no takes nothing along.
   *
   * Their version of the card's draft goes with a yes and with their own words. One
   * that can't be sent holds both back, and the card says why.
   */
  move = (on: DecisionCard, given: DecisionCardMove): boolean => this.hold(on, given)?.() ?? false;

  /**
   * {@link move} in two steps, for an answer that has to wait for something: what the
   * person pressed is settled now, with the version, the words and the values they
   * had in front of them, and the returned function answers with exactly that. Null
   * when the card can't be answered this way.
   */
  hold = (on: DecisionCard, given: DecisionCardMove): (() => boolean) | null => {
    const written = this.draft(on.id).trim();
    // The agent may have changed the card while it was pressed.
    const { card, fill } = this.inView(on);
    this.pressed = null;
    let move = given;
    if (move.kind === "answer") {
      const yes = move.answer === "yes" || move.answer === "choice";
      if (yes && decisionCardHeldBack(card, fill)) return null;
      if (!move.text && written) move = { ...move, text: written };
      if (fill && !fill.failed && (yes || (move.answer === "words" && fill.edited))) {
        const { fields, said } = fill;
        if (Object.keys(fields).length > 0) move = { ...move, fields, fieldsSaid: said };
      }
      if (yes || move.answer === "words") {
        const draft = decisionCardDraftVersion(card, this.options.subjectId);
        if (draft === undefined) return null;
        if (draft) move = { ...move, draft };
      }
    }
    return () => this.goThrough(card, move);
  };

  private goThrough(card: DecisionCard, move: DecisionCardMove): boolean {
    const known = this.loaded?.cards.find((each) => each.id === card.id);
    if (known && !sameVersion(known, card)) {
      if (wordsOf(move)) this.setDraft(card.id, wordsOf(move));
      if (move.kind === "away" || move.kind === "dismiss") {
        this.notice = { key: ++this.noticeKey, card: known, kind: "changed" };
      } else {
        const id = crypto.randomUUID();
        this.lose({ id, cardId: card.id, move, asked: askedBy(card) }, { kind: "changed" });
      }
      this.changed();
      return false;
    }
    this.flush();
    const next = nextDecisionCard(this.getSnapshot().waiting, card.id, this.passed);
    const unsent: UnsentDecisionCardMove = {
      id: crypto.randomUUID(),
      workspaceId: card.workspaceId,
      cardId: card.id,
      revision: card.revision,
      move,
      asked: askedBy(card),
      ...(isRequestCard(card) && move.kind !== "away"
        ? { request: { sessionId: card.sessionId, request: card.request } }
        : {}),
      sendAt: Date.now() + DECISION_CARD_UNDO_MS,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    this.keep((moves) => [...moves.filter((each) => each.cardId !== card.id), unsent]);
    this.latestId = unsent.id;
    this.moved.set(unsent.id, card);
    this.setAccessGiven(unsent, Infinity);
    closeDecisionCardDraft(card.id, this.options.subjectId);
    // Put away, the card keeps them.
    if (wordsOf(move)) this.setDraft(card.id, "");
    if (this.currentId === card.id) this.currentId = next?.id ?? null;
    if (this.changingId === card.id) this.changingId = null;
    this.notice = null;
    this.schedule(unsent);
    this.changed();
    return true;
  }

  /**
   * Whether the answer to this card went out: true once its chat has it, false
   * when the person took it back or it was refused. For the chat's own form,
   * which keeps what was typed until its answer counts.
   */
  sent = (cardId: string): Promise<boolean> => {
    const move = this.moves.find((each) => each.cardId === cardId);
    if (!move) return Promise.resolve(false);
    return new Promise((resolve) => {
      this.waiters.set(move.id, [...(this.waiters.get(move.id) ?? []), resolve]);
    });
  };

  /** Take the last move back; its card is on screen again. */
  undo = (): DecisionCard | null => {
    const { undoable } = this.getSnapshot();
    if (!undoable) return null;
    this.forget(undoable);
    const words = wordsOf(undoable.move);
    if (words) this.setDraft(undoable.cardId, words);
    const card = this.loaded?.cards.find((each) => each.id === undoable.cardId);
    if (card?.state === "assumed") this.changingId = card.id;
    else this.currentId = undoable.cardId;
    // It was answered where the filter didn't hide it.
    if (card) this.reveal(card);
    if (card && card.revision !== undoable.revision) {
      this.notice = { key: ++this.noticeKey, card, kind: "changed" };
    }
    this.changed();
    return this.getSnapshot().current;
  };

  /** Bring a card that was put away back now, on screen. Rejects as {@link takeBack} does. */
  bringBack = async (card: DecisionCard): Promise<void> => {
    const unsent = this.moves.find((move) => move.cardId === card.id);
    if (unsent && !this.sending.has(unsent.id)) this.forget(unsent);
    else {
      try {
        this.replace(await this.options.client.updateDecisionCard(card, { awayUntil: null }));
      } catch (error) {
        if (await this.hasLeft(card, error)) return;
        throw error;
      }
    }
    this.currentId = card.id;
    this.changed();
  };

  /**
   * Take back an answer an agent gave for the person: the agent is told, and
   * the card is on screen to be answered. When something else stands by now,
   * the person hears what. Rejects when it wasn't taken back
   * ({@link decisionCardCouldntWords}).
   */
  takeBack = async (card: DecisionCard): Promise<void> => {
    const answer = decisionCardAnsweredForYou(card, this.options.subjectId);
    if (!answer) return;
    let now: DecisionCard;
    try {
      now = await this.options.client.takeBackDecisionCardAnswer(card, answer.id);
    } catch (error) {
      const refused = refusal(error);
      const conflict = refused && conflictOf(refused);
      if (!conflict) {
        if (await this.hasLeft(card, error)) return;
        throw error;
      }
      now = conflict.card;
    }
    this.replace(now);
    // That line was about the answer they just had taken back.
    if (this.notice?.card.id === card.id && this.notice.kind === "answered_for_you") {
      this.notice = null;
    }
    const instead = this.standsInstead(now, card, answer);
    if (instead) this.notice = { key: ++this.noticeKey, card: now, ...instead };
    if (now.state === "waiting") {
      this.reveal(now);
      this.changingId = null;
      this.currentId = now.id;
    } else if (now.state === "assumed") this.changingId = now.id;
    this.changed();
  };

  /** What stands on a card by now other than the answer that was to be taken back. */
  private standsInstead(now: DecisionCard, before: DecisionCard, answer: DecisionCardAnswer) {
    if (now.state === "withdrawn") return { kind: "withdrawn" } as const;
    if (now.state === "waiting" || now.state === "away") {
      return sameVersion(now, before) ? null : ({ kind: "changed" } as const);
    }
    if (now.state === "assumed") {
      return now.assumed && now.assumed.at !== before.assumed?.at
        ? ({ kind: "assumed", pick: now.assumed.pick } as const)
        : null;
    }
    const last = now.answers.at(-1);
    if (!last || last.id === answer.id) return null;
    return last.by.subjectId === this.options.subjectId && !last.agentSessionId
      ? ({ kind: "answered_by_you", ...givenOf(last) } as const)
      : this.answeredBy(last);
  }

  /** The server doesn't know this card any more, as when its chat is gone: it leaves, and the person hears. */
  private async hasLeft(card: DecisionCard, error: unknown): Promise<boolean> {
    if (refusal(error)?.status !== 404) return false;
    await this.refresh();
    if (this.stopped || this.loaded?.cards.some((each) => each.id === card.id)) return false;
    this.notice = { key: ++this.noticeKey, card, kind: "withdrawn" };
    this.changed();
    return true;
  }

  /** Send what can still be undone now: the person is leaving, or has moved on. */
  flush = (): void => {
    const latest = this.undoable();
    if (!latest) return;
    const now = { ...latest, sendAt: 0 };
    this.keep((moves) => moves.map((each) => (each.id === latest.id ? now : each)));
    void this.send(now);
  };

  /** Try delayed answers again now, for example when the connection is back. */
  retry = (): void => {
    for (const move of this.moves) if (move.sendAt <= Date.now()) void this.send(move);
  };

  /** What the person wrote on this card before and has not sent. */
  draft = (cardId: string): string => this.drafts.get(cardId) ?? "";

  /** On how many cards the person has answered or written something that hasn't been sent. */
  unsentCount = (): number => {
    const delayed = this.moves.filter((move) => move.delayed).map((move) => move.cardId);
    const changed = changedDecisionCardDrafts(this.options.subjectId).map(({ cardId }) => cardId);
    return new Set([...delayed, ...this.drafts.keys(), ...changed]).size;
  };

  setDraft = (cardId: string, text: string): void => {
    if ((this.drafts.get(cardId) ?? "") === text) return;
    if (text) this.drafts.set(cardId, text);
    else this.drafts.delete(cardId);
    this.keepDrafts((stored) => {
      if (text) stored[cardId] = text;
      else delete stored[cardId];
    });
  };

  /** Change the stored drafts; another window of the app may have some too. */
  private keepDrafts(change: (stored: Record<string, string>) => void): void {
    const { storage } = this.options;
    if (!storage) return;
    try {
      const stored = this.readDrafts();
      change(stored);
      if (Object.keys(stored).length === 0) storage.removeItem(this.draftsKey);
      else storage.setItem(this.draftsKey, JSON.stringify(stored));
    } catch {
      // Full or closed storage: they are still here while the app is open.
    }
  }

  /** Words on a card that no longer waits for an answer have nowhere to go, nor has what was set on it. */
  private forgetOldDrafts(): void {
    if (!this.loaded?.enabled) return;
    const open = new Set(
      this.loaded.cards.flatMap((card) =>
        card.state === "done" || card.state === "withdrawn" ? [] : [card.id],
      ),
    );
    for (const cardId of this.drafts.keys()) if (!open.has(cardId)) this.setDraft(cardId, "");
    const done = [...this.filled.keys()].filter((cardId) => !open.has(cardId));
    if (done.length === 0) return;
    const rest = (fills: Iterable<[string, DecisionCardFill]>) =>
      [...fills].filter(([cardId]) => !done.includes(cardId));
    this.filled = new Map(rest(this.filled));
    this.write((stored) => ({
      ...stored,
      filled: Object.fromEntries(rest(Object.entries(stored.filled ?? {}))),
    }));
  }

  /**
   * A draft they changed on a card nobody can answer that way any more: they hear
   * that it wasn't sent, and can copy it.
   */
  private tellUnsentVersions(before: readonly DecisionCard[]): void {
    if (!this.loaded?.enabled) return;
    const { cards } = this.loaded;
    const { subjectId } = this.options;
    for (const { cardId, mine, reviewId } of changedDecisionCardDrafts(subjectId)) {
      const now = cards.find((card) => card.id === cardId);
      const open = now?.state === "waiting" || now?.state === "away";
      if (open && now.draftEditable) continue;
      // Its own answer is still on its way, and says what becomes of it.
      if (this.moves.some((move) => move.cardId === cardId)) continue;
      const card = now ?? before.find((each) => each.id === cardId);
      dropDecisionCardDraft(cardId, subjectId);
      addUnsentToolReview({
        id: reviewId,
        scope: card?.sessionId,
        outcome: "changed",
        review: null,
        cardOf: subjectId,
        mine,
      });
    }
  }

  dismissNotice = (): void => {
    if (!this.notice) return;
    this.notice = null;
    this.changed();
  };

  stop = (): void => {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  };

  private schedule(move: UnsentDecisionCardMove, delayMs = move.sendAt - Date.now()): void {
    clearTimeout(this.timers.get(move.id));
    this.timers.set(
      move.id,
      setTimeout(() => void this.send(move), Math.max(0, delayMs)),
    );
  }

  /** Which chats' other cards don't offer the access again. Null when nothing was given after all. */
  private setAccessGiven({ move, request }: UnsentDecisionCardMove, at: number | null): void {
    if (move.kind !== "approval" || !move.access || !request) return;
    const given = new Map(this.accessGiven);
    if (at === null) given.delete(request.sessionId);
    else given.set(request.sessionId, at);
    this.accessGiven = given;
  }

  private forget(move: UnsentDecisionCardMove, sent = false): void {
    this.setAccessGiven(move, null);
    clearTimeout(this.timers.get(move.id));
    this.timers.delete(move.id);
    this.tries.delete(move.id);
    this.moved.delete(move.id);
    for (const tell of this.waiters.get(move.id) ?? []) tell(sent);
    this.waiters.delete(move.id);
    this.keep((moves) => moves.filter((each) => each.id !== move.id));
  }

  private replace(card: DecisionCard): void {
    // A read that started before this may not have it yet.
    this.reads += 1;
    // Before the first read there is no stack to put it in; that read brings it.
    if (!this.loaded) return;
    const { cards } = this.loaded;
    this.loaded = {
      ...this.loaded,
      cards: cards.some((each) => each.id === card.id)
        ? cards.map((each) => (each.id === card.id ? withDraftAsKnown(card, each) : each))
        : [...cards, card],
    };
  }

  private send(move: UnsentDecisionCardMove): Promise<void> {
    const sending = this.sending.get(move.id);
    if (sending) return sending;
    clearTimeout(this.timers.get(move.id));
    this.timers.delete(move.id);
    if (this.stopped) return Promise.resolve();
    if (this.goneElsewhere(move)) {
      this.forget(move);
      this.changed();
      return this.refresh();
    }
    const run = this.deliver(move).finally(() => {
      this.sending.delete(move.id);
    });
    this.sending.set(move.id, run);
    // The time to undo it is over.
    this.changed();
    return run;
  }

  private async deliver({ id, move, ...unsent }: UnsentDecisionCardMove): Promise<void> {
    if (move.kind === "question" || move.kind === "approval") {
      const { workspaceId, request } = unsent;
      const entry = this.moves.find((each) => each.id === id);
      if (entry && request) return this.deliverToChat(entry, { workspaceId, ...request }, move);
      if (entry) this.forget(entry);
      return;
    }
    const { client } = this.options;
    const target = { workspaceId: unsent.workspaceId, id: unsent.cardId };
    const entry = this.moves.find((each) => each.id === id);
    try {
      const card =
        move.kind === "away"
          ? await client.updateDecisionCard(target, { awayUntil: move.until })
          : move.kind === "dismiss"
            ? unsent.request
              ? await client.updateDecisionCard(target, { dismissed: true })
              : await client.answerDecisionCard(target, {
                  answerId: id,
                  revision: unsent.revision,
                  answer: "seen",
                })
            : await client.answerDecisionCard(target, {
                answerId: id,
                revision: unsent.revision,
                answer: move.answer,
                ...(move.choiceId === undefined ? {} : { choiceId: move.choiceId }),
                ...(move.text ? { text: move.text } : {}),
                ...(move.fields ? { fields: move.fields } : {}),
                ...(move.fieldsSaid ? { fieldsSaid: move.fieldsSaid } : {}),
                ...(move.draft ? { draft: move.draft } : {}),
                ...(move.dictationRecordingIds?.length
                  ? { dictationRecordingIds: move.dictationRecordingIds }
                  : {}),
                ...(unsent.timeZone ? { timeZone: unsent.timeZone } : {}),
              });
      if (entry) this.forget(entry, true);
      if (move.kind !== "away") dropDecisionCardDraft(unsent.cardId, this.options.subjectId);
      this.replace(card);
      this.changed();
    } catch (error) {
      if (this.stopped) return;
      const refused = refusal(error);
      if (!refused) return this.delay(id);
      const conflict = conflictOf(refused);
      const card =
        conflict?.card ?? this.loaded?.cards.find((each) => each.id === unsent.cardId) ?? null;
      if (move.kind === "answer") {
        const instead = this.insteadOf(card, conflict, refused);
        const last = card?.answers.at(-1);
        // The same answer from another device of theirs counts.
        if (instead.kind !== "answered" || !instead.mine || !last || !sameAnswer(last, move)) {
          this.lose({ id, cardId: unsent.cardId, move, asked: unsent.asked }, instead);
          // What they wrote is still there when they look at the card again.
          if (move.text) this.setDraft(unsent.cardId, move.text);
        }
        // Told with it, where the card won't be asked again.
        if (instead.kind === "answered" || instead.kind === "withdrawn") {
          dropDecisionCardDraft(unsent.cardId, this.options.subjectId);
        }
      } else if (card) this.tell(card, conflict, refused);
      if (entry) this.forget(entry);
      if (conflict) this.replace(conflict.card);
      this.changed();
      void this.refresh();
    }
  }

  /** Answer a question or an approval in its chat, which is where it is settled. */
  private async deliverToChat(
    entry: UnsentDecisionCardMove,
    at: RequestAddress,
    move: RequestMove,
  ): Promise<void> {
    const { client, subjectId } = this.options;
    const card =
      this.loaded?.cards.find((each) => each.id === entry.cardId) ?? this.moved.get(entry.id);
    let failure: unknown = null;
    const access = move.kind === "approval" && move.access === true;
    const send = () => sendRequestMove(client, at, move, entry.id);
    try {
      // Without an answer nobody knows whether both were done. The same id again
      // does them now, or returns what was done.
      const sent = access
        ? await send().catch((error) => (refusal(error) ? Promise.reject(error) : send()))
        : await send();
      if (sent) {
        this.settle(entry, card, move);
        return this.changed();
      }
    } catch (error) {
      if (this.stopped) return;
      failure = error;
      // A question's answer waits for the connection. An approval, or a secret, doesn't.
      if (!refusal(error) && !sentOnce(move)) return this.delay(entry.id);
    }
    if (move.kind === "approval" && move.edits) {
      const became = await this.versionOf(at, move, entry.id, failure);
      if (this.stopped) return;
      if (became === "sent") {
        this.settle(entry, card, move);
        return this.changed();
      }
      if (became === "told") return await this.letGo(entry);
    }
    const outcome = await readDecisionCardRequestOutcome(client, at).catch(() => undefined);
    // Approved elsewhere is what they asked for only if the chat has the access too.
    const counts = !access || (await chatHasAccess(client, at).catch(() => false));
    if (this.stopped) return;
    if (outcome && !(move.kind === "approval" && move.edits)) {
      if (isOwnOutcome(outcome, move, subjectId) && counts) {
        this.settle(entry, card, move);
        this.changed();
        return void this.refresh();
      }
    }
    // Refused while it waits: what the person changed is no longer what is asked.
    const changed =
      outcome === null &&
      move.kind === "approval" &&
      move.edits &&
      refusal(failure)?.status === 409;
    this.lose(entry, changed ? { kind: "changed" } : insteadOfRequest(outcome, failure, subjectId));
    // It waits again, with what they wrote.
    if (!outcome && move.words) this.setDraft(entry.cardId, move.words);
    // Theirs from another device: that is the answer the agent has.
    if (outcome?.kind === "answered" && outcome.by === subjectId) {
      this.settle(entry, card, move, outcome.answer);
    } else if (outcome) return await this.letGo(entry);
    else this.forget(entry);
    this.changed();
    void this.refresh();
  }

  /** The card was settled by somebody else: it doesn't come back for the moment until a read says so. */
  private async letGo(entry: UnsentDecisionCardMove): Promise<void> {
    this.changed();
    await this.refresh();
    this.forget(entry);
    this.changed();
  }

  /**
   * What became of the person's own version of an email that didn't get through.
   * "told" where the notice about unsent versions says it, with what was sent
   * instead; null where the card still waits, or nobody could say.
   */
  private async versionOf(
    at: RequestAddress,
    move: Extract<RequestMove, { kind: "approval" }>,
    id: string,
    failure: unknown,
  ): Promise<"sent" | "told" | null> {
    const { client } = this.options;
    const { sessionId, workspaceId } = at;
    const { sourceKey } = at.request;
    let cause: unknown = failure ?? new OpenGeniApiError(409, "{}");
    if (!refusal(cause)) {
      // The connection went, perhaps after it was taken. Approved alone wouldn't say whose
      // version it was; the server knows this very answer again.
      try {
        if (await sendRequestMove(client, at, move, id)) return "sent";
        cause = new OpenGeniApiError(409, "{}");
      } catch (error) {
        cause = error;
      }
    }
    const told = await settleEditConflict({
      id: sourceKey,
      scope: sessionId,
      cause,
      loadReview: () => client.getToolActionReview(workspaceId, sessionId, sourceKey),
    });
    if (told) return "told";
    // The stack tells it itself, so it isn't told twice.
    dismissUnsentToolReview(sourceKey);
    return null;
  }

  /** The chat has the answer: the card is behind them, and no late read brings it back. */
  private settle(
    entry: UnsentDecisionCardMove,
    card: DecisionCard | undefined,
    move: RequestMove,
    /** What the agent got, when that is not what was pressed here. */
    given?: DecisionCardRequestAnswered,
  ): void {
    this.forget(entry, !given);
    if (!given) this.setAccessGiven(entry, Date.now());
    // Said as on every other device: "Approved", whatever the button was called.
    const answer = given ?? (move.kind === "approval" ? approvalAnswered(move) : undefined);
    this.reads += 1;
    // Their version is not offered again, also where the card is gone from the screen.
    if (move.kind === "approval" && entry.request) {
      settleToolReviewDraft(entry.request.request.sourceKey);
    }
    if (!card || !isRequestCard(card)) return;
    const now = new Date().toISOString();
    const by = { subjectId: this.options.subjectId, label: "" };
    this.answered.set(requestKey(card), {
      ...card,
      state: "done",
      updatedAt: now,
      answers: [
        {
          id: entry.id,
          revision: card.revision,
          by,
          agentSessionId: null,
          answer: "words",
          choiceId: null,
          said: move.said,
          createdAt: now,
        },
      ],
    });
    if (answer) this.given = new Map(this.given).set(entry.id, answer);
    for (const key of this.answered.keys()) {
      if (this.answered.size <= ANSWERED_MAX) break;
      this.answered.delete(key);
    }
  }

  /** This answer didn't count: the person hears what they gave, and what happened instead. */
  private lose(
    { id, cardId, asked, move }: Pick<UnsentDecisionCardMove, "id" | "cardId" | "asked" | "move">,
    instead: DecisionCardInstead,
  ): void {
    const card = this.moved.get(id) ?? this.loaded?.cards.find((each) => each.id === cardId);
    const at = card ? { sessionId: card.sessionId } : {};
    const entry = { id, cardId, asked, move, instead, ...at };
    this.keepLost((lost) => [...lost.filter((each) => each.id !== id), entry].slice(-LOST_MAX));
    // It says more than the line about the same card.
    this.notice = null;
  }

  /** The person has seen that this answer didn't count. */
  dismissLost = (id: string): void => {
    if (!this.lost.some((each) => each.id === id)) return;
    this.keepLost((lost) => lost.filter((each) => each.id !== id));
    this.changed();
  };

  /** Say what became of a question or an approval that left without the person. */
  private tellOutcome(card: DecisionCard, outcome: DecisionCardRequestOutcome): void {
    const base = { key: ++this.noticeKey, card };
    if (outcome.kind === "answered") {
      this.notice = { ...base, kind: "settled", answer: outcome.answer };
    } else if (outcome.kind === "expired") this.notice = { ...base, kind: "expired" };
    else this.notice = { ...base, kind: "withdrawn" };
  }

  /** The question or approval on screen left without the person: its chat knows why. */
  private async tellWhatBecameOfRequest(shown: RequestCard): Promise<void> {
    // The others leave when the person does what they ask, wherever they do it.
    if (!answeredOnCard(shown)) return;
    const { client, subjectId } = this.options;
    this.asking.add(shown);
    const outcome = await readDecisionCardRequestOutcome(client, shown).catch(() => null);
    this.asking.delete(shown);
    if (this.stopped) return;
    if (outcome && !(outcome.kind === "answered" && outcome.by === subjectId)) {
      this.tellOutcome(shown, outcome);
    }
    this.changed();
  }

  /** The card on screen changed or left without the person: say so. */
  private tellWhatBecameOf(shown: DecisionCard): void {
    const now = this.loaded?.cards.find((card) => card.id === shown.id);
    if (!now && isRequestCard(shown)) return void this.tellWhatBecameOfRequest(shown);
    const last = now?.answers.at(-1);
    const base = { key: this.noticeKey + 1, card: now ?? shown };
    if (now?.state === "waiting") {
      if (sameVersion(now, shown)) return;
      this.notice = { ...base, kind: "changed" };
    } else if (now?.state === "assumed") {
      if (shown.state === "assumed" || !now.assumed) return;
      this.notice = { ...base, kind: "assumed", pick: now.assumed.pick };
    } else if (!now || now.state === "withdrawn") this.notice = { ...base, kind: "withdrawn" };
    else if (now.state === "away" || !last) return;
    else if (last.by.subjectId !== this.options.subjectId || last.agentSessionId) {
      this.notice = { ...base, ...this.answeredBy(last) };
    } else return;
    this.noticeKey += 1;
  }

  /** Who answered a card before the person did: an agent for them, or somebody else. */
  private answeredBy(last: DecisionCardAnswer) {
    return last.agentSessionId && last.by.subjectId === this.options.subjectId
      ? ({ kind: "answered_for_you", ...givenOf(last) } as const)
      : ({ kind: "answered", by: last.by.label, ...givenOf(last) } as const);
  }

  /** What happened to this card instead of the person's answer. */
  private insteadOf(
    card: DecisionCard | null,
    conflict: DecisionCardConflict | null,
    error: OpenGeniApiError,
  ): DecisionCardInstead {
    const last = conflict?.reason === "answered" ? card?.answers.at(-1) : undefined;
    if (last) {
      const own = last.by.subjectId === this.options.subjectId;
      const agent = own && last.agentSessionId !== null;
      return {
        kind: "answered",
        mine: own && !agent,
        agent,
        by: last.by.label,
        given: givenOf(last),
      };
    }
    if (conflict?.reason === "changed") return { kind: "changed" };
    // Gone, or its chat is: nothing waits for an answer any more.
    if (conflict?.reason === "withdrawn" || error.status === 404) {
      return { kind: "withdrawn", because: card?.withdrawnBecause ?? null };
    }
    return { kind: "refused", message: refusalWords(error) };
  }

  /** Say once why a card wasn't put away. */
  private tell(
    card: DecisionCard,
    conflict: DecisionCardConflict | null,
    error: OpenGeniApiError,
  ): void {
    const base = { key: ++this.noticeKey, card };
    const last = card.answers.at(-1);
    if (conflict?.reason === "answered" && last) {
      this.notice = { ...base, ...this.answeredBy(last) };
    } else if (conflict?.reason === "changed") this.notice = { ...base, kind: "changed" };
    // Gone, or its chat is: nothing waits for an answer any more.
    else if (conflict?.reason === "withdrawn" || error.status === 404) {
      this.notice = { ...base, kind: "withdrawn" };
    } else this.notice = { ...base, kind: "refused", message: refusalWords(error) };
  }

  private delay(id: string): void {
    const tries = this.tries.get(id) ?? 0;
    this.tries.set(id, tries + 1);
    this.keep((moves) => moves.map((each) => (each.id === id ? { ...each, delayed: true } : each)));
    const move = this.moves.find((each) => each.id === id);
    if (move) this.schedule(move, RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]!);
    this.changed();
  }
}

/** What happened to a question or an approval instead. `undefined`: its chat couldn't be read. */
function insteadOfRequest(
  outcome: DecisionCardRequestOutcome | null | undefined,
  failure: unknown,
  subjectId: string,
): DecisionCardInstead {
  const refused = failure ? refusal(failure) : null;
  if (outcome?.kind === "answered") {
    const mine = outcome.by === subjectId;
    return { kind: "answered", mine, agent: false, by: null, given: outcome.answer };
  }
  if (outcome?.kind === "expired") return { kind: "expired" };
  if (outcome?.kind === "gone" || refused?.status === 404) {
    return { kind: "withdrawn", because: null };
  }
  return refused ? { kind: "refused", message: refusalWords(refused) } : { kind: "not_sent" };
}

/** The calendar days between two moments, in the person's own time zone. */
function daysBetween(from: Date, to: Date): number {
  return Math.round((dayAt(to, 0, 12).getTime() - dayAt(from, 0, 12).getTime()) / 86_400_000);
}

export function decisionCardTime(when: Date, t: OpenGeniText): string {
  return new Intl.DateTimeFormat(t.locale, { timeStyle: "short" }).format(when);
}

/** "tomorrow at 08:00", "Friday at 08:00", "Mon 2 February at 08:00": for the middle of a sentence. */
export function decisionCardWhen(when: Date, t: OpenGeniText, now = new Date()): string {
  const time = decisionCardTime(when, t);
  const days = daysBetween(now, when);
  if (days === 0) return t("decisionCards.todayAtTime", { time });
  if (days === 1) return t("decisionCards.tomorrowAtTime", { time });
  const day = new Intl.DateTimeFormat(
    t.locale,
    days > 1 && days < 7
      ? { weekday: "long" }
      : {
          weekday: "short",
          day: "numeric",
          month: "long",
          ...(when.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
        },
  ).format(when);
  return t("decisionCards.dayAtTime", { day, time });
}

const PRIORITY_WORDS = {
  5: "decisionCards.priorityNow",
  4: "decisionCards.priorityToday",
  3: "decisionCards.priorityWorkIsWaiting",
  2: "decisionCards.priorityNoHurry",
  1: "decisionCards.goodToKnow",
} as const satisfies Record<DecisionCardPriority, string>;

/** What a level says about waiting: "Now", "Today", "Work is waiting". */
export function decisionCardPriorityWords(priority: DecisionCardPriority, t: OpenGeniText): string {
  return t(PRIORITY_WORDS[priority]);
}

/** The button of a card that only tells something. */
const seenLabel = (card: Pick<DecisionCardAsked, "yesLabel">, t: OpenGeniText): string =>
  card.yesLabel === "Yes" ? t("decisionCards.gotIt") : card.yesLabel;

/**
 * The way to say yes to a card: its button and what it sends. The move is null
 * while a choice is missing, and on a card that only words can answer
 * (`wordsOnly`), which has no such button.
 */
export function decisionCardYes(
  card: DecisionCardAsked,
  choiceId: string | null,
  t: OpenGeniText,
  /** Its own controls hold a yes back ({@link decisionCardHeldBack}). */
  heldBack = false,
): { label: string; move: DecisionCardMove | null } {
  if (card.kind === "fyi") {
    return {
      label: seenLabel(card, t),
      move: { kind: "answer", answer: "seen" },
    };
  }
  if (card.wordsOnly) return { label: "", move: null };
  if (card.choices.length === 0) {
    return { label: card.yesLabel, move: heldBack ? null : { kind: "answer", answer: "yes" } };
  }
  const choice = card.choices.find((each) => each.id === (choiceId ?? card.suggestedChoiceId));
  return choice
    ? {
        label: t("decisionCards.pickLabel", { label: choice.label }),
        move: heldBack ? null : { kind: "answer", answer: "choice", choiceId: choice.id },
      }
    : { label: t("decisionCards.noAnswerYet"), move: null };
}

/**
 * The choice that has to have been on screen before a swipe to the right (or
 * its key) answers: the one it would send, or the first while none is picked.
 * The button names its choice, so it never waits.
 */
export function decisionCardSwipeShows(
  card: DecisionCardAsked,
  choiceId: string | null,
): string | null {
  if (card.kind !== "decision") return null;
  return (card.choices.find((each) => each.id === choiceId) ?? card.choices[0])?.id ?? null;
}

/** The way to say no, when the card has one. */
export function decisionCardNo(
  card: DecisionCard,
): { label: string; move: DecisionCardMove } | null {
  return card.kind === "decision" && card.noLabel
    ? { label: card.noLabel, move: { kind: "answer", answer: "no" } }
    : null;
}

/**
 * Whether a card can be closed without an answer: an agent's decision, an account to
 * connect or a paused goal. An FYI has its own button for that, and a question or an
 * approval is skipped or declined, since its agent stands still until it is settled.
 */
export function decisionCardDismissible(card: DecisionCard): boolean {
  if (card.state !== "waiting") return false;
  const kind = card.request?.kind;
  return kind ? kind === "access" || kind === "goal_paused" : card.kind === "decision";
}

/**
 * Whether the no button is the one that stands out: the agent suggests it, and
 * the person has not picked a choice since. The buttons keep their places.
 */
export function decisionCardLeansNo(card: DecisionCardAsked, choiceId: string | null): boolean {
  return (
    card.kind === "decision" &&
    card.noLabel !== null &&
    choiceId === "no" &&
    !card.choices.some((each) => each.id === "no")
  );
}

/** What the person did, in the words they pressed, wrote or said. */
export function decisionCardMoveWords(
  card: DecisionCardAsked,
  move: DecisionCardMove,
  t: OpenGeniText,
): string {
  if (move.kind === "question" || move.kind === "approval") return move.said;
  if (move.kind === "dismiss") return t("decisionCards.dismissed");
  if (move.kind === "away") {
    return t("decisionCards.bringItBackWhen", { when: decisionCardWhen(new Date(move.until), t) });
  }
  const changed = move.draft && t("decisionCards.withYourChanges");
  if (move.answer === "words") return buttonAndWords(move.text ?? "", changed ?? "", t);
  const said = [changed, move.fieldsSaid, move.text].filter(Boolean).join(". ");
  const button =
    move.answer === "no"
      ? (card.noLabel ?? t("decisionCards.no"))
      : decisionCardYes(card, move.choiceId ?? null, t).label;
  return buttonAndWords(button, said, t);
}

/**
 * An answer the server has, as one sentence. It keeps the words a paragraph below the
 * button. `whole` where people look back: with the text they approved, when it was
 * changed first.
 */
function saidWords(
  card: Pick<DecisionCardAsked, "kind" | "yesLabel">,
  given: DecisionCardGiven,
  t: OpenGeniText,
  whole = false,
): string {
  const said = answerWords(card, given, t);
  if (!given.draft) return said;
  const { subject, text, to } = given.draft;
  const changed = whole
    ? t("decisionCards.changedTo", { text: [to, subject, text].filter(Boolean).join(" · ") })
    : t("decisionCards.withChanges");
  return buttonAndWords(said, changed, t);
}

function answerWords(
  card: Pick<DecisionCardAsked, "kind" | "yesLabel">,
  given: DecisionCardGiven,
  t: OpenGeniText,
): string {
  // The server keeps only what they added.
  if (given.answer === "seen") {
    return card.kind === "decision"
      ? t("decisionCards.dismissed")
      : buttonAndWords(seenLabel(card, t), given.said, t);
  }
  const end = given.said.indexOf("\n\n");
  if (end < 0 || given.answer === "words") return given.said;
  const words = given.said.slice(end + 2).replaceAll("\n\n", ". ");
  return buttonAndWords(given.said.slice(0, end), words, t);
}

/** Which way a card leaves: yes right, no left, words up, and put away down. */
export type DecisionCardWay = "right" | "left" | "up" | "down";

export function decisionCardWay(move: DecisionCardMove): DecisionCardWay {
  if (move.kind === "away" || move.kind === "dismiss") return "down";
  if (move.kind === "question") return move.no ? "left" : "right";
  if (move.kind === "approval") return move.decision === "approve" ? "right" : "left";
  if (move.answer === "words") return "up";
  return move.answer === "no" ? "left" : "right";
}

/** How far a card is dragged before letting go answers it. */
export const DECISION_CARD_SWIPE_ANSWERS = 96;
/**
 * While a card is dragged, who asks fades out by the first distance and the
 * answer comes in from there to the second, so the two never overlap.
 */
export const DECISION_CARD_SWIPE_NAME_GONE = 22;
export const DECISION_CARD_SWIPE_ANSWER_SHOWN = 52;
/** A quick flick answers earlier: this far, and this fast (points per ms). */
const FLICK_DISTANCE = 36;
const FLICK_SPEED = 0.55;

/** Whether letting go here answers the card, and which way. */
export function decisionCardSwipeAnswer(dx: number, speed: number): "right" | "left" | null {
  // The phone asks on its UI thread.
  "worklet";
  const far = Math.abs(dx) >= DECISION_CARD_SWIPE_ANSWERS;
  const flicked =
    Math.abs(dx) > FLICK_DISTANCE && Math.abs(speed) > FLICK_SPEED && speed > 0 === dx > 0;
  if (!far && !flicked) return null;
  return dx > 0 ? "right" : "left";
}

/** What fits on the one line under the cards. */
const HINT_FITS = 52;

/** Told until the first swipe: what each way does on this card. Empty when nothing answers. */
export function decisionCardSwipeHint(
  card: DecisionCard,
  choiceId: string | null,
  t: OpenGeniText,
  heldBack = false,
): string {
  const { label: yes, move } = decisionCardYes(card, choiceId, t, heldBack);
  const no = decisionCardNo(card);
  if (card.wordsOnly && no) return t("decisionCards.swipeHintNo", { no: no.label });
  if (!move) return "";
  if (!no) return t("decisionCards.swipeHintYes", { yes });
  const hint = t("decisionCards.swipeHint", { yes, no: no.label });
  return hint.length > HINT_FITS ? t("decisionCards.swipeHintShort") : hint;
}

/** Every picture of a card, in the order it shows them. */
export function decisionCardPictures(card: DecisionCard): DecisionCardPicture[] {
  return [
    ...card.pictures,
    ...card.choices.flatMap((choice) => (choice.picture ? [choice.picture] : [])),
  ];
}

/** What it says beside a label. */
export type DecisionCardRow = { label: string; value: string };

/** What the agent suggests, what it costs and what waiting does. */
export function decisionCardAdvice(card: DecisionCard, t: OpenGeniText): DecisionCardRow[] {
  return [...decisionCardSuggestion(card, t), ...decisionCardWithoutAnswer(card, t)];
}

/** What the agent would do and its downside: on a small screen it stands before the text. */
export function decisionCardSuggestion(card: DecisionCard, t: OpenGeniText): DecisionCardRow[] {
  if (!card.suggestion) return [];
  const { downside, pick } = card.suggestion;
  return [
    { label: t("decisionCards.iSuggest"), value: pick },
    ...(downside ? [{ label: t("decisionCards.downside"), value: downside }] : []),
  ];
}

/** When it needs an answer, and what happens until then or without one. */
export function decisionCardWithoutAnswer(card: DecisionCard, t: OpenGeniText): DecisionCardRow[] {
  const rows: DecisionCardRow[] = [];
  if (card.decideBy) {
    const when = decisionCardWhen(new Date(card.decideBy), t);
    // "today at 14:30" on a line of its own.
    const value = when.charAt(0).toLocaleUpperCase(t.locale) + when.slice(1);
    rows.push({ label: t("decisionCards.answerBy"), value });
  }
  if (card.assume && card.state !== "assumed") {
    const { pick, at } = card.assume;
    const value = at
      ? t("decisionCards.otherwiseAt", { pick, when: decisionCardWhen(new Date(at), t) })
      : pick;
    rows.push({ label: t("decisionCards.otherwise"), value });
  }
  // Nothing waits for an answer to something they only read.
  if (card.ifYouWait && card.kind !== "fyi")
    rows.push({ label: t("decisionCards.ifYouWait"), value: card.ifYouWait });
  return rows;
}

/** The line that says a card goes on: its words and the edge above them. */
export const DECISION_CARD_MORE_LINE = 29;
/** What a press on it leaves in view, or a line cut in half would be missed. */
const MORE_KEEPS = 40;

/** What scrolls in a card: its height, how much shows, and how much is gone above. */
export type DecisionCardPage = { version: string; content: number; view: number; offset: number };

/**
 * Whether a card's text goes on below its edge, and whether a line there should
 * say so: until its end has been on screen once, and only where the text keeps
 * most of the room. `view` counts the line's own room too, so that the line never
 * decides about itself. `end` is what this gave last time.
 */
export function decisionCardGoesOn(
  page: DecisionCardPage,
  end: DecisionCardPage | null,
  lineHeight: number = DECISION_CARD_MORE_LINE,
): { more: boolean; line: boolean; end: DecisionCardPage | null; next: number } {
  const { content, offset, version, view } = page;
  const more = view > 0 && content - offset - view > 4;
  // A picture that has loaded, or the next question, makes it another text.
  const same = end?.version === version && Math.abs(end.content - content) <= 4;
  return {
    more,
    line: more && !same && view >= 5 * lineHeight,
    end: !more && view > 0 && content > 0 ? page : end,
    next: Math.max(0, Math.min(content - view, offset + view - lineHeight - MORE_KEEPS)),
  };
}

/** That a card goes on below its edge: `choices` are the ones down there. */
export const decisionCardMoreBelow = (choices: number, t: OpenGeniText): string =>
  choices > 0
    ? t("decisionCards.moreChoicesBelow", { count: choices })
    : t("decisionCards.moreBelow");

/**
 * What stands under a waiting card's title in the list: what waiting costs, or
 * the card's text as one plain line, without the marks of its headings and
 * quotes.
 */
export function decisionCardListLine(
  card: Pick<DecisionCard, "kind" | "body" | "ifYouWait">,
): string {
  if (card.ifYouWait !== null && card.kind !== "fyi") return card.ifYouWait;
  const unmarked = card.body.replace(/^[ \t]{0,3}(?:(?:>|#{1,6}(?=[ \t]))[ \t]*)+/gmu, "");
  return notificationPlainText(unmarked).replace(/\s+/gu, " ").trim();
}

/** Above a card that came back: what was answered last time, and by whom. */
export function decisionCardEarlierWords(
  card: DecisionCard,
  subjectId: string,
  t: OpenGeniText,
): string | null {
  const earlier = decisionCardEarlierAnswer(card);
  if (!earlier) return null;
  const said = saidWords(card, earlier, t, true);
  if (earlier.by.subjectId !== subjectId) {
    return t("decisionCards.personSaid", { name: earlier.by.label, said });
  }
  if (earlier.takenBackAt) return t("decisionCards.youTookBack", { said });
  return earlier.agentSessionId
    ? t("decisionCards.answeredForYouSaid", { said })
    : t("decisionCards.youSaid", { said });
}

/** How a card's last answer reads in the list: the person's own, or who gave it. */
export function decisionCardLastWords(
  card: DecisionCard,
  stack: Pick<DecisionStackSnapshot, "unsent" | "given">,
  subjectId: string,
  t: OpenGeniText,
): string {
  if (card.state === "withdrawn") {
    return card.withdrawnBecause || t("decisionCards.takenAway");
  }
  const move = stack.unsent.get(card.id)?.move;
  if (move) {
    const what =
      move.kind === "approval"
        ? requestAnsweredWords(approvalAnswered(move), t)
        : decisionCardMoveWords(card, move, t);
    return t("decisionCards.youWhat", { what });
  }
  if (card.state === "assumed" && card.assumed) {
    return t("decisionCards.wentWith", { pick: card.assumed.pick });
  }
  const last = card.answers.at(-1);
  if (!last) return "";
  const given = stack.given.get(last.id);
  const said = given ? requestAnsweredWords(given, t) : saidWords(card, last, t, true);
  if (last.by.subjectId !== subjectId) {
    return t("decisionCards.personWhat", { name: last.by.label, what: said });
  }
  // Those stand under a title that says who answered.
  return last.agentSessionId ? said : t("decisionCards.youWhat", { what: said });
}

/** What still has to go out once there is a connection; null when all of it did. */
export function decisionCardsUnsentWords(
  stack: Pick<DecisionStackSnapshot, "unsent">,
  t: OpenGeniText,
): string | null {
  const count = [...stack.unsent.values()].filter((move) => move.delayed).length;
  return count > 0 ? t("decisionCards.unsentCount", { count }) : null;
}

/** Why a card wasn't taken back or brought back: the server's own reason, or the connection. */
export function decisionCardCouldntWords(
  what: "take_back" | "bring_back",
  error: unknown,
  t: OpenGeniText,
): string {
  const refused = refusal(error);
  const why = refused
    ? refusalWords(refused)
    : t(
        error instanceof OpenGeniApiError
          ? "decisionCards.whyLater"
          : "decisionCards.whyConnection",
      );
  return t(
    what === "take_back" ? "decisionCards.couldnTTakeBack" : "decisionCards.couldnTBringItBack",
    { why },
  );
}

/** What to tell the person about a card that changed, left or refused their answer. */
export function decisionCardNoticeWords(notice: DecisionCardNotice, t: OpenGeniText): string {
  switch (notice.kind) {
    case "answered":
      return t("decisionCards.noticeAnswered", {
        name: notice.by,
        said: saidWords(notice.card, notice, t),
      });
    case "answered_for_you":
      return t("decisionCards.noticeAnsweredForYou", { said: saidWords(notice.card, notice, t) });
    case "answered_by_you":
      return t("decisionCards.lostYouAnswered", { said: saidWords(notice.card, notice, t) });
    case "changed":
      return t("decisionCards.noticeChanged");
    case "withdrawn":
      return notice.card.withdrawnBecause
        ? t("decisionCards.noticeWithdrawnBecause", {
            title: notice.card.title,
            because: notice.card.withdrawnBecause,
          })
        : t("decisionCards.noticeWithdrawn", { title: notice.card.title });
    case "assumed":
      return t("decisionCards.noticeAssumed", { pick: notice.pick });
    case "settled":
      return t("decisionCards.noticeSettled", { said: requestAnsweredWords(notice.answer, t) });
    case "expired":
      return t("decisionCards.noticeExpired");
    case "not_sent":
      return t("decisionCards.noticeNotSent");
    case "refused":
      return t("decisionCards.noticeRefused", { message: notice.message });
  }
}

/** What to tell the person about an answer of theirs that didn't count. */
export function decisionCardLostWords(
  { asked, instead, move }: DecisionCardLost,
  t: OpenGeniText,
): {
  /** What they pressed or picked; empty when it was words alone. */
  did: string;
  /** What happened instead. */
  instead: string;
  /** What they wrote themselves, for them to copy. */
  words: string;
} {
  const typed = move.kind === "question" ? move.typed : undefined;
  const version =
    move.kind === "answer" && move.draft ? decisionCardDraftCopyText(t, move.draft) : "";
  const words =
    typed?.words ??
    ((move.kind === "approval" ? move.typed : undefined) ||
      [wordsOf(move), version].filter(Boolean).join("\n\n"));
  // Their own words stand by themselves, below what they pressed.
  const button =
    move.kind === "answer"
      ? { ...move, draft: undefined, ...(move.answer === "words" ? {} : { text: undefined }) }
      : move.kind === "approval" && move.words
        ? { ...move, said: t("decisionCards.declined") }
        : move;
  const did = typed ? typed.picked : decisionCardMoveWords(asked, button, t);
  return {
    did: did === words || did === wordsOf(move) ? "" : did,
    instead: insteadWords(asked, instead, t),
    words,
  };
}

function insteadWords(
  asked: DecisionCardAsked,
  instead: DecisionCardInstead,
  t: OpenGeniText,
): string {
  switch (instead.kind) {
    case "answered": {
      const { agent, by, given, mine } = instead;
      if ("decision" in given) {
        if (given.decision === "reject") return t("decisionCards.lostDeclined");
        return t(given.edited ? "decisionCards.lostApprovedEdited" : "decisionCards.lostApproved");
      }
      const said = "said" in given ? saidWords(asked, given, t) : requestAnsweredWords(given, t);
      if (mine) return t("decisionCards.lostYouAnswered", { said });
      if (agent) return t("decisionCards.lostAgentAnswered", { said });
      return by
        ? t("decisionCards.lostPersonAnswered", { name: by, said })
        : t("decisionCards.lostAnswered", { said });
    }
    case "changed":
      return t("decisionCards.lostChanged");
    case "withdrawn":
      return instead.because
        ? t("decisionCards.lostWithdrawnBecause", { because: instead.because })
        : t("decisionCards.lostWithdrawn");
    case "expired":
      return t("decisionCards.lostExpired");
    case "not_sent":
      return t("decisionCards.lostNotSent");
    case "refused":
      return t("decisionCards.lostRefused", { message: instead.message });
  }
}

/** One month as a calendar shows it: whole weeks from the locale's first day. */
export type DecisionCardMonth = {
  title: string;
  /** The seven day names, from the locale's first day of the week. */
  weekdays: { short: string; long: string }[];
  /** Each week's seven days; null outside the month. */
  weeks: (Date | null)[][];
};

// Where Intl can't tell, the regions whose week starts on another day than Monday.
const SUNDAY_FIRST = /[-_](?:US|CA|MX|BR|AU|JP|KR|TW|HK|IL|IN|PH|TH|ZA|SG|CO|PE|VE)\b/iu;

/** 0 for Sunday to 6 for Saturday. */
function firstWeekday(locale: string): number {
  try {
    const info = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    const first = (info.getWeekInfo?.() ?? info.weekInfo)?.firstDay;
    if (first) return first % 7;
  } catch {
    // The table below answers.
  }
  return SUNDAY_FIRST.test(locale) ? 0 : 1;
}

/** The month that holds `day`, laid out for the person's locale. */
export function decisionCardMonth(day: Date, t: OpenGeniText): DecisionCardMonth {
  const locale = t.locale ?? Intl.DateTimeFormat().resolvedOptions().locale;
  const first = firstWeekday(locale);
  const month = new Date(day.getFullYear(), day.getMonth(), 1);
  const length = new Date(day.getFullYear(), day.getMonth() + 1, 0).getDate();
  const blank = (month.getDay() - first + 7) % 7;
  const cells = Array.from({ length: Math.ceil((blank + length) / 7) * 7 }, (_, index) => {
    const date = index - blank + 1;
    return date < 1 || date > length ? null : new Date(day.getFullYear(), day.getMonth(), date);
  });
  const name = (style: "short" | "long", weekday: number) =>
    // 4 January 2026 was a Sunday.
    new Intl.DateTimeFormat(locale, { weekday: style }).format(new Date(2026, 0, 4 + weekday, 12));
  return {
    title: new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(month),
    weekdays: Array.from({ length: 7 }, (_, index) => {
      const weekday = (first + index) % 7;
      return { short: name("short", weekday), long: name("long", weekday) };
    }),
    weeks: Array.from({ length: cells.length / 7 }, (_, week) =>
      cells.slice(week * 7, week * 7 + 7),
    ),
  };
}
