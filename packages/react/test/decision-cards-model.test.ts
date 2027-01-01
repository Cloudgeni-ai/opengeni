import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  OpenGeniApiError,
  type AnswerDecisionCardRequest,
  type AnsweredDecisionCardRequest,
  type DecisionCard,
  type DecisionCardAnswer,
  type DecisionCardPriority,
  type HumanInputResponse,
  type SessionEvent,
  type SessionAdminAccess,
  type SessionHumanInputRequest,
  type SubmitHumanInputResponseRequest,
  type ToolActionReview,
  type UpdateDecisionCardRequest,
} from "@opengeni/sdk";
import {
  DECISION_CARD_UNDO_MS,
  DECISION_CARDS_DRAFTS_PREFIX,
  DECISION_CARDS_UNSENT_PREFIX,
  DecisionStackStore,
  type DecisionCardMove,
  type DecisionCardStorage,
  chatGivenAccess,
  decisionCardAdvice,
  decisionCardGoesOn,
  decisionCardMoreBelow,
  decisionCardSuggestion,
  decisionCardWithoutAnswer,
  decisionCardAwayOptions,
  decisionCardChoice,
  decisionCardDismissible,
  decisionCardEarlierWords,
  decisionCardFill,
  decisionCardCouldntWords,
  decisionCardAnsweredForYou,
  decisionCardLastWords,
  decisionCardListLine,
  decisionCardLostWords,
  decisionCardMonth,
  decisionCardLeansNo,
  decisionCardMoveWords,
  decisionCardNoticeWords,
  decisionCardSwipeAnswer,
  decisionCardSwipeHint,
  decisionCardsUnsentWords,
  decisionCardWay,
  decisionCardWhen,
  decisionCardYes,
  decisionCardsInChat,
  decisionCardsInChatDone,
  decisionCardsNeedingYou,
  nextDecisionCard,
  entriesBesideCards,
} from "../src/decision-cards-model";
import type { DecisionCardFilled } from "../src/decision-card-controls";
import {
  questionMove,
  readDecisionCardRequest,
  readDecisionCardRequestOutcome,
  type RequestCard,
  type RequestMove,
} from "../src/decision-card-requests";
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
    /** The answers the person took back, by id. */
    takenBack: [] as string[],
    enabled: true,
    /** What the person answered to questions and approvals before this app started. */
    answered: undefined as AnsweredDecisionCardRequest[] | undefined,
    /** Which chat each chat was started from; an older server doesn't say. */
    sessionParents: undefined as Record<string, string> | undefined,
    /** How often the stack was asked for. */
    reads: 0,
    /** Whether the last read asked for questions and approvals too. */
    withRequests: false,
    /** Whether it asked for Skill changes. */
    withSkillChanges: false,
    /** The next reads wait for these, one each, and bring what was there when they began. */
    slow: [] as Promise<void>[],
    /** The chats' own questions and approvals, by id. */
    questions: new Map<string, SessionHumanInputRequest>(),
    reviews: new Map<string, ToolActionReview["status"]>(),
    /** Approved in somebody's own version. */
    edited: new Set<string>(),
    /** What the chats got, with the id each was sent under. */
    responses: [] as { response: SubmitHumanInputResponseRequest; id: string | undefined }[],
    decisions: [] as Record<string, unknown>[],
    /** Whether the chat has full access. */
    access: null as "workspace" | "everywhere" | null,
    /** The approvals sent with access, and what goes wrong with the next ones. */
    accessCalls: [] as { approvalId: string; clientEventId: string }[],
    accessFailures: [] as { error: unknown; done?: true }[],
  };
  const access = () =>
    ({
      active: state.access === "everywhere",
      canGrant: true,
      expiresAt: null,
      grantedBy: null,
      workspaceAccess: {
        active: state.access === "workspace",
        expiresAt: null,
        grantedBy: null,
        grantedAt: null,
        withApproval: true,
      },
    }) as unknown as SessionAdminAccess;
  /** The chat settled what a card stands for, so it leaves the list. */
  const leaves = (sourceKey: string) => {
    state.cards = state.cards.filter((each) => each.request?.sourceKey !== sourceKey);
  };
  const event = (clientEventId: string | undefined) =>
    ({ clientEventId: clientEventId ?? null }) as unknown as SessionEvent;
  const set = (id: string, over: Partial<DecisionCard>) => {
    state.cards = state.cards.map((each) => (each.id === id ? { ...each, ...over } : each));
    return state.cards.find((each) => each.id === id)!;
  };
  const client = {
    listDecisionCards: async (options: { requests?: boolean; skillChanges?: boolean } = {}) => {
      state.reads += 1;
      state.withRequests = options.requests === true;
      state.withSkillChanges = options.skillChanges === true;
      const { answered, enabled, cards: now, sessionParents } = state;
      await state.slow.shift();
      return { enabled, cards: now, answered, sessionParents };
    },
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
            ...(request.draft ? { draft: request.draft } : {}),
            createdAt: "2026-01-05T09:00:00.000Z",
          },
        ],
      });
    },
    takeBackDecisionCardAnswer: async (target: { id: string }, answerId: string) => {
      state.takenBack.push(answerId);
      if (state.failures.length > 0) throw state.failures.shift();
      const { answers } = state.cards.find((each) => each.id === target.id)!;
      const takenBackAt = "2026-01-05T10:00:00.000Z";
      return set(target.id, {
        state: "waiting",
        answers: answers.map((each) => (each.id === answerId ? { ...each, takenBackAt } : each)),
      });
    },
    updateDecisionCard: async (target: { id: string }, request: UpdateDecisionCardRequest) => {
      state.updates.push(request);
      if (state.failures.length > 0) throw state.failures.shift();
      if (request.priority) return set(target.id, { priority: request.priority });
      const until = request.awayUntil ?? null;
      return set(target.id, { state: until ? "away" : "waiting", awayUntil: until });
    },
    getHumanInputRequest: async (_w: string, _s: string, id: string) => {
      const found = state.questions.get(id);
      if (!found) throw new OpenGeniApiError(404, "{}");
      return found;
    },
    submitHumanInputResponse: async (
      _w: string,
      _s: string,
      id: string,
      response: SubmitHumanInputResponseRequest,
      options: { clientEventId?: string } = {},
    ) => {
      state.responses.push({ response, id: options.clientEventId });
      if (state.failures.length > 0) throw state.failures.shift();
      const found = state.questions.get(id)!;
      // Someone was first: the chat returns their answer.
      if (found.status !== "pending") return event("somebody-else");
      settleQuestion(id, response as HumanInputResponse, "me");
      return event(options.clientEventId);
    },
    getToolActionReview: async (_w: string, _s: string, id: string) =>
      ({
        status: state.reviews.get(id) ?? "unavailable",
        ...(state.edited.has(id) ? { edited: true } : {}),
      }) as ToolActionReview,
    sendApprovalDecision: async (_w: string, _s: string, decision: Record<string, unknown>) => {
      state.decisions.push(decision);
      if (state.failures.length > 0) throw state.failures.shift();
      const id = decision.approvalId as string;
      if (state.reviews.get(id) !== "pending") throw new OpenGeniApiError(409, "{}");
      state.reviews.set(id, decision.decision === "approve" ? "approved" : "rejected");
      leaves(id);
      return event(decision.clientEventId as string);
    },
    listEventPage: async () => ({ events: [] }) as never,
    getSessionAdminAccess: async () => access(),
    approveWithWorkspaceAccess: async (
      _w: string,
      _s: string,
      input: { approvalId: string; clientEventId: string },
    ) => {
      const { approvalId: id, clientEventId } = input;
      const again = state.accessCalls.some((each) => each.clientEventId === clientEventId);
      state.accessCalls.push(input);
      const failure = state.accessFailures.shift();
      if (failure && !failure.done) throw failure.error;
      const review = state.reviews.get(id);
      if (review === "rejected") throw new OpenGeniApiError(409, "{}");
      if (!(again && review === "approved" && state.access)) {
        state.access ??= "workspace";
        state.reviews.set(id, "approved");
        leaves(id);
      }
      if (failure) throw failure.error;
      return { event: event(`workspace-access:${clientEventId}`), access: access() };
    },
  };
  const settleQuestion = (id: string, response: HumanInputResponse, by: string) => {
    const found = state.questions.get(id)!;
    state.questions.set(id, { ...found, status: response.outcome, response, respondedBy: by });
    leaves(id);
  };
  return Object.assign(state, { client, set, leaves, settleQuestion });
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
/** Every answer that didn't count: its card, what was pressed, what happened instead, and their words. */
const lostIn = (store: DecisionStackStore) =>
  store.getSnapshot().lost.map((each) => {
    const { did, instead, words } = decisionCardLostWords(each, t);
    return [each.asked.title, did, instead, words];
  });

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

