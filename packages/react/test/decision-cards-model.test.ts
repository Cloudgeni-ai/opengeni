import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  OpenGeniApiError,
  type AnswerDecisionCardRequest,
  type DecisionCard,
  type UpdateDecisionCardRequest,
} from "@opengeni/sdk";
import {
  DECISION_CARD_UNDO_MS,
  DECISION_CARDS_UNSENT_PREFIX,
  DecisionStackStore,
  type DecisionCardStorage,
  decisionCardAdvice,
  decisionCardAwayOptions,
  decisionCardEarlierWords,
  decisionCardLastWords,
  decisionCardMonth,
  decisionCardMoveWords,
  decisionCardSwipeAnswer,
  decisionCardSwipeHint,
  decisionCardsUnsentWords,
  decisionCardWay,
  decisionCardWhen,
  decisionCardYes,
  decisionCardsNeedingYou,
  nextDecisionCard,
} from "../src/decision-cards-model";
import { createOpenGeniText } from "../src/messages/runtime";

const card = (id: string, over: Partial<DecisionCard> = {}): DecisionCard => ({
  id,
  workspaceId: "w",
  sessionId: `chat-${id}`,
  sessionTitle: `Chat ${id}`,
  sessionAvatar: null,
  agentId: null,
  kind: "decision",
  title: `Question ${id}?`,
  body: "",
  ifYouWait: "Nothing happens.",
  suggestion: null,
  facts: [],
  draft: null,
  pictures: [],
  choices: [],
  suggestedChoiceId: null,
  link: null,
  yesLabel: "Yes",
  noLabel: "No",
  changed: null,
  decideBy: null,
  state: "waiting",
  revision: 1,
  awayUntil: null,
  failed: false,
  answers: [],
  eventSequence: 1,
  createdAt: "2026-01-05T08:00:00.000Z",
  updatedAt: "2026-01-05T08:00:00.000Z",
  ...over,
});

const t = createOpenGeniText({});

/** A server that keeps cards, as the API does. */
function server(cards: DecisionCard[]) {
  const state = {
    cards,
    /** Thrown by the next calls, one each. */
    failures: [] as unknown[],
    answers: [] as AnswerDecisionCardRequest[],
    updates: [] as UpdateDecisionCardRequest[],
  };
  const set = (id: string, over: Partial<DecisionCard>) => {
    state.cards = state.cards.map((each) => (each.id === id ? { ...each, ...over } : each));
    return state.cards.find((each) => each.id === id)!;
  };
  const client = {
    listDecisionCards: async () => ({ enabled: true, cards: state.cards }),
    answerDecisionCard: async (target: { id: string }, request: AnswerDecisionCardRequest) => {
      state.answers.push(request);
      if (state.failures.length > 0) throw state.failures.shift();
      return set(target.id, {
        state: "with_agent",
        answers: [
          {
            id: request.answerId,
            revision: request.revision,
            by: { subjectId: "me", label: "Me" },
            agentSessionId: null,
            answer: request.answer,
            choiceId: request.choiceId ?? null,
            said: request.text ?? "Yes",
            createdAt: "2026-01-05T09:00:00.000Z",
          },
        ],
      });
    },
    updateDecisionCard: async (target: { id: string }, request: UpdateDecisionCardRequest) => {
      state.updates.push(request);
      if (state.failures.length > 0) throw state.failures.shift();
      const until = request.awayUntil ?? null;
      return set(target.id, { state: until ? "away" : "waiting", awayUntil: until });
    },
  };
  return Object.assign(state, { client, set });
}

function memory(): DecisionCardStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

/** What an app that opens now would still send. */
const unsentIn = (storage: DecisionCardStorage) =>
  storage.getItem(`${DECISION_CARDS_UNSENT_PREFIX}me`);

const stores: DecisionStackStore[] = [];
async function open(api: ReturnType<typeof server>, storage?: DecisionCardStorage) {
  const store = new DecisionStackStore({ client: api.client, subjectId: "me", storage });
  stores.push(store);
  await store.start();
  return store;
}
const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};
const pass = async (ms: number) => {
  jest.advanceTimersByTime(ms);
  await settle();
};
const ids = (cards: readonly DecisionCard[]) => cards.map((each) => each.id);
const yes = { kind: "answer", answer: "yes" } as const;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date("2026-01-05T09:00:00"));
});
afterEach(() => {
  for (const store of stores.splice(0)) store.stop();
  jest.useRealTimers();
});