describe("a card with controls in its own HTML", () => {
  const drawn = (over: Partial<DecisionCard> = {}) =>
    card("a", { html: '<input type="range" name="share" value="30">', ...over });
  const share = (value: string, over: Partial<DecisionCardFilled> = {}) => ({
    fields: { share: value },
    said: `Share ${value}%`,
    lines: [`Share ${value}%`],
    problem: null,
    edited: false,
    ...over,
  });
  const say = async (
    move: Partial<Extract<DecisionCardMove, { kind: "answer" }>>,
    edited: boolean,
  ) => {
    const api = server([drawn()]);
    const store = await open(api);
    store.fill(drawn(), share("40", { edited }));
    store.move(drawn(), { kind: "answer", answer: "yes", ...move });
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.answers).toHaveLength(1);
    return api.answers[0]!;
  };

  test("a yes waits until they are drawn and filled in", async () => {
    const api = server([drawn()]);
    const store = await open(api);
    expect(store.move(drawn(), yes)).toBe(false);
    store.fill(drawn(), share("", { problem: "Share: Fill this in" }));
    expect(store.move(drawn(), yes)).toBe(false);
    store.fill(drawn(), share("30"));
    expect(store.move(drawn(), yes)).toBe(true);
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.answers).toEqual([
      expect.objectContaining({ answer: "yes", fields: { share: "30" }, fieldsSaid: "Share 30%" }),
    ]);
  });

  test("a yes that waits goes out later just as it was pressed", async () => {
    const api = server([drawn()]);
    const store = await open(api);
    expect(store.hold(drawn(), yes)).toBeNull();
    store.fill(drawn(), share("30"));
    store.setDraft("a", "Only this month");
    const answer = store.hold(drawn(), yes)!;
    store.fill(drawn(), share("95"));
    store.setDraft("a", "Only this month, but wa");
    await pass(DECISION_CARD_UNDO_MS * 2);
    expect(api.answers).toEqual([]);
    expect(answer()).toBe(true);
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.answers).toEqual([
      expect.objectContaining({ fields: { share: "30" }, text: "Only this month" }),
    ]);
  });

  test("HTML without controls holds a yes back only until it is drawn", async () => {
    const chart = drawn({ html: "<svg></svg>" });
    const store = await open(server([chart]));
    expect(store.move(chart, yes)).toBe(false);
    store.fill(chart, { fields: {}, said: "", lines: [], problem: null, edited: false });
    expect(store.move(chart, yes)).toBe(true);
  });

  test("a page that can't be drawn leaves an ordinary yes", async () => {
    const api = server([drawn()]);
    const store = await open(api);
    store.fill(drawn(), null);
    expect(store.move(drawn(), yes)).toBe(true);
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.answers[0]!.fields).toBeUndefined();
  });

  test("what was on the card when the press began is what goes, not what the press changed", async () => {
    const sent = async (act: (store: Awaited<ReturnType<typeof open>>) => void | Promise<void>) => {
      const api = server([drawn()]);
      const store = await open(api);
      store.fill(drawn(), share("30", { edited: true }));
      await act(store);
      await pass(DECISION_CARD_UNDO_MS);
      return api.answers[0];
    };
    const went = (value: string) => ({ fields: { share: value }, fieldsSaid: `Share ${value}%` });
    const held = await sent((store) => {
      store.press(drawn());
      store.fill(drawn(), share("95"));
      store.release();
      expect(store.move(drawn(), yes)).toBe(true);
    });
    expect(held).toMatchObject(went("30"));
    // Another press reads the card anew, and so does a key.
    const again = await sent((store) => {
      store.press(drawn());
      store.fill(drawn(), share("95"));
      store.press(null);
      store.move(drawn(), yes);
    });
    expect(again).toMatchObject(went("95"));
    // A press that did nothing is over soon after.
    const later = await sent(async (store) => {
      store.press(drawn());
      store.release();
      store.fill(drawn(), share("95"));
      await pass(1_000);
      store.move(drawn(), yes);
    });
    expect(later).toMatchObject(went("95"));
    // Spoken words take along what was there when they were sent, however long it
    // took to write them down.
    const spoken = await sent(async (store) => {
      store.speak(drawn());
      store.sendSpeech();
      store.fill(drawn(), share("95"));
      await pass(3_000);
      const asked = store.spokenTo("a")!;
      store.move(asked, { kind: "answer", answer: "words", text: "Yes, please" });
    });
    expect(spoken).toMatchObject(went("30"));
  });

  test("a card the agent changed while it was pressed isn't answered", async () => {
    const api = server([drawn()]);
    const store = await open(api);
    store.fill(drawn(), share("30"));
    store.press(drawn());
    const changed = drawn({ revision: 2, title: "Pay everything up front?" });
    api.cards = [changed];
    await store.refresh();
    store.fill(changed, share("100"));
    store.release();
    expect(store.move(changed, yes)).toBe(false);
    expect(store.getSnapshot().lost).toHaveLength(1);
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.answers).toEqual([]);
    // They have seen it now.
    store.press(changed);
    store.release();
    expect(store.move(changed, yes)).toBe(true);
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.answers).toEqual([
      expect.objectContaining({ revision: 2, fields: { share: "100" } }),
    ]);
  });

  test("a swipe answers what stood there when it began, however long it lasts", async () => {
    const api = server([drawn()]);
    const store = await open(api);
    store.fill(drawn(), share("30"));
    store.press(drawn());
    // The phone calls the press off when the finger begins to move the card.
    store.release();
    store.swiping(true);
    store.fill(drawn(), share("95"));
    await pass(3_000);
    expect(store.move(drawn(), yes)).toBe(true);
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.answers[0]).toMatchObject({ fields: { share: "30" } });
  });

  test("a no takes nothing along, own words only what the person changed", async () => {
    expect((await say({ answer: "no" }, true)).fields).toBeUndefined();
    const words = { answer: "words", text: "Ask them first" } as const;
    expect((await say(words, false)).fields).toBeUndefined();
    expect(await say(words, true)).toMatchObject({
      text: "Ask them first",
      fields: { share: "40" },
      fieldsSaid: "Share 40%",
    });
  });

  test("what they set is there after a restart, and not on a new version of the card", async () => {
    const storage = memory();
    const first = await open(server([drawn()]), storage);
    first.fill(drawn(), share("40", { edited: true }));
    first.stop();
    const next = await open(server([drawn()]), storage);
    expect(decisionCardFill(drawn(), next.getSnapshot())?.fields).toEqual({ share: "40" });
    const anew = drawn({ revision: 2 });
    expect(decisionCardFill(anew, next.getSnapshot())).toBeNull();
    expect(next.move(anew, yes)).toBe(false);
  });

  test("once the agent is done with the card, nothing of it stays on the device", async () => {
    const storage = memory();
    const api = server([drawn(), card("b")]);
    const store = await open(api, storage);
    store.fill(drawn(), share("40", { edited: true }));
    expect(unsentIn(storage)).toContain('"share":"40"');
    store.move(drawn(), yes);
    await pass(DECISION_CARD_UNDO_MS);
    // Until then the answer can be taken back, and the card shows it again.
    expect(unsentIn(storage)).toContain('"share":"40"');
    api.cards = [drawn({ state: "done" }), card("b")];
    await store.refresh();
    expect(unsentIn(storage)).toBeNull();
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

describe("a card the agent changed while the person was at it", () => {
  const choices = [
    { id: "one", label: "Server 1" },
    { id: "two", label: "Server 2" },
  ];

  test("nothing meant for the old version is sent, and what was written stays", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    const seen = store.getSnapshot().current!;
    api.set("a", { revision: 2, title: "Delete it instead?" });
    await store.refresh();
    store.dismissNotice();
    for (const move of [
      yes,
      { kind: "away", until: "2026-01-06T07:00:00.000Z" },
      { kind: "answer", answer: "words", text: "Yes, go ahead" },
    ] as const) {
      expect(store.move(seen, move)).toBe(false);
      expect(store.getSnapshot().current).toMatchObject({ id: "a", revision: 2 });
    }
    // Putting it away lost nothing; each answer is told with what it was.
    expect(lostIn(store)).toEqual([
      ["Question a?", "Yes", "The agent changed the card first. It waits for you again.", ""],
      [
        "Question a?",
        "",
        "The agent changed the card first. It waits for you again.",
        "Yes, go ahead",
      ],
    ]);
    expect(store.draft("a")).toBe("Yes, go ahead");
    await pass(60_000);
    expect(api.answers).toEqual([]);
    expect(api.updates).toEqual([]);
    // Answered as it is now, it goes out for that version.
    expect(store.move(store.getSnapshot().current!, yes)).toBe(true);
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.answers).toMatchObject([{ revision: 2, answer: "yes" }]);
  });

  test("spoken words answer the card they were begun on, and only when sent", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    const begun = store.getSnapshot().current!;
    store.speak(begun);
    // Written down without being sent: it stays on the card.
    expect(store.spokenTo("a")).toBeNull();
    store.sendSpeech();
    expect(store.spokenTo("b")).toBeNull();
    api.set("a", { revision: 2 });
    await store.refresh();
    const answers = store.spokenTo("a")!;
    expect(answers.revision).toBe(1);
    expect(store.move(answers, { kind: "answer", answer: "words", text: "Yes" })).toBe(false);
    // One recording is one answer.
    expect(store.spokenTo("a")).toBeNull();
    store.speak(begun);
    store.sendSpeech();
    store.endSpeech();
    expect(store.spokenTo("a")).toBeNull();
  });

  test("a pick counts on the version it was made on", async () => {
    const api = server([card("a", { choices })]);
    const store = await open(api);
    const picked = () => decisionCardChoice(store.getSnapshot().current!, store.getSnapshot());
    expect(picked()).toBeNull();
    store.pick(store.getSnapshot().current!, "one");
    expect(picked()).toBe("one");
    api.set("a", { revision: 2 });
    await store.refresh();
    expect(picked()).toBeNull();
    // Nor does it hide what the agent suggests now.
    api.set("a", { revision: 3, suggestedChoiceId: "two" });
    await store.refresh();
    expect(picked()).toBe("two");
  });

  test("a pick is still there after undo", async () => {
    const store = await open(server([card("a", { choices })]));
    const shown = store.getSnapshot().current!;
    store.pick(shown, "one");
    store.move(shown, { kind: "answer", answer: "choice", choiceId: "one" });
    store.undo();
    expect(decisionCardChoice(store.getSnapshot().current!, store.getSnapshot())).toBe("one");
  });

  test("undoing an answer to a card that has changed says so", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    store.move(store.getSnapshot().current!, yes);
    api.set("a", { revision: 2 });
    await store.refresh();
    expect(store.getSnapshot().notice).toBeNull();
    expect(store.undo()).toMatchObject({ id: "a", revision: 2 });
    expect(store.getSnapshot().notice?.kind).toBe("changed");
  });
});

describe("a read and an answer at the same time", () => {
  const held = () => {
    let release = () => {};
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { wait, release };
  };

  test("a read asked for just as another ends isn't lost", async () => {
    // A screen that reacts to the stack does so within a few microtasks of its arrival.
    for (let later = 0; later < 8; later += 1) {
      const api = server([card("a")]);
      const store = new DecisionStackStore({ client: api.client, subjectId: "me" });
      stores.push(store);
      const leave = store.subscribe(() => {
        leave();
        void (async () => {
          for (let turn = 0; turn < later; turn += 1) await Promise.resolve();
          await store.refresh();
        })();
      });
      await store.start();
      await settle();
      expect([later, api.reads]).toEqual([later, 2]);
    }
  });

  test("an older read doesn't bring an answered card back, and a new card isn't lost", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    const { wait, release } = held();
    store.move(store.getSnapshot().current!, yes);
    api.slow = [wait];
    api.cards = [...api.cards, card("new")];
    const read = store.refresh();
    await settle();
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.answers).toHaveLength(1);
    release();
    await read;
    expect(ids(store.getSnapshot().waiting)).toEqual(["b", "new"]);
    expect(ids(store.getSnapshot().withAgents)).toEqual(["a"]);
    expect(api.reads).toBe(3);
  });

  test("an answer confirmed before the first read never looks like an empty stack", async () => {
    const storage = memory();
    const api = server([card("a"), card("b"), card("c")]);
    const first = await open(api, storage);
    first.move(first.getSnapshot().current!, yes);
    first.stop();
    const { wait, release } = held();
    api.slow = [wait];
    const next = new DecisionStackStore({ client: api.client, subjectId: "me", storage });
    stores.push(next);
    const started = next.start();
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.answers).toHaveLength(1);
    expect(next.getSnapshot()).toMatchObject({ loaded: false, loading: true });
    release();
    await started;
    expect(ids(next.getSnapshot().waiting)).toEqual(["b", "c"]);
  });

  test("the person's own answer isn't told as news", async () => {
    const api = server([card("a")]);
    const store = await open(api);
    const at = "2026-01-05T09:00:00.000Z";
    const said = { id: "x", revision: 1, agentSessionId: null, choiceId: null, createdAt: at };
    api.set("a", {
      state: "with_agent",
      answers: [{ ...said, by: { subjectId: "me", label: "Me" }, answer: "yes", said: "Yes" }],
    });
    await store.refresh();
    expect(store.getSnapshot().current).toBeNull();
    expect(store.getSnapshot().notice).toBeNull();
  });
});

describe("sending again", () => {
  test("a sign-in that ran out keeps the answer until it is back", async () => {
    const api = server([card("a")]);
    const store = await open(api);
    api.failures = [new OpenGeniApiError(401, "")];
    store.move(store.getSnapshot().current!, yes);
    await pass(DECISION_CARD_UNDO_MS);
    expect(store.getSnapshot().unsent.get("a")?.delayed).toBe(true);
    await pass(2_000);
    expect(api.answers).toHaveLength(2);
    expect(store.getSnapshot().unsent.size).toBe(0);
  });

  test("being back online doesn't cut the time to undo short", async () => {
    const api = server([card("a")]);
    const store = await open(api);
    store.move(store.getSnapshot().current!, yes);
    store.retry();
    await settle();
    expect(api.answers).toEqual([]);
    expect(store.getSnapshot().undoable?.cardId).toBe("a");
  });

  test("an answer here leaves the ones another window stored", async () => {
    const storage = memory();
    const api = server([card("a"), card("b")]);
    const left = await open(api, storage);
    const right = await open(api, storage);
    left.move(card("a"), yes);
    right.move(card("b"), yes);
    expect(unsentIn(storage)).toContain('"cardId":"a"');
    expect(unsentIn(storage)).toContain('"cardId":"b"');
  });
});

describe("words that haven't been sent", () => {
  const draftsIn = (storage: DecisionCardStorage) =>
    JSON.parse(storage.getItem(`${DECISION_CARDS_DRAFTS_PREFIX}me`) ?? "{}");

  test("they are there when the app opens again, until they are sent or erased", async () => {
    const storage = memory();
    const api = server([card("a"), card("b")]);
    const first = await open(api, storage);
    first.setDraft("a", "Not before Monday");
    first.setDraft("b", "Ask Kari");
    expect(first.unsentCount()).toBe(2);
    first.stop();
    const next = await open(api, storage);
    expect(next.draft("a")).toBe("Not before Monday");
    next.setDraft("b", "");
    expect(draftsIn(storage)).toEqual({ a: "Not before Monday" });
    next.move(next.getSnapshot().current!, {
      kind: "answer",
      answer: "words",
      text: "Not before Monday",
    });
    expect(draftsIn(storage)).toEqual({});
    expect(next.unsentCount()).toBe(0);
    // Someone else on the same device never sees them.
    const other = new DecisionStackStore({ client: api.client, subjectId: "you", storage });
    expect(other.draft("a")).toBe("");
  });

  test("only sending or erasing them takes them off a card", async () => {
    const storage = memory();
    const api = server([card("a"), card("b")]);
    const store = await open(api, storage);
    const words = "Not before Mon";
    store.setDraft("a", words);
    // Put away, undone, and put away for good.
    const until = "2026-01-05T20:00:00.000Z";
    store.move(store.getSnapshot().current!, { kind: "away", until });
    expect(store.draft("a")).toBe(words);
    store.undo();
    expect(store.draft("a")).toBe(words);
    store.move(store.getSnapshot().current!, { kind: "away", until });
    await pass(5_000);
    await store.bringBack(store.getSnapshot().away[0]!);
    expect(store.getSnapshot().current?.id).toBe("a");
    expect(store.draft("a")).toBe(words);
    // An app that opens now has them.
    store.stop();
    const next = await open(api, storage);
    expect(next.draft("a")).toBe(words);
    next.setDraft("a", "");
    expect(draftsIn(storage)).toEqual({});
  });

  test("a button takes them along, says so, and Undo puts them back", async () => {
    const storage = memory();
    const api = server([card("a"), card("b")]);
    const store = await open(api, storage);
    const words = "Only after the backup";
    store.setDraft("a", ` ${words}\n`);
    for (const [answer, says] of [
      ["yes", `Yes. ${words}`],
      ["no", `No. ${words}`],
    ] as const) {
      const asked = store.getSnapshot().current!;
      store.move(asked, { kind: "answer", answer });
      const { undoable } = store.getSnapshot();
      expect(decisionCardMoveWords(asked, undoable!.move, t)).toBe(says);
      expect(store.draft("a")).toBe("");
      expect(store.undo()?.id).toBe("a");
      expect(store.draft("a")).toBe(words);
    }
    store.move(store.getSnapshot().current!, yes);
    // Words on another card are that card's.
    store.setDraft("b", "Ask Kari");
    await pass(5_000);
    expect(api.answers).toHaveLength(1);
    expect(api.answers[0]).toMatchObject({ answer: "yes", text: words });
    expect(draftsIn(storage)).toEqual({ b: "Ask Kari" });
  });

  test("a button on a card the agent changed sends nothing and leaves them there", async () => {
    const api = server([card("a")]);
    const store = await open(api, memory());
    const asked = store.getSnapshot().current!;
    store.setDraft("a", "Only after the backup");
    api.set("a", { revision: 2 });
    await store.refresh();
    expect(store.move(asked, yes)).toBe(false);
    expect(store.draft("a")).toBe("Only after the backup");
    expect(api.answers).toEqual([]);
  });

  test("they stay on a card somebody else answered while the agent has it", async () => {
    const storage = memory();
    const api = server([card("a"), card("b")]);
    const store = await open(api, storage);
    store.setDraft("a", "Wait for Kari");
    api.set("a", { state: "with_agent" });
    await store.refresh();
    expect(store.getSnapshot().current?.id).toBe("b");
    expect(draftsIn(storage)).toEqual({ a: "Wait for Kari" });
    api.set("a", { state: "waiting", revision: 2 });
    await store.refresh();
    expect(store.draft("a")).toBe("Wait for Kari");
    api.set("a", { state: "done" });
    await store.refresh();
    expect(draftsIn(storage)).toEqual({});
  });

  test("signing out counts a card once that has an unsent answer and words", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api, memory());
    api.failures.push(new Error("offline"));
    store.move(store.getSnapshot().current!, yes);
    await pass(5_000);
    // What they said was still being written down when they pressed the button.
    store.setDraft("a", "And tell Kari");
    expect(store.getSnapshot().unsent.get("a")?.delayed).toBe(true);
    expect(store.draft("a")).toBe("And tell Kari");
    expect(store.unsentCount()).toBe(1);
    store.setDraft("b", "Ask Kari");
    expect(store.unsentCount()).toBe(2);
  });

  test("a card that is finished takes its words along; turning cards off doesn't", async () => {
    const storage = memory();
    const api = server([card("a"), card("b")]);
    const store = await open(api, storage);
    store.setDraft("a", "Later");
    api.enabled = false;
    const { cards } = api;
    api.cards = [];
    await store.refresh();
    expect(store.draft("a")).toBe("Later");
    api.enabled = true;
    api.cards = cards;
    api.set("a", { state: "withdrawn" });
    await store.refresh();
    expect(draftsIn(storage)).toEqual({});
  });

  test("broken storage is no reason to fail", async () => {
    const storage = memory();
    storage.setItem(`${DECISION_CARDS_DRAFTS_PREFIX}me`, "{");
    const store = await open(server([card("a")]), storage);
    expect(store.draft("a")).toBe("");
  });
});

describe("a card an address names", () => {
  test("it comes on screen, and again each time it is asked for", async () => {
    const store = await open(server([card("a"), card("b"), card("c")]));
    store.open("c");
    expect(store.getSnapshot().current?.id).toBe("c");
    store.show("a");
    store.open("c");
    expect(store.getSnapshot().current?.id).toBe("c");
  });

  test("one that just landed is fetched first", async () => {
    const api = server([card("a")]);
    const store = await open(api);
    api.cards = [card("a"), card("new")];
    store.open("new");
    expect(store.getSnapshot().current?.id).toBe("a");
    await settle();
    expect(store.getSnapshot().current?.id).toBe("new");
  });

  test("one asked for while a read is on its way comes with the next read", async () => {
    const api = server([card("a")]);
    const store = await open(api);
    let arrive = () => {};
    api.slow.push(new Promise((resolve) => (arrive = resolve)));
    // It left the server before the card was posted.
    const read = store.refresh();
    api.cards = [card("a"), card("new")];
    store.open("new");
    arrive();
    await read;
    await settle();
    expect(store.getSnapshot().current?.id).toBe("new");
  });

  test("one that isn't waiting never jumps on screen later", async () => {
    const api = server([card("a"), card("b", { state: "with_agent" })]);
    const store = await open(api);
    store.open("b");
    await settle();
    api.set("b", { state: "waiting", revision: 2 });
    await store.refresh();
    expect(ids(store.getSnapshot().waiting)).toEqual(["a", "b"]);
    expect(store.getSnapshot().current?.id).toBe("a");
  });
});

test("where nobody has cards on, a timer asks every five minutes and a hint at once", async () => {
  const api = server([card("a")]);
  api.enabled = false;
  const store = await open(api);
  expect(api.reads).toBe(1);
  await store.poll();
  await pass(5 * 60_000 - 1);
  await store.poll();
  expect(api.reads).toBe(1);
  await pass(1);
  await store.poll();
  expect(api.reads).toBe(2);
  api.enabled = true;
  await store.refresh();
  expect(store.getSnapshot().current?.id).toBe("a");
  // Where they are on, every timer reads.
  await store.poll();
  expect(api.reads).toBe(4);
});