describe("which card is on screen", () => {
  test("a card that lands on top comes next and leaves the one being read alone", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    expect(store.getSnapshot().current?.id).toBe("a");
    api.cards = [card("urgent"), ...api.cards];
    await store.refresh();
    expect(store.getSnapshot().current?.id).toBe("a");
    expect(store.getSnapshot().next?.id).toBe("urgent");
    store.move(store.getSnapshot().current!, yes);
    expect(store.getSnapshot().current?.id).toBe("urgent");
  });

  test("cards the person looked past come up again only after the ones below", async () => {
    const store = await open(server([card("a"), card("b"), card("c"), card("d")]));
    store.show("c");
    store.move(store.getSnapshot().current!, yes);
    expect(store.getSnapshot().current?.id).toBe("d");
    store.move(store.getSnapshot().current!, yes);
    expect(store.getSnapshot().current?.id).toBe("a");
    store.browse(1);
    expect(store.getSnapshot().current?.id).toBe("b");
    store.browse(1);
    expect(store.getSnapshot().current?.id).toBe("b");
  });

  test("the last card has none after it", () => {
    expect(nextDecisionCard([card("a")], "a", new Set())).toBeNull();
  });
});

describe("answering", () => {
  test("the answer goes out once, five seconds later", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    store.move(store.getSnapshot().current!, yes);
    expect(store.getSnapshot().undoable?.cardId).toBe("a");
    expect(ids(store.getSnapshot().withAgents)).toEqual(["a"]);
    await pass(DECISION_CARD_UNDO_MS - 1);
    expect(api.answers).toHaveLength(0);
    await pass(1);
    expect(api.answers).toHaveLength(1);
    expect(api.answers[0]).toMatchObject({ answer: "yes", revision: 1 });
    expect(store.getSnapshot().undoable).toBeNull();
    expect(store.getSnapshot().unsent.size).toBe(0);
    expect(ids(store.getSnapshot().withAgents)).toEqual(["a"]);
  });

  test("undo puts the card back on screen with what was written, and sends nothing", async () => {
    const storage = memory();
    const api = server([card("a"), card("b")]);
    const store = await open(api, storage);
    store.move(store.getSnapshot().current!, {
      kind: "answer",
      answer: "words",
      text: "Only on Monday",
    });
    expect(store.undo()?.id).toBe("a");
    expect(store.draft("a")).toBe("Only on Monday");
    expect(unsentIn(storage)).toBeNull();
    await pass(60_000);
    expect(api.answers).toHaveLength(0);
    expect(store.undo()).toBeNull();
  });

  test("answering the next card sends the one before it", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    store.move(store.getSnapshot().current!, yes);
    store.move(store.getSnapshot().current!, { kind: "answer", answer: "no" });
    await settle();
    expect(api.answers.map((each) => each.answer)).toEqual(["yes"]);
    expect(store.getSnapshot().undoable?.cardId).toBe("b");
  });

  test("without a connection it is tried again as the same answer", async () => {
    const api = server([card("a")]);
    const store = await open(api);
    api.failures = [new TypeError("Network request failed"), new OpenGeniApiError(503, "")];
    store.move(store.getSnapshot().current!, yes);
    await pass(DECISION_CARD_UNDO_MS);
    expect(store.getSnapshot().unsent.get("a")?.delayed).toBe(true);
    expect(decisionCardsUnsentWords(store.getSnapshot(), t)).toBe(
      "1\u00a0not sent yet. It goes out when you're online.",
    );
    expect(ids(store.getSnapshot().withAgents)).toEqual(["a"]);
    store.retry();
    await settle();
    await pass(5_000);
    expect(api.answers).toHaveLength(3);
    expect(new Set(api.answers.map((each) => each.answerId)).size).toBe(1);
    expect(store.getSnapshot().unsent.size).toBe(0);
    expect(decisionCardsUnsentWords(store.getSnapshot(), t)).toBeNull();
  });

  test("an answer given before the app closed goes out when it opens", async () => {
    const storage = memory();
    const api = server([card("a")]);
    const first = await open(api, storage);
    first.move(first.getSnapshot().current!, yes);
    first.stop();
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.answers).toHaveLength(0);
    const second = await open(api, storage);
    await pass(0);
    expect(api.answers).toHaveLength(1);
    expect(second.getSnapshot().unsent.size).toBe(0);
    expect(unsentIn(storage)).toBeNull();
  });

  test("two windows keep each other's answers, and an undone one is not sent by the other", async () => {
    const storage = memory();
    const api = server([card("a"), card("b")]);
    const left = await open(api, storage);
    left.move(left.getSnapshot().current!, yes);
    const right = await open(api, storage);
    right.show("b");
    right.move(card("b"), yes);
    await settle();
    left.undo();
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.cards.map((each) => each.state)).toEqual(["waiting", "with_agent"]);
    expect(unsentIn(storage)).toBeNull();
  });
});