describe("an answer that doesn't count", () => {
  const conflict = (reason: string, now: DecisionCard) =>
    new OpenGeniApiError(409, JSON.stringify({ reason, card: now }));
  const given = (
    by: DecisionCardAnswer["by"],
    over: Partial<DecisionCardAnswer> = {},
  ): DecisionCardAnswer => ({
    id: "other",
    revision: 1,
    by,
    agentSessionId: null,
    answer: "yes",
    choiceId: null,
    said: "Yes",
    createdAt: "2026-01-05T08:30:00.000Z",
    ...over,
  });

  test("someone answered first: the person sees whose answer counts", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    store.move(store.getSnapshot().current!, yes);
    const kari = { subjectId: "kari", label: "Kari" };
    const answers = [given(kari, { answer: "no", said: "Not yet" })];
    const answered = api.set("a", { state: "with_agent", answers });
    api.failures = [conflict("answered", answered)];
    await pass(DECISION_CARD_UNDO_MS);
    expect(lostIn(store)).toEqual([
      ["Question a?", "Yes", "Kari answered it first: “Not yet”", ""],
    ]);
    expect(store.getSnapshot().notice).toBeNull();
    expect(ids(store.getSnapshot().waiting)).toEqual(["b"]);
    // Until the person has seen it, whatever else is read or answered.
    await store.refresh();
    store.move(store.getSnapshot().current!, yes);
    await pass(DECISION_CARD_UNDO_MS);
    expect(lostIn(store)).toHaveLength(1);
    store.dismissLost(store.getSnapshot().lost[0]!.id);
    expect(lostIn(store)).toEqual([]);
  });

  test("a teammate's agent answered first: the teammate is named", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    store.move(store.getSnapshot().current!, { kind: "answer", answer: "no" });
    // A teammate's agent answered for the teammate, never "for you".
    const kari = given({ subjectId: "kari", label: "Kari" }, { agentSessionId: "chat" });
    api.failures = [conflict("answered", api.set("a", { state: "with_agent", answers: [kari] }))];
    await pass(DECISION_CARD_UNDO_MS);
    expect(lostIn(store)).toEqual([["Question a?", "No", "Kari answered it first: “Yes”", ""]]);
  });

  test("a refusal that arrives after the card was read again is still told", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    store.move(store.getSnapshot().current!, { kind: "answer", answer: "no" });
    api.set("a", { state: "with_agent", answers: [given({ subjectId: "kari", label: "Kari" })] });
    await store.refresh();
    expect(store.getSnapshot().notice).toBeNull();
    api.failures = [conflict("answered", api.cards[0]!)];
    await pass(DECISION_CARD_UNDO_MS);
    expect(lostIn(store)).toEqual([["Question a?", "No", "Kari answered it first: “Yes”", ""]]);
  });

  test("the words of a lost answer survive a restart, until they are put away", async () => {
    const api = server([card("a"), card("b")]);
    const storage = memory();
    const store = await open(api, storage);
    store.move(store.getSnapshot().current!, { ...yes, text: "Only after the backup" });
    api.failures = [new OpenGeniApiError(404, "{}")];
    api.cards = api.cards.slice(1);
    await pass(DECISION_CARD_UNDO_MS);
    store.stop();
    const again = await open(api, storage);
    expect(lostIn(again)).toEqual([
      ["Question a?", "Yes", "The agent no longer needed it.", "Only after the backup"],
    ]);
    again.dismissLost(again.getSnapshot().lost[0]!.id);
    expect(unsentIn(storage)).toBeNull();
    expect(lostIn(await open(api, storage))).toEqual([]);
  });

  test("the same answer from another device counts, a different one is told", async () => {
    const outcome = async (theirs: Partial<DecisionCardAnswer>, text?: string) => {
      const api = server([card("a")]);
      const store = await open(api);
      store.move(store.getSnapshot().current!, { ...yes, ...(text ? { text } : {}) });
      const answers = [given({ subjectId: "me", label: "Me" }, theirs)];
      api.failures = [conflict("answered", api.set("a", { state: "with_agent", answers }))];
      await pass(DECISION_CARD_UNDO_MS);
      return lostIn(store).map((each) => each[2]);
    };
    expect(await outcome({})).toEqual([]);
    expect(await outcome({ said: "Yes\n\nGently" }, "Gently")).toEqual([]);
    // Without the condition it isn't the same answer.
    expect(await outcome({}, "Gently")).toEqual([
      "You had already answered it on another device: “Yes”",
    ]);
    expect(await outcome({ answer: "no", said: "No" })).toEqual([
      "You had already answered it on another device: “No”",
    ]);
    expect(await outcome({ agentSessionId: "chat" })).toEqual([
      "An agent answered it for you first: “Yes”",
    ]);
  });

  test("the card changed: it waits again and keeps what was written", async () => {
    const api = server([card("a")]);
    const store = await open(api);
    store.move(store.getSnapshot().current!, { kind: "answer", answer: "words", text: "Go" });
    api.failures = [conflict("changed", api.set("a", { revision: 2, title: "New question?" }))];
    await pass(DECISION_CARD_UNDO_MS);
    expect(lostIn(store)).toEqual([
      ["Question a?", "", "The agent changed the card first. It waits for you again.", "Go"],
    ]);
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

describe("dismissing", () => {
  test("a decision leaves without an answer, whatever was begun on it", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    store.setDraft("a", "Not sure");
    store.move(store.getSnapshot().current!, { kind: "dismiss" });
    expect(store.getSnapshot().current?.id).toBe("b");
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.answers).toMatchObject([{ answer: "seen", revision: 1 }]);
    expect(api.answers[0]!.text).toBeUndefined();
    expect(api.updates).toEqual([]);
  });

  test("Undo brings it back with the words, and sends nothing", async () => {
    const api = server([card("a")]);
    const store = await open(api);
    store.setDraft("a", "Not sure");
    store.move(store.getSnapshot().current!, { kind: "dismiss" });
    store.undo();
    await pass(DECISION_CARD_UNDO_MS);
    expect(store.getSnapshot().current?.id).toBe("a");
    expect(store.draft("a")).toBe("Not sure");
    expect(api.answers).toEqual([]);
  });

  test("a paused goal is taken out of the stack; its chat isn't told", async () => {
    const request = { kind: "goal_paused", sourceKey: "goal" } as DecisionCard["request"];
    const api = server([card("g", { request })]);
    const store = await open(api);
    store.move(store.getSnapshot().current!, { kind: "dismiss" });
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.updates).toEqual([{ dismissed: true }]);
    expect(api.answers).toEqual([]);
  });

  test("only what nobody stands still for can be dismissed", () => {
    const of = (kind: string) =>
      decisionCardDismissible(
        card("a", { request: { kind, sourceKey: "s" } as DecisionCard["request"] }),
      );
    expect(["access", "goal_paused", "question", "approval"].map(of)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(decisionCardDismissible(card("a"))).toBe(true);
    expect(decisionCardDismissible(card("a", { kind: "fyi" }))).toBe(false);
    expect(decisionCardDismissible(card("a", { state: "with_agent" }))).toBe(false);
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
    expect(decisionCardYes(suggested, null, american).label).toBe("Green");
    expect(decisionCardYes(suggested, "a", american).move).toEqual({
      kind: "answer",
      answer: "choice",
      choiceId: "a",
    });
    expect(decisionCardYes(card("a", { kind: "fyi" }), null, american).label).toBe("Got it");
    // One that only words can answer has no yes.
    expect(decisionCardYes(card("a", { wordsOnly: true }), null, american).move).toBeNull();
    expect(
      decisionCardMoveWords(
        card("a", { noLabel: "Not yet" }),
        { kind: "answer", answer: "no" },
        american,
      ),
    ).toBe("Not yet");
  });

  test("the no button stands out only when the agent names it", () => {
    const noLabel = "Not yet";
    const leans = (over: Partial<DecisionCard>, choiceId = over.suggestedChoiceId ?? null) =>
      decisionCardLeansNo(card("a", { noLabel, ...over }), choiceId);
    expect(leans({ suggestedChoiceId: "no" })).toBe(true);
    // The words of the suggestion are never read for it.
    expect(leans({ suggestion: { pick: "No, not yet." } })).toBe(false);
    expect(leans({ suggestedChoiceId: "yes" })).toBe(false);
    expect(leans({ suggestedChoiceId: "no", noLabel: null })).toBe(false);
    const choices = [
      { id: "a", label: "Blue" },
      { id: "b", label: "Green" },
    ];
    // Neither of the two, until the person picks one.
    expect(leans({ choices, suggestedChoiceId: "no" })).toBe(true);
    expect(leans({ choices, suggestedChoiceId: "no" }, "a")).toBe(false);
    // A choice of that name is the choice.
    const named = [...choices, { id: "no", label: "None" }];
    expect(leans({ choices: named, suggestedChoiceId: "no" })).toBe(false);
    const other = card("a", { noLabel, suggestedChoiceId: "no" });
    expect(decisionCardYes(other, "no", american).move).toEqual(yes);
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

  test("a dismissed card says so in Earlier, not that it was read", () => {
    const stack = { unsent: new Map(), given: new Map() };
    const settled = card("a", {
      state: "done",
      answers: [answer({ answer: "seen", said: "Dismissed" })],
    });
    expect(decisionCardLastWords(settled, stack, "user:me", t)).toBe("You: Dismissed");
  });

  test("the advice leaves out what the agent didn't say", () => {
    expect(decisionCardAdvice(card("a", { ifYouWait: null }), t)).toEqual([]);
    expect(
      decisionCardAdvice(card("a", { suggestion: { pick: "Ship it", downside: "Later" } }), t),
    ).toEqual([
      { label: "I recommend", value: "Ship it" },
      { label: "Downside", value: "Later" },
      { label: "If you wait", value: "Nothing happens." },
    ]);
    const suggests = card("a", { suggestion: { pick: "Ship it", downside: "Later" } });
    expect([
      ...decisionCardSuggestion(suggests, t),
      ...decisionCardWithoutAnswer(suggests, t),
    ]).toEqual(decisionCardAdvice(suggests, t));
    // Nothing waits for an answer to something they only read.
    const read = card("a", { kind: "fyi", body: "The backup ran." });
    expect(decisionCardAdvice(read, t)).toEqual([]);
    expect(decisionCardListLine(read)).toBe("The backup ran.");
  });

  test("a card's line says it goes on until its end has been on screen, where there is room", () => {
    const page = { version: "a:1", content: 900, view: 400, offset: 0 };
    const first = decisionCardGoesOn(page, null);
    expect(first).toEqual({ more: true, line: true, end: null, next: 331 });
    const end = decisionCardGoesOn({ ...page, offset: 498 }, first.end);
    expect(end).toMatchObject({ more: false, line: false });
    expect(decisionCardGoesOn(page, end.end)).toMatchObject({ more: true, line: false });
    // Another version, or a picture that has loaded since, hasn't been seen.
    expect(decisionCardGoesOn({ ...page, version: "a:2" }, end.end).line).toBe(true);
    expect(decisionCardGoesOn({ ...page, content: 1_200 }, end.end).line).toBe(true);
    // Nothing is known before it is laid out.
    expect(decisionCardGoesOn({ ...page, content: 0 }, null)).toMatchObject({
      more: false,
      line: false,
      end: null,
    });
    // The text keeps most of the room, also when the line grows with the text.
    expect(decisionCardGoesOn({ ...page, view: 140 }, null)).toMatchObject({
      more: true,
      line: false,
    });
    expect(decisionCardGoesOn({ ...page, view: 200 }, null, 44).line).toBe(false);
    expect([0, 1, 2].map((choices) => decisionCardMoreBelow(choices, t))).toEqual([
      "More below",
      "1\u00a0more choice below",
      "2\u00a0more choices below",
    ]);
  });

  test("a card they only read says what they pressed, and a button's word isn't said twice", () => {
    const stack = { unsent: new Map(), given: new Map() };
    const words = (over: Partial<DecisionCard>, given: Partial<DecisionCard["answers"][number]>) =>
      decisionCardLastWords(
        card("a", { state: "done", answers: [answer(given)], ...over }),
        stack,
        "user:me",
        t,
      );
    const read = { kind: "fyi", yesLabel: "Yes" } as const;
    expect(words(read, { answer: "seen", said: "" })).toBe("You: Got it");
    expect(words({ ...read, yesLabel: "Good" }, { answer: "seen", said: "" })).toBe("You: Good");
    expect(words(read, { answer: "seen", said: "Thanks" })).toBe("You: Got it. Thanks");
    for (const [said, shown] of [
      ["No\n\nNo, don't order it.", "No, don't order it."],
      ["No\n\nno", "no"],
      ["No\n\nNo problem, go ahead", "No. No problem, go ahead"],
      ["No\n\nNot now", "No. Not now"],
      ["Yes\n\nBut wait until Monday", "Yes. But wait until Monday"],
    ] as const) {
      expect(words({}, { answer: said.startsWith("No") ? "no" : "yes", said })).toBe(
        `You: ${shown}`,
      );
    }
  });

  test("an earlier answer says whose it was", () => {
    const say = (by: Parameters<typeof answer>[0]) =>
      decisionCardEarlierWords(card("a", { answers: [answer(by)] }), "user:me", t);
    expect(say({})).toBe("You said “Not yet”");
    expect(say({ by: { subjectId: "user:kai", label: "Kai" } })).toBe("Kai said “Not yet”");
    expect(say({ agentSessionId: "s" })).toBe("Answered for you by an agent: Not yet");
    expect(say({ agentSessionId: "s", takenBackAt: "2026-01-05T10:00:00.000Z" })).toBe(
      "You took back “Not yet”",
    );
    // Another person's agent didn't answer for this one.
    const theirs = { by: { subjectId: "user:kai", label: "Kai" }, agentSessionId: "s" };
    expect(say(theirs)).toBe("Kai said “Not yet”");
    expect(decisionCardEarlierWords(card("a"), "user:me", t)).toBeNull();
  });

  test("the list says what became of a card", () => {
    const stack = { unsent: new Map(), given: new Map() };
    const done = card("a", { state: "done", answers: [answer()] });
    expect(decisionCardLastWords(done, stack, "user:me", t)).toBe("You: Not yet");
    expect(decisionCardLastWords(done, stack, "user:kai", t)).toBe("Ada: Not yet");
    // A button and what they wrote are one sentence, and their own paragraphs stay as they are.
    const says = (given: Partial<DecisionCardAnswer>) => {
      const answers = [{ ...done.answers[0]!, ...given }];
      return decisionCardLastWords({ ...done, answers }, stack, "user:me", t);
    };
    const said = "Merge\n\nOnly after the backup";
    expect(says({ answer: "yes", said })).toBe("You: Merge. Only after the backup");
    expect(says({ answer: "yes", said: "Ship it!\n\nToday" })).toBe("You: Ship it! Today");
    expect(says({ answer: "words", said })).toBe(`You: ${said}`);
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
    expect(decisionCardSwipeHint(card("a", { wordsOnly: true }), null, t)).toBe(
      "Swipe left for “No”",
    );
    expect(decisionCardSwipeHint(card("a", { wordsOnly: true, noLabel: null }), null, t)).toBe("");
    expect(decisionCardSwipeHint(card("a", { choices }), "b", t)).toBe(
      "Swipe right for “Green”, left for “No”",
    );
    expect(decisionCardSwipeHint(card("a", { kind: "fyi", noLabel: null }), null, t)).toBe(
      "Swipe right for “Got it”",
    );
  });
});

const question = (id: string, over: Partial<SessionHumanInputRequest> = {}) =>
  ({
    id,
    status: "pending",
    questions: [
      {
        id: "when",
        kind: "single_select",
        prompt: "When?",
        options: [
          { id: "now", label: "Now" },
          { id: "monday", label: "On Monday" },
        ],
        required: true,
        allowOther: true,
      },
    ],
    allowSkip: true,
    response: null,
    respondedBy: null,
    ...over,
  }) as SessionHumanInputRequest;

const asks = (id: string, over: Partial<DecisionCard> = {}): DecisionCard =>
  card(id, {
    ifYouWait: null,
    priority: 3,
    request: { kind: "question", sourceKey: `q-${id}`, round: null },
    ...over,
  });
const approval = (id: string, over: Partial<DecisionCard> = {}): DecisionCard =>
  asks(id, { request: { kind: "approval", sourceKey: `call-${id}`, round: null }, ...over });

const monday: SubmitHumanInputResponseRequest = {
  outcome: "answered",
  answers: [{ questionId: "when", values: ["monday"] }],
};
const send = { kind: "approval", decision: "approve", said: "Send" } as const;

describe("questions and approvals in the stack", () => {
  /** A stack with a question, an approval and a card. */
  const mixed = () => {
    const api = server([asks("ask"), approval("mail"), card("c")]);
    api.questions.set("q-ask", question("q-ask"));
    api.reviews.set("call-mail", "pending");
    return api;
  };
  const answer = (api: ReturnType<typeof server>, response = monday) =>
    questionMove(api.questions.get("q-ask")!, response, t);

  test("they are asked for, and stand in the order the server gives", async () => {
    const api = mixed();
    const store = await open(api);
    expect(api.withRequests).toBe(true);
    expect(ids(store.getSnapshot().waiting)).toEqual(["ask", "mail", "c"]);
  });

  test("a question's answer goes to its chat after the time to undo, once", async () => {
    const api = mixed();
    const store = await open(api);
    store.move(store.getSnapshot().current!, answer(api));
    const sent = store.sent("ask");
    expect(store.getSnapshot().current?.id).toBe("mail");
    await pass(DECISION_CARD_UNDO_MS - 1);
    expect(api.responses).toEqual([]);
    await pass(1);
    expect(api.responses).toEqual([{ response: monday, id: expect.any(String) }]);
    expect(await sent).toBe(true);
    // It is behind them, with what they said, though the server no longer lists it.
    const [last] = store.getSnapshot().settled;
    expect(decisionCardLastWords(last!, store.getSnapshot(), "me", t)).toBe("You: On Monday");
    await store.refresh();
    expect(ids(store.getSnapshot().settled)).toEqual(["ask"]);
    expect(store.getSnapshot().notice).toBeNull();
  });

  test("an approval reads the same here as on every other device", async () => {
    const api = mixed();
    const store = await open(api);
    const mail = store.getSnapshot().waiting.find((each) => each.id === "mail")!;
    store.move(mail, send);
    const said = () => {
      const stack = store.getSnapshot();
      const last = [...stack.withAgents, ...stack.settled].find((each) => each.id === "mail")!;
      return decisionCardLastWords(last, stack, "me", t);
    };
    // Both before it is sent and after, though the button said "Send".
    expect(said()).toBe("You: Approved");
    await pass(DECISION_CARD_UNDO_MS);
    expect(said()).toBe("You: Approved");
  });

  test("a read from before the answer doesn't bring the question back", async () => {
    const api = mixed();
    const store = await open(api);
    store.move(store.getSnapshot().current!, answer(api));
    let read!: () => void;
    api.slow.push(new Promise((resolve) => (read = resolve)));
    const reading = store.refresh();
    await pass(DECISION_CARD_UNDO_MS);
    read();
    await reading;
    expect(ids(store.getSnapshot().waiting)).toEqual(["mail", "c"]);
    // Nor does a list that still names it.
    api.cards = [asks("ask"), ...api.cards];
    await store.refresh();
    expect(ids(store.getSnapshot().waiting)).toEqual(["mail", "c"]);
    // The next question of the same call is another one.
    api.cards = [
      asks("ask", { request: { kind: "question", sourceKey: "q-ask", round: 1 } }),
      ...api.cards.slice(1),
    ];
    await store.refresh();
    expect(ids(store.getSnapshot().waiting)).toEqual(["ask", "mail", "c"]);
  });

  test("the inbox beside them leaves a request out, also just after it was answered", async () => {
    const api = mixed();
    const store = await open(api);
    const inbox = [{ id: "ask" }, { id: "mail" }, { id: "note" }];
    const beside = () => ids(entriesBesideCards(inbox, store.getSnapshot()) as DecisionCard[]);
    expect(beside()).toEqual(["note"]);
    // Answered in its chat: gone from the stack, while an older inbox still lists it.
    api.cards = api.cards.filter((each) => each.id !== "ask");
    await store.refresh();
    expect(ids(store.getSnapshot().waiting)).toEqual(["mail", "c"]);
    expect(beside()).toEqual(["note"]);
    // One that is still listed long after is something else the person should see.
    await pass(60_001);
    await store.refresh();
    expect(beside()).toEqual(["ask", "note"]);
    // Without cards, the inbox is the only place they are.
    expect(entriesBesideCards(inbox, null)).toBe(inbox);
    expect(entriesBesideCards(inbox, { ...store.getSnapshot(), enabled: false })).toBe(inbox);
  });

  test("Undo sends nothing, and tells the form it wasn't sent", async () => {
    const api = mixed();
    const store = await open(api);
    store.move(store.getSnapshot().current!, answer(api));
    const sent = store.sent("ask");
    store.undo();
    expect(await sent).toBe(false);
    expect(store.getSnapshot().current?.id).toBe("ask");
    await pass(DECISION_CARD_UNDO_MS * 2);
    expect(api.responses).toEqual([]);
  });

  test("offline, a question's answer waits and an approval doesn't", async () => {
    const api = mixed();
    const storage = memory();
    const store = await open(api, storage);
    api.failures = [new TypeError("offline"), new TypeError("offline"), new TypeError("offline")];
    store.move(store.getSnapshot().current!, answer(api));
    expect(unsentIn(storage)).toContain("monday");
    await pass(DECISION_CARD_UNDO_MS);
    expect(decisionCardsUnsentWords(store.getSnapshot(), t)).toMatch(/not sent yet/);

    store.show("mail");
    store.move(store.getSnapshot().current!, send);
    expect(unsentIn(storage)).not.toContain("Send");
    await pass(DECISION_CARD_UNDO_MS);
    // It waits again and says so; nothing tries it later on its own.
    expect(lostIn(store)).toEqual([
      ["Question mail?", "Send", "It didn't get through. The card waits for you again.", ""],
    ]);
    expect(unsentIn(storage)).not.toContain("Send");
    expect(ids(store.getSnapshot().waiting)).toEqual(["mail", "c"]);
    await pass(60_000);
    expect(api.decisions).toHaveLength(1);
    expect(api.responses).toHaveLength(3);
    expect(api.responses[0]!.id).toBe(api.responses[1]!.id);
  });

  describe("allowing, and not being asked again in this chat", () => {
    const allow = {
      kind: "approval",
      decision: "approve",
      access: true,
      said: "Allow, and don't ask again in this chat",
    } as const;
    const press = async () => {
      const api = mixed();
      const store = await open(api);
      store.show("mail");
      store.move(store.getSnapshot().current!, allow);
      return { api, store };
    };

    test("sends one request for both, after the time to undo", async () => {
      const { api, store } = await press();
      await pass(DECISION_CARD_UNDO_MS - 1);
      expect(api.accessCalls).toEqual([]);
      await pass(1);
      expect(api.accessCalls).toEqual([
        { approvalId: "call-mail", clientEventId: expect.any(String) },
      ]);
      expect([api.access, api.decisions]).toEqual(["workspace", []]);
      expect(ids(store.getSnapshot().settled)).toEqual(["mail"]);
    });

    test("Undo leaves neither behind", async () => {
      const { api, store } = await press();
      const [mail] = api.cards.filter((each) => each.id === "mail");
      expect(chatGivenAccess(store.getSnapshot(), mail!)).toBe(true);
      store.undo();
      expect(store.getSnapshot().current?.id).toBe("mail");
      // The card offers it again.
      expect(chatGivenAccess(store.getSnapshot(), mail!)).toBe(false);
      await pass(DECISION_CARD_UNDO_MS * 2);
      expect([api.accessCalls, api.decisions]).toEqual([[], []]);
    });

    test("the chat's other cards don't offer it again, and one made later may", async () => {
      const { store } = await press();
      const other = approval("other", { sessionId: "chat-mail" });
      const later = approval("later", {
        sessionId: "chat-mail",
        createdAt: "2999-01-01T00:00:00.000Z",
      });
      await pass(DECISION_CARD_UNDO_MS);
      expect(chatGivenAccess(store.getSnapshot(), other)).toBe(true);
      expect(chatGivenAccess(store.getSnapshot(), later)).toBe(false);
      expect(chatGivenAccess(store.getSnapshot(), { ...other, sessionId: "another" })).toBe(false);
    });

    test("nothing is allowed when the access is refused", async () => {
      const { api, store } = await press();
      api.accessFailures = [{ error: new OpenGeniApiError(403, "{}") }];
      await pass(600_000);
      expect(api.accessCalls).toHaveLength(1);
      expect([api.access, api.reviews.get("call-mail")]).toEqual([null, "pending"]);
      expect(ids(store.getSnapshot().waiting)).toContain("mail");
      expect(store.getSnapshot().lost).toHaveLength(1);
    });

    // The client reports a lost connection as status 0.
    for (const status of [0, 401, 502, 503]) {
      for (const done of [true, undefined]) {
        test(`after a ${status}, ${done ? "once done" : "before it was"}, the same request goes out again`, async () => {
          const { api, store } = await press();
          const error = new OpenGeniApiError(status, "");
          api.accessFailures = [{ error, ...(done ? { done } : {}) }];
          await pass(DECISION_CARD_UNDO_MS);
          const [first, second, ...more] = api.accessCalls;
          expect([second, more]).toEqual([first!, []]);
          expect(api.access).toBe("workspace");
          expect(ids(store.getSnapshot().settled)).toEqual(["mail"]);
          expect(store.getSnapshot().lost).toEqual([]);
        });
      }
    }

    test("when it doesn't get through at all, the card waits again and nothing tries later", async () => {
      const { api, store } = await press();
      const error = new OpenGeniApiError(0, "");
      api.accessFailures = [{ error }, { error }];
      await pass(600_000);
      expect(api.accessCalls).toHaveLength(2);
      expect([api.access, api.reviews.get("call-mail")]).toEqual([null, "pending"]);
      expect(ids(store.getSnapshot().waiting)).toContain("mail");
      expect(store.getSnapshot().lost).toHaveLength(1);
    });

    test("done, but no answer came either time: read from the chat", async () => {
      const { api, store } = await press();
      const error = new OpenGeniApiError(0, "");
      api.accessFailures = [{ error, done: true }, { error }];
      await pass(DECISION_CARD_UNDO_MS);
      expect(ids(store.getSnapshot().settled)).toEqual(["mail"]);
      expect(store.getSnapshot().lost).toEqual([]);
    });

    test("approved elsewhere while the access was refused isn't told as both", async () => {
      const { api, store } = await press();
      api.reviews.set("call-mail", "approved");
      api.accessFailures = [{ error: new OpenGeniApiError(403, "{}") }];
      await pass(DECISION_CARD_UNDO_MS);
      expect(api.access).toBeNull();
      expect(store.getSnapshot().lost).toHaveLength(1);
    });

    test("declined elsewhere first, the chat gets no access", async () => {
      const { api } = await press();
      api.reviews.set("call-mail", "rejected");
      await pass(DECISION_CARD_UNDO_MS);
      expect(api.access).toBeNull();
    });

    test("approved elsewhere first, the chat still gets the access", async () => {
      const { api, store } = await press();
      api.reviews.set("call-mail", "approved");
      await pass(DECISION_CARD_UNDO_MS);
      expect(api.access).toBe("workspace");
      expect(store.getSnapshot().lost).toEqual([]);
    });
  });

  test("an approval that did get through before the connection broke isn't asked again", async () => {
    const api = mixed();
    const store = await open(api);
    store.show("mail");
    api.reviews.set("call-mail", "approved");
    api.failures = [new TypeError("offline")];
    store.move(store.getSnapshot().current!, send);
    await pass(DECISION_CARD_UNDO_MS);
    expect(store.getSnapshot().notice).toBeNull();
    expect(ids(store.getSnapshot().settled)).toEqual(["mail"]);
  });

  const edits = { actionDigest: "digest", fields: { body: [{ text: "Three months, please." }] } };
  const sendMine: RequestMove = { ...send, edits, typed: "Three months, please." };

  test("the person's version that was taken as the connection broke is sent once", async () => {
    const api = mixed();
    const storage = memory();
    const store = await open(api, storage);
    store.show("mail");
    api.failures = [new TypeError("offline")];
    store.move(store.getSnapshot().current!, sendMine);
    // The email is not written down here: closed within the time to undo, nothing is sent.
    expect(unsentIn(storage) ?? "").not.toContain("Three months");
    await pass(DECISION_CARD_UNDO_MS);
    // Asked again as the same answer, which the server knows.
    expect(api.decisions).toHaveLength(2);
    expect(api.decisions[0]).toEqual(api.decisions[1]!);
    expect(api.decisions[1]).toMatchObject({ edits });
    expect(lostIn(store)).toEqual([]);
    expect(ids(store.getSnapshot().settled)).toEqual(["mail"]);
  });

  test("without a connection the person's version comes back with its words", async () => {
    const api = mixed();
    const store = await open(api);
    store.show("mail");
    api.failures = [new TypeError("offline"), new TypeError("offline"), new TypeError("offline")];
    store.move(store.getSnapshot().current!, sendMine);
    await pass(DECISION_CARD_UNDO_MS);
    expect(lostIn(store)).toEqual([
      [
        "Question mail?",
        "Send",
        "It didn't get through. The card waits for you again.",
        "Three months, please.",
      ],
    ]);
    expect(ids(store.getSnapshot().waiting)).toContain("mail");
    await pass(60_000);
    expect(api.reviews.get("call-mail")).toBe("pending");
  });

  test("a refusal is told in the server's own words, without its number", async () => {
    const api = mixed();
    const store = await open(api);
    const why = "The secret wasn't saved: the vault is read-only.";
    api.failures = [new OpenGeniApiError(422, JSON.stringify({ message: why, requestId: "abc" }))];
    store.move(store.getSnapshot().current!, answer(api));
    await pass(DECISION_CARD_UNDO_MS);
    expect(lostIn(store)[0]![2]).toBe(`It was refused: ${why}`);
  });

  test("a secret is never written down on the device", async () => {
    const api = mixed();
    const storage = memory();
    const store = await open(api, storage);
    const secret: SubmitHumanInputResponseRequest = {
      outcome: "answered",
      answers: [{ questionId: "when", values: [] }],
      secretAnswers: [{ questionId: "when", value: "hunter2", saveTo: "user" }] as never,
    };
    store.move(store.getSnapshot().current!, answer(api, secret));
    expect(unsentIn(storage)).toBeNull();
    expect(JSON.stringify(store.getSnapshot().undoable?.move)).toContain('"said":"');
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.responses[0]?.response).toEqual(secret);
  });

  test("answered in the chat meanwhile: the person hears what was answered", async () => {
    const api = mixed();
    const store = await open(api);
    store.move(store.getSnapshot().current!, answer(api));
    api.settleQuestion(
      "q-ask",
      { outcome: "answered", answers: [{ questionId: "when", values: ["now"] }] },
      "bea",
    );
    await pass(DECISION_CARD_UNDO_MS);
    expect(store.getSnapshot().notice).toBeNull();
    expect(lostIn(store)).toEqual([
      ["Question ask?", "On Monday", "Someone answered it first: “Now”", ""],
    ]);
    expect(ids(store.getSnapshot().settled)).toEqual([]);
  });

  test("answered offline and too late: the words come back, also after a restart", async () => {
    const api = mixed();
    const storage = memory();
    const store = await open(api, storage);
    api.failures = [new TypeError("offline")];
    const words: SubmitHumanInputResponseRequest = {
      outcome: "answered",
      answers: [{ questionId: "when", values: [], other: "After the holiday" }],
    };
    store.move(store.getSnapshot().current!, answer(api, words));
    await pass(DECISION_CARD_UNDO_MS);
    expect(store.getSnapshot().lost).toEqual([]);
    store.stop();
    // The agent went on, and the list no longer has the question.
    api.questions.set("q-ask", question("q-ask", { status: "expired" }));
    api.leaves("q-ask");
    api.failures = [new OpenGeniApiError(409, "{}")];
    const again = await open(api, storage);
    await pass(60_000);
    expect(lostIn(again)).toEqual([
      ["Question ask?", "", "Its time ran out first, so the agent went on.", "After the holiday"],
    ]);
    expect(api.responses).toHaveLength(2);
    again.stop();
    expect(lostIn(await open(api, storage))).toHaveLength(1);
  });

  test("a form's own words are told in full, apart from what was picked", () => {
    const [when] = question("q").questions;
    const asked = question("q", {
      questions: [
        when!,
        { ...when!, id: "why", kind: "text", options: [], allowOther: false },
        { ...when!, id: "key", kind: "secret", options: [], allowOther: false },
      ] as SessionHumanInputRequest["questions"],
    });
    const long = "Because the crew is away. ".repeat(30).trim();
    const move = questionMove(
      asked,
      {
        outcome: "answered",
        answers: [
          { questionId: "when", values: ["monday"], other: "or Tuesday" },
          { questionId: "why", values: [long] },
          { questionId: "key", values: [] },
        ],
      },
      t,
    );
    const lost = {
      id: "x",
      cardId: "q",
      asked: card("q"),
      move,
      instead: { kind: "expired" },
    } as const;
    expect(decisionCardLostWords(lost, t)).toMatchObject({
      did: "On Monday",
      words: `or Tuesday\n\n${long}`,
    });
  });

  test("two answers from the person: Earlier shows the one the agent got", async () => {
    const api = mixed();
    const store = await open(api);
    store.move(store.getSnapshot().current!, answer(api));
    const other = { outcome: "answered", answers: [{ questionId: "when", values: ["now"] }] };
    api.settleQuestion("q-ask", other as HumanInputResponse, "me");
    await pass(DECISION_CARD_UNDO_MS);
    expect(lostIn(store)).toEqual([
      ["Question ask?", "On Monday", "You had already answered it on another device: “Now”", ""],
    ]);
    const { settled } = store.getSnapshot();
    expect(
      settled.map((each) => decisionCardLastWords(each, store.getSnapshot(), "me", t)),
    ).toEqual(["You: Now"]);
    // The same answer from both is nothing to hear about.
    const same = mixed();
    const second = await open(same);
    second.move(second.getSnapshot().current!, answer(same));
    same.settleQuestion("q-ask", monday as HumanInputResponse, "me");
    await pass(DECISION_CARD_UNDO_MS);
    expect(lostIn(second)).toEqual([]);
    expect(ids(second.getSnapshot().settled)).toEqual(["ask"]);
  });

  test("answered questions and approvals are still in Earlier when the app starts again", async () => {
    const api = mixed();
    const store = await open(api);
    const asked = store.getSnapshot().current!;
    const earlier = (from: DecisionStackStore) => {
      const stack = from.getSnapshot();
      return stack.settled.map((each) => [each.title, decisionCardLastWords(each, stack, "me", t)]);
    };
    // An older server says nothing about them.
    expect(earlier(store)).toEqual([]);
    store.move(asked, answer(api));
    await pass(DECISION_CARD_UNDO_MS);
    const lately = (over: Partial<AnsweredDecisionCardRequest>): AnsweredDecisionCardRequest => ({
      workspaceId: asked.workspaceId,
      sessionId: asked.sessionId,
      sessionTitle: asked.sessionTitle,
      sessionAvatar: null,
      agentId: null,
      kind: "question",
      sourceKey: "q-ask",
      title: asked.title,
      answer: {
        questions: question("q").questions.map((each) => ({ ...each, validation: null })),
        response: monday as HumanInputResponse,
      },
      createdAt: "2026-01-05T08:00:00.000Z",
      answeredAt: new Date().toISOString(),
      ...over,
    });
    api.answered = [
      lately({}),
      lately({
        kind: "approval",
        sourceKey: "call",
        title: "Send email",
        answer: { decision: "reject" },
        workspaceId: "elsewhere",
        answeredAt: "2026-01-05T09:00:00.000Z",
      }),
    ];
    const both = [
      [asked.title, "You: On Monday"],
      ["Send email", "You: Declined"],
    ];
    // Listed once, though this app remembers the first one itself.
    await store.refresh();
    expect(earlier(store)).toEqual(both);
    const again = await open(api);
    expect(earlier(again)).toEqual(both);
    expect(again.getSnapshot().waiting.map(({ title }) => title)).not.toContain(asked.title);
    again.only("elsewhere");
    expect(earlier(again)).toEqual([["Send email", "You: Declined"]]);
  });

  test("the one on screen leaves: its chat says why, unless the person did it", async () => {
    const words = async (end: (api: ReturnType<typeof server>) => void) => {
      const api = mixed();
      const store = await open(api);
      end(api);
      await store.refresh();
      await pass(0);
      const { notice } = store.getSnapshot();
      return notice && decisionCardNoticeWords(notice, t);
    };
    const settledBy = (by: string) => (api: ReturnType<typeof server>) =>
      api.settleQuestion("q-ask", monday as HumanInputResponse, by);
    expect(await words(settledBy("bea"))).toBe("Already answered: On Monday");
    expect(await words(settledBy("me"))).toBeNull();
    const ends = (status: "expired" | "cancelled") => (api: ReturnType<typeof server>) => {
      api.questions.set("q-ask", question("q-ask", { status }));
      api.leaves("q-ask");
    };
    expect(await words(ends("expired"))).toBe("The agent went on without an answer.");
    expect(await words(ends("cancelled"))).toBe("No longer needed: Question ask?");
  });

  test("two devices approve at once: the second hears nothing it didn't ask for", async () => {
    const api = mixed();
    const store = await open(api);
    store.show("mail");
    store.move(store.getSnapshot().current!, send);
    api.reviews.set("call-mail", "approved");
    api.leaves("call-mail");
    await pass(DECISION_CARD_UNDO_MS);
    expect(store.getSnapshot().notice).toBeNull();
    // Declined here, approved there: what counts is said.
    const other = mixed();
    const late = await open(other);
    late.show("mail");
    late.move(late.getSnapshot().current!, { ...send, decision: "reject", said: "Don't send" });
    other.reviews.set("call-mail", "approved");
    other.leaves("call-mail");
    await pass(DECISION_CARD_UNDO_MS);
    expect(lostIn(late)).toEqual([["Question mail?", "Don't send", "It was approved first.", ""]]);
  });

  test("an approval doesn't count when somebody's own version was approved first", async () => {
    const api = mixed();
    const store = await open(api);
    store.show("mail");
    store.move(store.getSnapshot().current!, send);
    api.reviews.set("call-mail", "approved");
    api.edited.add("call-mail");
    api.leaves("call-mail");
    await pass(DECISION_CARD_UNDO_MS);
    expect(lostIn(store)).toEqual([
      ["Question mail?", "Send", "Another version of it was approved first.", ""],
    ]);
    expect(store.getSnapshot().settled.map(({ id }) => id)).not.toContain("mail");
  });

  test("what an answer says, and which way its card leaves", () => {
    const confirm = question("q", {
      questions: [
        {
          id: "ok",
          kind: "single_select",
          prompt: "Delete it?",
          confirm: true,
          options: [
            { id: "yes", label: "Delete" },
            { id: "no", label: "Keep it" },
          ],
          required: true,
          allowOther: false,
        },
      ],
    } as Partial<SessionHumanInputRequest>);
    const picks = (id: string) =>
      questionMove(
        confirm,
        { outcome: "answered", answers: [{ questionId: "ok", values: [id] }] },
        t,
      );
    expect([picks("yes"), picks("no")].map(decisionCardWay)).toEqual(["right", "left"]);
    expect(decisionCardMoveWords(card("a"), picks("no"), t)).toBe("Keep it");
    const skip = questionMove(confirm, { outcome: "skipped", agentDecides: true }, t);
    expect(decisionCardMoveWords(card("a"), skip, t)).toBe("Let the agent decide");
    expect(decisionCardWay(skip)).toBe("left");
    expect(decisionCardWay(send)).toBe("right");
  });
});

describe("Skill changes in the stack", () => {
  const skill = {
    sourceOperationId: "saved",
    skillId: "letters",
    revisionId: "next",
    expectedRevisionId: "now",
    expectedScopeVersion: 4,
  };
  const suggestion = (over: Partial<typeof skill> & { removalOperationId?: string } = {}) =>
    asks("skill", {
      priority: 2,
      request: {
        kind: "skill_change",
        sourceKey: "next",
        round: null,
        skill: { ...skill, ...over },
      },
    });
  /** The Skill as the server has it, beside a stack that lists its change while it waits. */
  const skills = (shown = suggestion()) => {
    const api = server([shown, card("c")]);
    const now = { activeRevisionId: "now" as string | null, pendingRevisionIds: ["next"] };
    const sent: Record<string, unknown>[] = [];
    const state = { now: now as typeof now | null, sent, api };
    const decide = (save: boolean) => async (_w: string, skillId: string, request: object) => {
      sent.push({ save, skillId, ...request });
      if (api.failures.length > 0) throw api.failures.shift();
      if (!state.now?.pendingRevisionIds.includes("next")) throw new OpenGeniApiError(409, "{}");
      state.now = { activeRevisionId: save ? "next" : "now", pendingRevisionIds: [] };
      api.leaves("next");
      return save ? { outcome: "applied" } : { outcome: "preserved", decision: "rejected" };
    };
    Object.assign(api.client, {
      readWorkspaceSkill: async () => {
        if (!state.now) throw new OpenGeniApiError(404, "{}");
        return state.now;
      },
      approveWorkspaceSkill: decide(true),
      rejectWorkspaceSkill: decide(false),
    });
    return state;
  };
  const answer = async (state: ReturnType<typeof skills>, shown: DecisionCard, value: string) => {
    const asked = await readDecisionCardRequest(state.api.client, shown as RequestCard);
    if (asked?.kind !== "question") throw new Error("It no longer waits");
    const { questions } = asked.request;
    return questionMove(
      asked.request,
      { outcome: "answered", answers: [{ questionId: questions[0]!.id, values: [value] }] },
      t,
    );
  };

  test("only a client that can show and settle one asks for them", async () => {
    const old = server([card("c")]);
    await open(old);
    expect(old.withSkillChanges).toBe(false);
    const { api } = skills();
    await open(api);
    expect(api.withSkillChanges).toBe(true);
  });

  test("Save puts this exact version in use, after the time to undo, once", async () => {
    const state = skills();
    const store = await open(state.api);
    const shown = store.getSnapshot().current!;
    store.move(shown, await answer(state, shown, "save"));
    await pass(DECISION_CARD_UNDO_MS - 1);
    expect(state.sent).toEqual([]);
    await pass(1);
    expect(state.sent).toMatchObject([
      {
        save: true,
        skillId: "letters",
        revisionId: "next",
        expectedRevisionId: "now",
        expectedScopeVersion: 4,
        operationId: expect.any(String),
      },
    ]);
    const [last] = store.getSnapshot().settled;
    expect(decisionCardLastWords(last!, store.getSnapshot(), "me", t)).toBe("You: Save");
    expect(store.getSnapshot().notice).toBeNull();
    expect(state.api.responses).toEqual([]);
  });

  test("Don't save declines it, and the Skill stays as it is", async () => {
    const state = skills();
    const store = await open(state.api);
    const shown = store.getSnapshot().current!;
    const move = await answer(state, shown, "skip");
    expect(move).toMatchObject({ no: true, said: "Don't save" });
    store.move(shown, move);
    await pass(DECISION_CARD_UNDO_MS);
    expect(state.sent).toMatchObject([{ save: false, revisionId: "next" }]);
    expect(lostIn(store)).toEqual([]);
  });

  test("a save that got through as the connection broke is not reported as lost", async () => {
    const state = skills();
    const store = await open(state.api);
    const shown = store.getSnapshot().current!;
    const move = await answer(state, shown, "save");
    state.api.failures = [new OpenGeniApiError(409, "{}")];
    state.now = { activeRevisionId: "next", pendingRevisionIds: [] };
    store.move(shown, move);
    await pass(DECISION_CARD_UNDO_MS);
    expect(lostIn(store)).toEqual([]);
  });

  test("replaced while they decided: they are told, and nothing is saved", async () => {
    const state = skills();
    const store = await open(state.api);
    const shown = store.getSnapshot().current!;
    const move = await answer(state, shown, "save");
    state.now = { activeRevisionId: "now", pendingRevisionIds: ["newer"] };
    state.api.leaves("next");
    store.move(shown, move);
    await pass(DECISION_CARD_UNDO_MS);
    await pass(0);
    expect(lostIn(store).map(([title, did]) => [title, did])).toEqual([
      ["Question skill?", "Save"],
    ]);
    expect(state.now.activeRevisionId).toBe("now");
  });

  test("an answer to the Skill as it was doesn't count once it is turned off", async () => {
    const state = skills();
    const store = await open(state.api);
    const before = store.getSnapshot().current!;
    const move = await answer(state, before, "save");
    const skillNow = { ...before.request!.skill!, expectedRevisionId: null };
    state.api.cards = state.api.cards.map((each) =>
      each.id === before.id ? { ...each, request: { ...each.request!, skill: skillNow } } : each,
    );
    await store.refresh();
    store.move(before, move);
    await pass(DECISION_CARD_UNDO_MS);
    expect(state.sent).toEqual([]);
    expect(lostIn(store).map(([title, did]) => [title, did])).toEqual([
      ["Question skill?", "Save"],
    ]);
  });

  test("what became of it is read from the Skill itself", async () => {
    const outcome = async (now: ReturnType<typeof skills>["now"], shown = suggestion()) => {
      const state = skills(shown);
      state.now = now;
      return await readDecisionCardRequestOutcome(state.api.client, shown as RequestCard);
    };
    const said = (decision: "approve" | "reject") =>
      ({ kind: "answered", by: null, answer: { decision } }) as const;
    expect(await outcome({ activeRevisionId: "now", pendingRevisionIds: ["next"] })).toBeNull();
    expect(await outcome({ activeRevisionId: "next", pendingRevisionIds: [] })).toEqual(
      said("approve"),
    );
    expect(await outcome({ activeRevisionId: "now", pendingRevisionIds: [] })).toEqual(
      said("reject"),
    );
    // Somebody saved another version, or another suggestion took its place.
    expect(await outcome({ activeRevisionId: "other", pendingRevisionIds: [] })).toEqual({
      kind: "gone",
    });
    expect(await outcome({ activeRevisionId: "now", pendingRevisionIds: ["newer"] })).toEqual({
      kind: "gone",
    });
    // The Skill is deleted: that is what was suggested, or the end of the suggestion.
    expect(await outcome(null)).toEqual({ kind: "gone" });
    expect(await outcome(null, suggestion({ removalOperationId: "next" }))).toEqual(
      said("approve"),
    );
  });

  test("one that deletes the Skill says so on its buttons", async () => {
    const shown = suggestion({ removalOperationId: "next" });
    const { api } = skills(shown);
    const read = await readDecisionCardRequest(api.client, shown as RequestCard);
    const options =
      read?.kind === "question" ? read.request.questions[0]!.options.map(({ label }) => label) : [];
    expect(options).toEqual(["Permanently delete", "Keep Skill"]);
  });
});

describe("a card the agent goes on without", () => {
  const assumed = (id: string) =>
    card(id, {
      state: "assumed",
      assumed: { pick: "Plan A", choiceId: null, at: "2026-01-05T08:30:00.000Z", early: false },
    });

  test("it says what happens otherwise, and what the agent went with", async () => {
    const waits = card("a", {
      ifYouWait: null,
      assume: { pick: "Plan A", at: new Date(Date.now() + 60_000).toISOString() },
    });
    expect(decisionCardAdvice(waits, t)[0]?.value).toStartWith("Plan A, ");
    const api = server([waits, card("b")]);
    const store = await open(api);
    api.cards = [card("b"), assumed("a")];
    await store.refresh();
    const stack = store.getSnapshot();
    expect(decisionCardNoticeWords(stack.notice!, t)).toBe("The agent went on with Plan A.");
    expect(decisionCardLastWords(stack.settled[0]!, stack, "me", t)).toBe("Went with Plan A");
  });

  test("the person can still change it, take that back, or leave it", async () => {
    const api = server([card("b"), assumed("a")]);
    const store = await open(api);
    store.change(store.getSnapshot().settled[0]!);
    expect(store.getSnapshot()).toMatchObject({ changing: true, current: { id: "a" } });
    expect(store.getSnapshot().next?.id).toBe("b");
    store.leave();
    expect(store.getSnapshot()).toMatchObject({ changing: false, current: { id: "b" } });

    store.change(store.getSnapshot().settled[0]!);
    store.move(store.getSnapshot().current!, yes);
    expect(store.getSnapshot().current?.id).toBe("b");
    expect(ids(store.getSnapshot().withAgents)).toEqual(["a"]);
    store.undo();
    expect(store.getSnapshot()).toMatchObject({ changing: true, current: { id: "a" } });
    store.move(store.getSnapshot().current!, yes);
    await pass(DECISION_CARD_UNDO_MS);
    expect(api.answers).toHaveLength(1);
  });
});

describe("an answer an agent gave for the person", () => {
  const given = (over: Partial<DecisionCardAnswer> = {}): DecisionCardAnswer => ({
    id: "given",
    revision: 1,
    by: { subjectId: "me", label: "Me" },
    agentSessionId: "another-chat",
    answer: "yes",
    choiceId: null,
    said: "Merge",
    createdAt: "2026-01-05T09:00:00.000Z",
    ...over,
  });
  const answered = (id: string, over: Partial<DecisionCardAnswer> = {}) =>
    card(id, { state: "with_agent", answers: [given({ id: `${id}-given`, ...over })] });

  test("it stands in a list of its own, newest first, and in no other", async () => {
    const api = server([
      card("a"),
      answered("old"),
      { ...answered("new", { createdAt: "2026-01-05T09:30:00.000Z" }), state: "done" },
      answered("mine", { agentSessionId: null }),
      answered("kari", { by: { subjectId: "kari", label: "Kari" } }),
    ]);
    const stack = (await open(api)).getSnapshot();
    expect(ids(stack.forYou)).toEqual(["new", "old"]);
    expect(ids(stack.withAgents)).toEqual(["mine", "kari"]);
    expect(ids(stack.settled)).toEqual([]);
    const say = (each: DecisionCard) => decisionCardLastWords(each, stack, "me", t);
    expect([...stack.forYou, ...stack.withAgents].map(say)).toEqual([
      "Merge",
      "Merge",
      "You: Merge",
      "Kari: Merge",
    ]);
  });

  test("the person hears when it happens to the card they are reading", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    api.set("a", { state: "with_agent", answers: [given()] });
    await store.refresh();
    const { current, notice } = store.getSnapshot();
    expect([current?.id, notice?.kind, notice?.card.id]).toEqual(["b", "answered_for_you", "a"]);
    expect(decisionCardNoticeWords(notice!, t)).toBe("Answered for you: Merge");
    // Their own answer on another device is no news to them.
    store.dismissNotice();
    api.set("b", { state: "with_agent", answers: [given({ agentSessionId: null })] });
    await store.refresh();
    expect(store.getSnapshot().notice).toBeNull();
  });

  test("their own answer came later: it says an agent was first", async () => {
    const api = server([card("a")]);
    const store = await open(api);
    const now = answered("a");
    api.failures.push(new OpenGeniApiError(409, JSON.stringify({ reason: "answered", card: now })));
    store.move(store.getSnapshot().current!, yes);
    api.set("a", now);
    await pass(DECISION_CARD_UNDO_MS);
    const { lost, notice } = store.getSnapshot();
    expect(notice).toBeNull();
    expect(lost.map((each) => decisionCardLostWords(each, t).instead)).toEqual([
      "An agent answered it for you first: “Merge”",
    ]);
  });

  test("taken back, the card is on screen again and says so", async () => {
    const api = server([card("a"), card("b")]);
    const store = await open(api);
    api.set("a", { state: "with_agent", answers: [given()] });
    await store.refresh();
    await store.takeBack(store.getSnapshot().notice!.card);
    const stack = store.getSnapshot();
    expect(api.takenBack).toEqual(["given"]);
    expect([stack.current?.id, stack.notice, ids(stack.forYou)]).toEqual(["a", null, []]);
    expect(decisionCardEarlierWords(stack.current!, "me", t)).toBe("You took back “Merge”");
    // A card that waits has no answer to take back.
    await store.takeBack(stack.current!);
    expect(api.takenBack).toHaveLength(1);
  });

  test("it leaves the filter that would hide it", async () => {
    const api = server([card("a"), { ...answered("b"), workspaceId: "home" }]);
    const store = await open(api);
    const [taken] = store.getSnapshot().forYou;
    store.only("w");
    await store.takeBack(taken!);
    expect(store.getSnapshot()).toMatchObject({ only: null, current: { id: "b" } });
  });

  test("over an answer to what the agent went on with, that is what stands again", async () => {
    const assumed = { pick: "Plan A", choiceId: null, at: "2026-01-05T08:30:00.000Z", early: true };
    const api = server([card("b"), { ...answered("a"), assumed }]);
    const store = await open(api);
    const take = api.client.takeBackDecisionCardAnswer;
    api.client.takeBackDecisionCardAnswer = async (target, id) => {
      await take(target, id);
      return api.set("a", { state: "assumed" });
    };
    await store.takeBack(store.getSnapshot().forYou[0]!);
    expect(store.getSnapshot()).toMatchObject({ changing: true, current: { id: "a" } });
  });

  test("without a connection it stays answered; a card that moved on shows as it is", async () => {
    const api = server([card("b"), answered("a")]);
    const store = await open(api);
    const [taken] = store.getSnapshot().forYou;
    api.failures.push(new TypeError("offline"));
    await expect(store.takeBack(taken!)).rejects.toThrow("offline");
    expect(ids(store.getSnapshot().forYou)).toEqual(["a"]);
    const now = { ...taken!, state: "waiting" as const, revision: 2 };
    api.failures.push(new OpenGeniApiError(409, JSON.stringify({ reason: "changed", card: now })));
    await store.takeBack(taken!);
    const stack = store.getSnapshot();
    expect([stack.notice?.kind, stack.current?.id, stack.current?.revision]).toEqual([
      "changed",
      "a",
      2,
    ]);
  });

  test("answered anew just before: the person hears that it still stands", async () => {
    const again = { id: "again", answer: "no", said: "Hold it" } as const;
    const settled = (over: Parameters<typeof given>[0]): Partial<DecisionCard> => ({
      state: "with_agent",
      answers: [given(), given({ ...again, ...over })],
    });
    const told = async (over: Parameters<typeof given>[0], how: "refused" | "accepted") => {
      const api = server([card("b"), card("a")]);
      const store = await open(api);
      store.open("a");
      api.set("a", answered("a"));
      await store.refresh();
      const { notice } = store.getSnapshot();
      expect(notice?.kind).toBe("answered_for_you");
      const now = api.set("a", settled(over));
      if (how === "refused") {
        api.failures.push(
          new OpenGeniApiError(409, JSON.stringify({ reason: "answered", card: now })),
        );
      } else api.client.takeBackDecisionCardAnswer = async () => now;
      await store.takeBack(notice!.card);
      const stack = store.getSnapshot();
      expect(stack.notice?.key).not.toBe(notice!.key);
      expect(stack.current?.id).toBe("b");
      return { store, words: decisionCardNoticeWords(stack.notice!, t) };
    };
    for (const how of ["refused", "accepted"] as const) {
      const { store, words } = await told({}, how);
      expect(words).toBe("Answered for you: Hold it");
      // The line is about the new answer, which can be taken back in its turn.
      expect(decisionCardAnsweredForYou(store.getSnapshot().notice!.card, "me")?.id).toBe("again");
      expect((await told({ agentSessionId: null }, how)).words).toBe(
        "You had already answered it on another device: “Hold it”",
      );
    }
  });

  test("a card that is gone with its chat leaves the stack; another refusal says why", async () => {
    const gone = new OpenGeniApiError(404, JSON.stringify({ error: { message: "Not found" } }));
    for (const back of ["takeBack", "bringBack"] as const) {
      const away = { ...card("a"), state: "away" as const, awayUntil: "2027-01-05T10:00:00.000Z" };
      const api = server([card("b"), back === "takeBack" ? answered("a") : away]);
      const store = await open(api);
      const stack = () => store.getSnapshot();
      const it = [...stack().forYou, ...stack().away][0]!;
      // The server still lists it, so it can't have left.
      api.failures.push(gone);
      await expect(store[back](it)).rejects.toBe(gone);
      expect([...ids(stack().forYou), ...ids(stack().away)]).toEqual(["a"]);
      api.failures.push(gone);
      api.cards = api.cards.filter((each) => each.id !== "a");
      await store[back](it);
      expect([...ids(stack().forYou), ...ids(stack().away)]).toEqual([]);
      expect(decisionCardNoticeWords(stack().notice!, t)).toBe(`No longer needed: ${it.title}`);
    }
    const body = JSON.stringify({ error: { message: "You can only read this chat." } });
    const words = (error: unknown) => decisionCardCouldntWords("take_back", error, t);
    expect([
      words(new OpenGeniApiError(403, body)),
      words(new OpenGeniApiError(503, "<html>")),
      words(new TypeError("Failed to fetch")),
      decisionCardCouldntWords("bring_back", new OpenGeniApiError(403, body), t),
    ]).toEqual([
      "Couldn't take it back. You can only read this chat.",
      "Couldn't take it back. Try again in a moment.",
      "Couldn't take it back. Check your connection and try again.",
      "Couldn't bring it back. You can only read this chat.",
    ]);
  });
});