describe("an answer that doesn't count", () => {
  const conflict = (reason: string, now: DecisionCard) =>
    new OpenGeniApiError(409, JSON.stringify({ reason, card: now }));

  test("someone answered first: the person sees whose answer counts", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    store.move(store.getSnapshot().current!, yes);
    const answered = api.set("a", {
      state: "with_agent",
      answers: [
        {
          id: "other",
          revision: 1,
          by: { subjectId: "kari", label: "Kari" },
          agentSessionId: null,
          answer: "no",
          choiceId: null,
          said: "Not yet",
          createdAt: "2026-01-05T08:30:00.000Z",
        },
      ],
    });
    api.failures = [conflict("answered", answered)];
    await pass(DECISION_CARD_UNDO_MS);
    expect(store.getSnapshot().notice).toMatchObject({
      kind: "answered",
      by: "Kari",
      said: "Not yet",
    });
    expect(ids(store.getSnapshot().waiting)).toEqual(["b"]);
  });

  test("the card changed: it waits again and keeps what was written", async () => {
    const api = server([card("a")]);
    const store = await open(api);
    store.move(store.getSnapshot().current!, { kind: "answer", answer: "words", text: "Go" });
    api.failures = [conflict("changed", api.set("a", { revision: 2, title: "New question?" }))];
    await pass(DECISION_CARD_UNDO_MS);
    expect(store.getSnapshot().notice?.kind).toBe("changed");
    expect(store.getSnapshot().current).toMatchObject({ id: "a", revision: 2 });
    expect(store.draft("a")).toBe("Go");
  });

  test("a card that changes or goes while it is read says so once", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    api.set("a", { revision: 2 });
    await store.refresh();
    expect(store.getSnapshot().notice?.kind).toBe("changed");
    store.dismissNotice();
    await store.refresh();
    expect(store.getSnapshot().notice).toBeNull();
    api.set("a", { state: "withdrawn" });
    await store.refresh();
    expect(store.getSnapshot().notice?.kind).toBe("withdrawn");
    expect(store.getSnapshot().current?.id).toBe("b");
  });
});

describe("putting away", () => {
  test("it leaves for later, and comes back on screen when asked", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    const until = "2026-01-06T07:00:00.000Z";
    store.move(store.getSnapshot().current!, { kind: "away", until });
    expect(store.getSnapshot().away[0]).toMatchObject({ id: "a", awayUntil: until });
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.updates).toEqual([{ awayUntil: until }]);
    await store.bringBack(store.getSnapshot().away[0]!);
    expect(api.updates.at(-1)).toEqual({ awayUntil: null });
    expect(store.getSnapshot().current?.id).toBe("a");
  });

  test("the times follow the person's clock and warn past the deadline", () => {
    const morning = new Date(2026, 0, 31, 9, 30);
    const options = decisionCardAwayOptions(morning, new Date(2026, 1, 3).toISOString());
    expect(
      options.map((each) => [each.key, each.until.toLocaleString("sv"), each.tooLate]),
    ).toEqual([
      ["tonight", "2026-01-31 20:00:00", false],
      ["tomorrow", "2026-02-01 08:00:00", false],
      ["week", "2026-02-07 08:00:00", true],
      ["month", "2026-02-28 08:00:00", true],
    ]);
    const evening = decisionCardAwayOptions(new Date(2026, 0, 31, 21, 15), null);
    expect(evening[0]).toMatchObject({ key: "hours", until: new Date(2026, 0, 31, 23, 15) });
  });
});

test("the count is what the person decides; a note to read is not one", async () => {
  const api = server([card("a"), card("b", { kind: "fyi" }), card("c")]);
  const store = await open(api);
  expect(decisionCardsNeedingYou(store.getSnapshot())).toBe(2);
  store.move(card("a"), yes);
  expect(decisionCardsNeedingYou(store.getSnapshot())).toBe(1);
  expect(decisionCardsNeedingYou(null)).toBe(0);
});

test("an app that opens knows at once whether it shows cards, before it reads any", async () => {
  const storage = memory();
  const first = new DecisionStackStore({
    client: server([card("a")]).client,
    subjectId: "me",
    storage,
  });
  expect(first.getSnapshot()).toMatchObject({ enabled: null, loaded: false, loading: true });
  stores.push(first);
  await first.start();
  expect(first.getSnapshot()).toMatchObject({ enabled: true, loaded: true, loading: false });

  const next = new DecisionStackStore({ client: server([]).client, subjectId: "me", storage });
  expect(next.getSnapshot()).toMatchObject({ enabled: true, loaded: false, loading: true });
  // Someone else on the same device learns it for themselves.
  const other = new DecisionStackStore({ client: server([]).client, subjectId: "you", storage });
  expect(other.getSnapshot().enabled).toBeNull();
});

test("a server without decision cards has none", async () => {
  const store = new DecisionStackStore({
    subjectId: "me",
    client: {
      ...server([]).client,
      listDecisionCards: async () => {
        throw new OpenGeniApiError(404, "");
      },
    },
  });
  await store.refresh();
  expect(store.getSnapshot()).toMatchObject({ enabled: false, error: null, loading: false });
});

describe("in the person's own words and calendar", () => {
  const norwegian = createOpenGeniText({ locale: "nb-NO" });
  const american = createOpenGeniText({ locale: "en-US" });
  const now = new Date(2026, 0, 5, 9, 0);

  test("a time reads as near as it is", () => {
    const at = (day: number, month = 0) => new Date(2026, month, day, 8, 0);
    expect(decisionCardWhen(new Date(2026, 0, 5, 20, 0), norwegian, now)).toBe("today at 20:00");
    expect(decisionCardWhen(at(6), norwegian, now)).toBe("tomorrow at 08:00");
    expect(decisionCardWhen(at(9), norwegian, now)).toBe("fredag at 08:00");
    expect(decisionCardWhen(at(9), american, now).replace(/\s/gu, " ")).toBe("Friday at 8:00 AM");
    expect(decisionCardWhen(at(12), norwegian, now)).toBe("man. 12 januar at 08:00");
  });

  test("the calendar starts its week where the person's does", () => {
    const monday = decisionCardMonth(now, norwegian);
    expect(monday.title).toBe("januar 2026");
    expect(monday.weekdays[0]?.long).toBe("mandag");
    expect(monday.weeks[0]?.map((day) => day?.getDate() ?? null)).toEqual([
      null,
      null,
      null,
      1,
      2,
      3,
      4,
    ]);
    const sunday = decisionCardMonth(now, american);
    expect(sunday.weekdays[0]?.long).toBe("Sunday");
    expect(sunday.weeks[0]?.[4]?.getDate()).toBe(1);
    expect(sunday.weeks.at(-1)?.at(-1)?.getDate()).toBe(31);
  });

  test("the yes button names the choice, and waits for one", () => {
    const choices = [
      { id: "a", label: "Blue" },
      { id: "b", label: "Green" },
    ];
    expect(decisionCardYes(card("a", { choices }), null, american).move).toBeNull();
    const suggested = card("a", { choices, suggestedChoiceId: "b" });
    expect(decisionCardYes(suggested, null, american).label).toBe("Pick Green");
    expect(decisionCardYes(suggested, "a", american).move).toEqual({
      kind: "answer",
      answer: "choice",
      choiceId: "a",
    });
    expect(decisionCardYes(card("a", { kind: "fyi" }), null, american).label).toBe("Got it");
    expect(
      decisionCardMoveWords(
        card("a", { noLabel: "Not yet" }),
        { kind: "answer", answer: "no" },
        american,
      ),
    ).toBe("Not yet");
  });
});