test("a card's line in the list is one plain line, without the marks of its text", () => {
  const line = (over: Partial<DecisionCard>) => decisionCardListLine(card("a", over));
  expect(line({ ifYouWait: "The offer ends.", body: "# Text" })).toBe("The offer ends.");
  expect(
    line({
      ifYouWait: null,
      body: "## What is new\n\n> **Faster** search\n> > and [a new page](https://example.com)",
    }),
  ).toBe("What is new Faster search and a new page");
  // Neither a heading nor a quote.
  expect(line({ ifYouWait: null, body: "#4 is done, 3 > 2" })).toBe("#4 is done, 3 > 2");
});

describe("the order, one workspace, and news", () => {
  const at = (priority: DecisionCardPriority, over: Partial<DecisionCard> = {}) => ({
    priority,
    ...over,
  });

  test("a card the person moves takes its place at once and stays on screen", async () => {
    const api = server([
      card("now", at(5)),
      card("today", at(4)),
      card("work", at(3)),
      card("later", at(2)),
    ]);
    const store = await open(api);
    const moving = store.setPriority(store.getSnapshot().waiting[3]!, 4);
    // Among equals the older one first; these are as old, so by id.
    expect(ids(store.getSnapshot().waiting)).toEqual(["now", "later", "today", "work"]);
    expect(store.getSnapshot().current?.id).toBe("now");
    await moving;
    expect(api.updates).toEqual([{ priority: 4 }]);

    api.failures = [new TypeError("offline")];
    await store.setPriority(store.getSnapshot().current!, 1);
    expect(store.getSnapshot().notice?.kind).toBe("not_sent");
    expect(store.getSnapshot().current).toMatchObject({ id: "now", priority: 5 });
  });

  test("the nearest of the deadline and the agent's own time decides among equals", async () => {
    const api = server([
      card("a", at(3, { decideBy: "2026-02-01T10:00:00.000Z" })),
      card("b", at(3, { assume: { pick: "A", at: "2026-02-03T10:00:00.000Z" } })),
      card("c", at(1, { decideBy: "2026-02-02T10:00:00.000Z" })),
    ]);
    const store = await open(api);
    void store.setPriority(store.getSnapshot().waiting[2]!, 3);
    expect(ids(store.getSnapshot().waiting)).toEqual(["a", "c", "b"]);
  });

  test("one workspace alone: the rest is counted, and still counts on the badge", async () => {
    const api = server([
      card("a"),
      card("b", { workspaceId: "v" }),
      card("c", { workspaceId: "v", kind: "fyi" }),
    ]);
    const store = await open(api);
    store.only("v");
    const stack = store.getSnapshot();
    expect(ids(stack.waiting)).toEqual(["b", "c"]);
    expect(stack).toMatchObject({ only: "v", elsewhere: 1, current: { id: "b" } });
    expect(stack.workspaces).toEqual([
      { id: "w", waiting: 1 },
      { id: "v", waiting: 2 },
    ]);
    expect(decisionCardsNeedingYou(stack)).toBe(2);
    // What waits elsewhere keeps its alert and its line in the chat.
    expect(ids(stack.everywhere)).toEqual(["a", "b", "c"]);
    // A notification's card comes up whatever the filter hides.
    store.open("a");
    expect(store.getSnapshot()).toMatchObject({ only: null, current: { id: "a" } });
  });

  describe("at home in one workspace", () => {
    const both = () =>
      server([
        card("now", { workspaceId: "v", priority: 5 }),
        card("a"),
        card("b"),
        card("c", { workspaceId: "v" }),
        card("d", { workspaceId: "v", kind: "fyi" }),
      ]);
    const home = async (api = both()) => {
      const store = await open(api);
      store.settleIn("w");
      return store;
    };

    test("its cards show and count, and what can't wait elsewhere is told", async () => {
      const store = await home();
      const stack = store.getSnapshot();
      expect(ids(stack.waiting)).toEqual(["a", "b"]);
      expect(stack).toMatchObject({ only: "w", elsewhere: 3, needsYou: 4, current: { id: "a" } });
      expect(stack.here).toMatchObject({ workspaceId: "w", needsYou: 2 });
      expect(ids(stack.here.pressing)).toEqual(["now"]);
      // The count in the menu stays about the workspace while they look at one chat.
      store.enterChat("nowhere");
      expect(store.getSnapshot().here).toMatchObject({ workspaceId: "w", needsYou: 2 });
    });

    test("a card opened from outside stands among them until it is answered", async () => {
      const api = both();
      const store = await home(api);
      store.show("b");
      store.open("now");
      expect(store.getSnapshot()).toMatchObject({
        only: "w",
        elsewhere: 2,
        current: { id: "now" },
        here: { needsYou: 3, pressing: [] },
      });
      expect(ids(store.getSnapshot().waiting)).toEqual(["now", "a", "b"]);
      store.move(store.getSnapshot().current!, yes);
      expect(store.getSnapshot()).toMatchObject({ only: "w", here: { needsYou: 2 } });
      // Taken back, it is on screen again.
      store.undo();
      expect(store.getSnapshot()).toMatchObject({ only: "w", current: { id: "now" } });
      store.settleIn("w");
      expect(ids(store.getSnapshot().waiting)).toEqual(["a", "b"]);
    });

    test("a look at another workspace, or at all of them, is for now", async () => {
      const store = await home();
      store.only("v");
      expect(ids(store.getSnapshot().waiting)).toEqual(["now", "c", "d"]);
      // One from home while they look elsewhere doesn't end the look.
      store.open("b");
      expect(store.getSnapshot()).toMatchObject({ only: "v", current: { id: "b" } });
      store.only(null);
      expect(store.getSnapshot()).toMatchObject({ only: null, elsewhere: 0 });
      store.settleIn("w");
      expect(store.getSnapshot()).toMatchObject({ only: "w" });
      // They go to the other workspace.
      store.settleIn("v");
      expect(store.getSnapshot()).toMatchObject({ only: "v", current: { id: "now" } });
    });
  });

  test("something pressing that lands is told about without taking the screen", async () => {
    const api = server([card("a", at(2)), card("b", at(2))]);
    const store = await open(api);
    api.cards = [card("quiet", at(3)), ...api.cards];
    await store.refresh();
    expect(store.getSnapshot().news).toBeNull();
    api.cards = [card("fire", at(5)), ...api.cards];
    await store.refresh();
    expect(store.getSnapshot()).toMatchObject({ news: { id: "fire" }, current: { id: "a" } });
    await store.refresh();
    expect(store.getSnapshot().news?.id).toBe("fire");
    store.heard();
    expect(store.getSnapshot().news).toBeNull();
    api.cards = [card("flood", at(4)), ...api.cards];
    await store.refresh();
    store.show("flood");
    expect(store.getSnapshot()).toMatchObject({ news: null, current: { id: "flood" } });
  });
});