test("when letting go answers, and which way the card leaves", () => {
  expect(decisionCardSwipeAnswer(96, 0)).toBe("right");
  expect(decisionCardSwipeAnswer(-96, 0)).toBe("left");
  expect(decisionCardSwipeAnswer(95, 0)).toBeNull();
  expect(decisionCardSwipeAnswer(40, 0.6)).toBe("right");
  expect(decisionCardSwipeAnswer(-40, -0.6)).toBe("left");
  // Flicked back towards where it came from.
  expect(decisionCardSwipeAnswer(40, -0.6)).toBeNull();

  expect(decisionCardWay({ kind: "answer", answer: "yes" })).toBe("right");
  expect(decisionCardWay({ kind: "answer", answer: "choice", choiceId: "a" })).toBe("right");
  expect(decisionCardWay({ kind: "answer", answer: "no" })).toBe("left");
  expect(decisionCardWay({ kind: "answer", answer: "words", text: "Maybe" })).toBe("up");
  expect(decisionCardWay({ kind: "away", until: "2026-01-06T08:00:00.000Z" })).toBe("down");
});

describe("what a card says about itself", () => {
  const answer = (over: Partial<DecisionCard["answers"][number]> = {}) => ({
    id: "a",
    revision: 1,
    by: { subjectId: "user:me", label: "Ada" },
    agentSessionId: null,
    answer: "words" as const,
    choiceId: null,
    said: "Not yet",
    createdAt: "2026-01-05T09:00:00.000Z",
    ...over,
  });

  test("the advice leaves out what the agent didn't say", () => {
    expect(decisionCardAdvice(card("a", { ifYouWait: null }), t)).toEqual([]);
    expect(
      decisionCardAdvice(card("a", { suggestion: { pick: "Ship it", downside: "Later" } }), t),
    ).toEqual([
      { label: "I suggest", value: "Ship it" },
      { label: "Downside", value: "Later" },
      { label: "If you wait", value: "Nothing happens." },
    ]);
  });

  test("an earlier answer says whose it was", () => {
    const say = (by: Parameters<typeof answer>[0]) =>
      decisionCardEarlierWords(card("a", { answers: [answer(by)] }), "user:me", t);
    expect(say({})).toBe("You said “Not yet”");
    expect(say({ by: { subjectId: "user:kai", label: "Kai" } })).toBe("Kai said “Not yet”");
    expect(say({ agentSessionId: "s" })).toBe("Answered for you by an agent: Not yet");
    expect(decisionCardEarlierWords(card("a"), "user:me", t)).toBeNull();
  });

  test("the list says what became of a card", () => {
    const stack = { unsent: new Map() };
    const done = card("a", { state: "done", answers: [answer()] });
    expect(decisionCardLastWords(done, stack, "user:me", t)).toBe("You: Not yet");
    expect(decisionCardLastWords(done, stack, "user:kai", t)).toBe("Ada: Not yet");
    expect(decisionCardLastWords({ ...done, state: "withdrawn" }, stack, "user:me", t)).toBe(
      "Taken away by the agent",
    );
  });

  test("the swipe hint names the answers while they fit on a line", () => {
    expect(decisionCardSwipeHint(card("a"), null, t)).toBe("Swipe right for “Yes”, left for “No”");
    expect(
      decisionCardSwipeHint(card("a", { yesLabel: "Refund all three customers now" }), null, t),
    ).toBe("Swipe right for yes, left for no");
    const choices = [
      { id: "a", label: "Blue" },
      { id: "b", label: "Green" },
    ];
    expect(decisionCardSwipeHint(card("a", { choices }), null, t)).toBe("");
    expect(decisionCardSwipeHint(card("a", { choices }), "b", t)).toBe(
      "Swipe right for “Pick Green”, left for “No”",
    );
    expect(decisionCardSwipeHint(card("a", { kind: "fyi", noLabel: null }), null, t)).toBe(
      "Swipe right for “Got it”",
    );
  });
});