describe("one chat's cards, over that chat", () => {
  /** "top" started "sub", which started "deep"; "else" is a chat of its own. */
  const family = (...cards: DecisionCard[]) => {
    const api = server(cards);
    api.sessionParents = { sub: "top", deep: "sub" };
    return api;
  };
  const from = (id: string, sessionId: string, over: Partial<DecisionCard> = {}) =>
    card(id, { sessionId, ...over });
  /** What the chat says waits, which has to be what opens. */
  const counted = (store: DecisionStackStore, chat = "top") =>
    ids(decisionCardsInChat(store.getSnapshot(), chat));

  test("its own and those of every chat below it, in the stack's order", async () => {
    const store = await open(
      family(from("a", "else"), from("b", "deep"), from("c", "top"), from("d", "sub")),
    );
    expect(counted(store)).toEqual(["b", "c", "d"]);
    expect(counted(store, "sub")).toEqual(["b", "d"]);
    expect(counted(store, "deep")).toEqual(["b"]);
    expect(counted(store, "nothing here")).toEqual([]);
    store.enterChat("top");
    expect(store.getSnapshot()).toMatchObject({
      chat: "top",
      current: { id: "b" },
      next: { id: "c" },
      elsewhere: 0,
      workspaces: [],
    });
    expect(ids(store.getSnapshot().waiting)).toEqual(counted(store));
    // Every card still counts on the badge and keeps its alert.
    expect(ids(store.getSnapshot().everywhere)).toEqual(["a", "b", "c", "d"]);
    expect(decisionCardsNeedingYou(store.getSnapshot())).toBe(4);
  });

  test("an older server says only which chat a card is from", async () => {
    const api = family(from("b", "deep"), from("c", "top"));
    api.sessionParents = undefined;
    expect(counted(await open(api))).toEqual(["c"]);
  });

  test("a chat that stands under itself ends", async () => {
    const api = family(from("b", "deep"));
    api.sessionParents = { deep: "sub", sub: "deep" };
    const store = await open(api);
    expect(counted(store)).toEqual([]);
    expect(counted(store, "sub")).toEqual(["b"]);
  });

  test("the count and what opens stay the same through every answer", async () => {
    const api = family(from("a", "else"), from("b", "deep"), from("c", "top"), from("d", "sub"));
    const store = await open(api);
    store.enterChat("top");
    const same = (...expected: string[]) => {
      expect(counted(store)).toEqual(expected);
      expect(ids(store.getSnapshot().waiting)).toEqual(expected);
    };
    store.move(store.getSnapshot().current!, yes);
    same("c", "d");
    store.undo();
    same("b", "c", "d");
    expect(store.getSnapshot().current?.id).toBe("b");
    // Put away until tomorrow.
    store.move(store.getSnapshot().current!, { kind: "away", until: "2026-01-06T07:00:00.000Z" });
    same("c", "d");
    expect(ids(store.getSnapshot().away)).toEqual(["b"]);
    await pass(DECISION_CARD_UNDO_MS);
    same("c", "d");
    // Its agent takes one back, and another is answered on the phone.
    api.set("c", { state: "withdrawn", withdrawnBecause: "Found it." });
    await store.refresh();
    same("d");
    api.set("d", { state: "done" });
    await store.refresh();
    same();
    expect(store.getSnapshot().current).toBeNull();
    expect(ids(store.getSnapshot().everywhere)).toEqual(["a"]);
  });

  test("closing it leaves the inbox where it was", async () => {
    const api = family(from("a", "else"), from("b", "top"), from("c", "else"), from("d", "sub"));
    api.cards = api.cards.map((each) => (each.id === "c" ? { ...each, workspaceId: "v" } : each));
    const store = await open(api);
    store.show("c");
    store.only("v");
    store.enterChat("top");
    expect(store.getSnapshot()).toMatchObject({ only: null, current: { id: "b" } });
    store.show("d");
    expect(store.getSnapshot()).toMatchObject({ chat: "top", current: { id: "d" } });
    store.leaveChat("another");
    expect(store.getSnapshot().chat).toBe("top");
    store.leaveChat("top");
    expect(store.getSnapshot()).toMatchObject({ chat: null, only: "v", current: { id: "c" } });
    // What they had looked past stays behind them.
    store.only(null);
    expect(store.getSnapshot().next?.id).toBe("d");
  });

  test("opened from one of its own chats, it shows that chat, and goes back to the inbox", async () => {
    const store = await open(family(from("a", "else"), from("b", "deep"), from("c", "top")));
    store.show("c");
    store.enterChat("top");
    store.enterChat("sub");
    expect(ids(store.getSnapshot().waiting)).toEqual(["b"]);
    store.leaveChat("top");
    expect(store.getSnapshot().chat).toBe("sub");
    store.leaveChat("sub");
    expect(store.getSnapshot().current?.id).toBe("c");
  });

  test("a notification's card from another chat ends it, and stays on screen", async () => {
    const store = await open(family(from("a", "else"), from("b", "top"), from("c", "else")));
    store.enterChat("top");
    store.open("c");
    expect(store.getSnapshot()).toMatchObject({ chat: null, current: { id: "c" } });
    store.leaveChat("top");
    expect(store.getSnapshot().current?.id).toBe("c");
  });

  test("only what is about its own cards is told there", async () => {
    const api = family(from("a", "else"), from("b", "sub", { revision: 2 }), from("c", "top"));
    const store = await open(api);
    // Answered in the inbox: it can be undone there, not here.
    store.move(store.getSnapshot().current!, yes);
    expect(store.getSnapshot().undoable?.cardId).toBe("a");
    store.enterChat("top");
    expect(store.getSnapshot().undoable).toBeNull();
    // It turns out not to count.
    api.failures = [new OpenGeniApiError(422, "{}")];
    await pass(DECISION_CARD_UNDO_MS);
    expect(store.getSnapshot().lost).toEqual([]);
    // One of its own does.
    api.failures = [new OpenGeniApiError(422, "{}")];
    store.move(store.getSnapshot().current!, yes);
    expect(store.getSnapshot().undoable?.cardId).toBe("b");
    await pass(DECISION_CARD_UNDO_MS);
    expect(store.getSnapshot().lost.map((each) => each.cardId)).toEqual(["b"]);
    // Something pressing from another chat waits for the inbox, which tells it all.
    api.cards = [...api.cards, from("fire", "else", { priority: 5 })];
    await store.refresh();
    expect(store.getSnapshot().news).toBeNull();
    store.leaveChat("top");
    expect(store.getSnapshot().lost.map((each) => each.cardId)).toEqual(["a", "b"]);
    expect(store.getSnapshot().news?.id).toBe("fire");
  });

  test("it is done once the last answer is with its agent, and nothing has to be told", async () => {
    const api = family(from("a", "else"), from("b", "top"));
    const store = await open(api);
    const done = () => decisionCardsInChatDone(store.getSnapshot());
    expect(done()).toBe(false);
    store.enterChat("top");
    expect(done()).toBe(false);
    api.failures = [new TypeError("offline")];
    store.move(store.getSnapshot().current!, yes);
    // It can still be undone, and then it still has to go out.
    expect(done()).toBe(false);
    await pass(DECISION_CARD_UNDO_MS);
    expect(done()).toBe(false);
    await pass(2_000);
    expect(api.answers).toHaveLength(2);
    expect(done()).toBe(true);
    // The rest of the inbox is never done this way.
    store.leaveChat("top");
    expect(done()).toBe(false);
  });

  test("not done while an answer that didn't count has to be told", async () => {
    const api = family(from("b", "top"));
    const store = await open(api);
    store.enterChat("top");
    api.failures = [
      new OpenGeniApiError(
        409,
        JSON.stringify({ card: api.set("b", { state: "withdrawn" }), reason: "withdrawn" }),
      ),
    ];
    store.move(store.getSnapshot().current!, yes);
    await pass(DECISION_CARD_UNDO_MS);
    expect(store.getSnapshot().current).toBeNull();
    expect(decisionCardsInChatDone(store.getSnapshot())).toBe(false);
    store.dismissLost(store.getSnapshot().lost[0]!.id);
    expect(decisionCardsInChatDone(store.getSnapshot())).toBe(true);
  });

  describe("a request that is settled elsewhere is told before it is done", () => {
    /** One question or approval, alone in this chat or in the chat below it. */
    const alone = async (request: DecisionCard) => {
      const api = server([request]);
      const parents = { sub: "top" };
      // As the server does: only for chats that still have something in the list.
      Object.defineProperty(api, "sessionParents", {
        get: () => (api.cards.some((each) => each.sessionId === "sub") ? parents : {}),
      });
      api.questions.set("q-ask", question("q-ask"));
      api.reviews.set("call-mail", "pending");
      const store = await open(api);
      store.enterChat("top");
      expect(store.getSnapshot().current?.id).toBe(request.id);
      return { api, store, done: () => decisionCardsInChatDone(store.getSnapshot()) };
    };
    const lost = (store: DecisionStackStore) =>
      store.getSnapshot().lost.map(({ cardId, instead }) => [cardId, instead.kind]);
    const declined = (api: ReturnType<typeof server>) => {
      api.reviews.set("call-mail", "rejected");
      api.leaves("call-mail");
    };
    const rightAway: HumanInputResponse = {
      outcome: "answered",
      answers: [{ questionId: "when", values: ["now"] }],
    } as HumanInputResponse;

    for (const sessionId of ["top", "sub"]) {
      test(`${sessionId}: an approval somebody else declined first`, async () => {
        const { api, done, store } = await alone(approval("mail", { sessionId }));
        store.move(store.getSnapshot().current!, send);
        declined(api);
        await pass(DECISION_CARD_UNDO_MS);
        expect(lost(store)).toEqual([["mail", "answered"]]);
        // Its chat has nothing left in the list, and it is still told there.
        await store.refresh();
        expect(lost(store)).toEqual([["mail", "answered"]]);
        expect(done()).toBe(false);
        store.dismissLost(store.getSnapshot().lost[0]!.id);
        expect(done()).toBe(true);
      });

      test(`${sessionId}: a read finds it settled while the answer can be undone`, async () => {
        const { api, done, store } = await alone(asks("ask", { sessionId }));
        store.move(
          store.getSnapshot().current!,
          questionMove(api.questions.get("q-ask")!, monday, t),
        );
        api.settleQuestion("q-ask", rightAway, "somebody else");
        await store.refresh();
        expect(store.getSnapshot()).toMatchObject({ current: null, lost: [], underway: true });
        expect(done()).toBe(false);
        await pass(DECISION_CARD_UNDO_MS);
        expect(lost(store)).toEqual([["ask", "answered"]]);
        expect(done()).toBe(false);
      });

      test(`${sessionId}: a question on screen runs out of time`, async () => {
        const { api, done, store } = await alone(asks("ask", { sessionId }));
        const seen: boolean[] = [];
        store.subscribe(() => seen.push(done()));
        api.questions.set("q-ask", question("q-ask", { status: "expired" }));
        api.leaves("q-ask");
        await store.refresh();
        await pass(0);
        expect(store.getSnapshot().notice).toMatchObject({ kind: "expired", card: { id: "ask" } });
        // Not for a moment, or the stack had closed in front of them.
        expect(seen.length).toBeGreaterThan(0);
        expect(seen).not.toContain(true);
        store.dismissNotice();
        expect(done()).toBe(true);
      });
    }

    test("one the person answered themselves, elsewhere, leaves nothing to tell", async () => {
      const { api, done, store } = await alone(asks("ask", { sessionId: "sub" }));
      api.settleQuestion("q-ask", rightAway, "me");
      await store.refresh();
      await pass(0);
      expect(store.getSnapshot().notice).toBeNull();
      expect(done()).toBe(true);
    });

    test("nor does one whose chat can't be asked why it left", async () => {
      const { api, done, store } = await alone(asks("ask", { sessionId: "sub" }));
      api.leaves("q-ask");
      api.client.getHumanInputRequest = async () => {
        throw new TypeError("offline");
      };
      await store.refresh();
      await pass(0);
      expect(store.getSnapshot().notice).toBeNull();
      expect(done()).toBe(true);
    });

    test("an answer from another chat doesn't hold it", async () => {
      const api = family(from("a", "else"), from("b", "top"));
      const store = await open(api);
      store.move(store.getSnapshot().current!, yes);
      store.enterChat("top");
      api.set("b", { state: "done" });
      await store.refresh();
      store.dismissNotice();
      expect(store.getSnapshot()).toMatchObject({ underway: false, current: null });
      expect(decisionCardsInChatDone(store.getSnapshot())).toBe(true);
    });
  });

  test("whoever is in front takes it, also without knowing which chat had it", async () => {
    const store = await open(family(from("a", "else"), from("b", "top")));
    store.enterChat("top");
    store.leaveChat();
    expect(store.getSnapshot()).toMatchObject({ chat: null, current: { id: "a" } });
    store.leaveChat();
    expect(store.getSnapshot().current?.id).toBe("a");
  });
});
