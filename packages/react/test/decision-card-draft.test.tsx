import { afterEach, beforeAll, beforeEach, expect, jest, test } from "bun:test";
import {
  OpenGeniApiError,
  type AnswerDecisionCardRequest,
  type DecisionCard,
  type DecisionCardDraftVersion,
} from "@opengeni/sdk";
import {
  DECISION_CARD_UNDO_MS,
  DecisionStackStore,
  decisionCardLastWords,
  decisionCardLostWords,
  decisionCardNoticeWords,
  forgetDecisionCardDrafts,
  useDecisionCardDraft,
  type DecisionCardsClient,
  type DecisionCardStorage,
} from "../src/decision-cards-model";
import { createOpenGeniText } from "../src/messages/runtime";
import { clearToolReviewDrafts } from "../src/tool-review-edit-model";
import {
  clearUnsentToolReviews,
  unsentToolReviewCopyText,
  unsentToolReviewText,
  useUnsentToolReviews,
} from "../src/tool-review-unsent-model";
import { createDecisionCardsFixture } from "../src/testing/decision-cards-fixture";
import { actRun, registerDom, renderHook } from "./render-hook";

/*
 * The person's own version of a card's draft goes with exactly the answer they
 * gave, and is never lost without a word when somebody or something was first.
 */
registerDom();

const t = createOpenGeniText({});
const DRAFT = { to: "Ida Berg, Nordlys Hosting", subject: "Re: Offer for next year" };
const MINE = "Hi Ida,\n\nThree months, please.";
const ME = "user:reader";
const yes = { kind: "answer", answer: "yes" } as const;

/** The time goes by at once, and what it set off is done. */
const pass = (ms: number) =>
  actRun(async () => {
    jest.advanceTimersByTime(ms);
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  });

/** A read, with the time the made-up server takes; one that is under way is waited for first. */
async function read(begin: () => Promise<unknown>) {
  const reading = { done: false };
  void begin().then(() => (reading.done = true));
  for (let turn = 0; turn < 10 && !reading.done; turn += 1) await pass(1_000);
  expect(reading.done).toBe(true);
}

const closing: (() => void | Promise<void>)[] = [];
// React loads with the first hook, and must find the real clock.
beforeAll(async () => {
  await (await renderHook(() => null, undefined)).unmount();
});
beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  clearToolReviewDrafts();
  clearUnsentToolReviews();
  jest.useRealTimers();
});

function memory(): DecisionCardStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

async function open(
  prepare?: (client: DecisionCardsClient) => void,
  storage?: DecisionCardStorage,
  subjectId = ME,
) {
  const fixture = createDecisionCardsFixture({ scenario: "draft", pictures: {} });
  prepare?.(fixture.client);
  const store = new DecisionStackStore({ client: fixture.client, subjectId, storage });
  closing.push(() => store.stop());
  await read(() => store.start());
  const email = () => store.getSnapshot().everywhere.find((each) => each.id === "email")!;
  const { answers, ...rest } = fixture;
  return { ...rest, answers, store, email };
}

/** The card as its page has it, with the person's text in it. */
async function change(card: DecisionCard, text = MINE, subjectId = ME) {
  const view = await renderHook((now: DecisionCard) => useDecisionCardDraft(now, subjectId), card);
  closing.push(view.unmount);
  await actRun(() => view.result.current!.edit.start());
  await actRun(() => view.result.current!.edit.set("body", text));
  return view;
}

const conflict = (card: DecisionCard, draft?: DecisionCardDraftVersion) => {
  const last = {
    id: "other",
    revision: 1,
    by: { subjectId: ME, label: "Ingrid Solberg" },
    agentSessionId: null,
    answer: "yes" as const,
    choiceId: null,
    said: card.yesLabel,
    createdAt: new Date().toISOString(),
    ...(draft ? { draft } : {}),
  };
  const now: DecisionCard = { ...card, state: "with_agent", answers: [last] };
  return new OpenGeniApiError(409, JSON.stringify({ reason: "answered", card: now }));
};

test("two devices: the first version counts, and the second is handed back whole", async () => {
  const theirs = { ...DRAFT, text: "Hi Ida,\n\nFour months." };
  let asked: DecisionCard;
  const { email, store } = await open((client) => {
    client.answerDecisionCard = async () => {
      throw conflict(asked, theirs);
    };
  });
  asked = email();
  await change(asked);
  expect(await actRun(() => store.move(asked, yes))).toBe(true);
  await pass(DECISION_CARD_UNDO_MS + 100);
  const [lost, ...more] = store.getSnapshot().lost;
  expect(more).toEqual([]);
  const { did, instead, words } = decisionCardLostWords(lost!, t);
  expect(did).toBe("Send it");
  expect(instead).toContain("With changes to the text");
  expect(words).toBe(`To: ${DRAFT.to}\nSubject: ${DRAFT.subject}\n\n${MINE}`);
  // Told once: not again as a version that was never sent.
  await read(() => store.refresh());
  const unsent = await renderHook(() => useUnsentToolReviews({ cardsOf: ME }), undefined);
  closing.push(unsent.unmount);
  expect(unsent.result.current).toEqual([]);
});

test("answered on another device while they write: they hear it, and can copy their version", async () => {
  const { answerForThem, email, store } = await open();
  const { sessionId } = email();
  await change(email());
  expect(store.unsentCount()).toBe(1);
  answerForThem("email");
  await read(() => store.refresh());
  const unsent = await renderHook(
    () => useUnsentToolReviews({ scope: sessionId, cardsOf: ME }),
    undefined,
  );
  closing.push(unsent.unmount);
  expect(unsent.result.current).toHaveLength(1);
  const [entry] = unsent.result.current;
  expect(unsentToolReviewText(t, entry!)).toEqual({
    title: "Your version of this text wasn't sent",
    line: "It had already been decided, changed or withdrawn.",
  });
  expect(unsentToolReviewCopyText(t, entry!)).toContain(MINE);
  expect(store.unsentCount()).toBe(0);
});

test("two accounts in one app: each has its own version of a card, and loses it when it signs out", async () => {
  const other = "user:other";
  const first = await open();
  const mine = await change(first.email());
  first.store.stop();

  // The other account waits for nothing of the kind, and hears nothing of it.
  const second = await open(
    (client) => {
      client.listDecisionCards = async () => ({ enabled: true, cards: [], answered: [] });
    },
    undefined,
    other,
  );
  const told = await renderHook((cardsOf: string) => useUnsentToolReviews({ cardsOf }), other);
  closing.push(told.unmount);
  expect(told.result.current).toEqual([]);
  expect(second.store.unsentCount()).toBe(0);
  second.store.stop();
  // The same card in both: what one wrote is not what the other sees.
  const both = await open(undefined, undefined, other);
  const theirs = await renderHook(() => useDecisionCardDraft(both.email(), other), undefined);
  closing.push(theirs.unmount);
  expect(theirs.result.current!.shown.text).toContain("from six months to three");
  expect(both.store.unsentCount()).toBe(0);
  await change(both.email(), "Hi Ida, no.", other);

  // Back in the first: its version stands, and goes out with its answer.
  const again = await open();
  expect(mine.result.current!.shown.text).toBe(MINE);
  expect(again.store.unsentCount()).toBe(1);
  await actRun(() => forgetDecisionCardDrafts(other));
  expect(theirs.result.current!.shown.text).toContain("from six months to three");
  expect(both.store.unsentCount()).toBe(0);
  expect(await actRun(() => again.store.move(again.email(), yes))).toBe(true);
  await pass(DECISION_CARD_UNDO_MS + 600);
  expect(again.answers[0]!.draft!.text).toBe(MINE);
});

test("what one account is told of its version is not told in another, nor after it signs out", async () => {
  const { answerForThem, email, store } = await open();
  await change(email());
  answerForThem("email");
  await read(() => store.refresh());
  const told = async (cardsOf: string | undefined) => {
    const view = await renderHook(() => useUnsentToolReviews({ cardsOf }), undefined);
    await view.unmount();
    return view.result.current.length;
  };
  expect(await told(ME)).toBe(1);
  expect(await told("user:other")).toBe(0);
  expect(await told(undefined)).toBe(0);
  await actRun(() => forgetDecisionCardDrafts("user:other"));
  expect(await told(ME)).toBe(1);
  await actRun(() => forgetDecisionCardDrafts(ME));
  expect(await told(ME)).toBe(0);
});

test("a read from a server that is still to be updated doesn't close what they write", async () => {
  let old = false;
  let revision = 1;
  const { email, store } = await open((client) => {
    const list = client.listDecisionCards.bind(client);
    client.listDecisionCards = async (...asked) => {
      const now = await list(...asked);
      if (!old) return now;
      return {
        ...now,
        cards: now.cards.map(({ draftEditable: _, ...each }) => ({ ...each, revision })),
      };
    };
  });
  const view = await change(email());
  revision = email().revision;
  old = true;
  await read(() => store.refresh());
  await view.rerender(email());
  expect(view.result.current!.edit.editing).toBe(true);
  expect(view.result.current!.shown.text).toBe(MINE);
  // A newer card says for itself what it takes.
  revision += 1;
  await read(() => store.refresh());
  expect(email().draftEditable).toBeUndefined();
});

test("pressed without a connection, their version goes out from the next start of the app", async () => {
  const storage = memory();
  const first = await open(undefined, storage);
  await change(first.email());
  first.setOnline(false);
  await actRun(() => first.store.move(first.email(), yes));
  await pass(DECISION_CARD_UNDO_MS + 600);
  expect(first.answers).toEqual([]);
  first.store.stop();
  await actRun(() => clearToolReviewDrafts());

  const next = await open(undefined, storage);
  await pass(1_000);
  expect(next.answers).toMatchObject([{ answer: "yes", draft: { ...DRAFT, text: MINE } }]);
});

test("a no takes no version along; words do", async () => {
  const { answers, email, store } = await open();
  await change(email());
  await actRun(() => store.move(email(), { kind: "answer", answer: "no" }));
  await pass(DECISION_CARD_UNDO_MS + 600);
  expect(answers).toHaveLength(1);
  expect(answers[0]).not.toHaveProperty("draft");

  const other = await open();
  await change(other.email());
  await actRun(() =>
    other.store.move(other.email(), { kind: "answer", answer: "words", text: "Better?" }),
  );
  await pass(DECISION_CARD_UNDO_MS + 600);
  expect(other.answers).toMatchObject([
    { answer: "words", text: "Better?", draft: { ...DRAFT, text: MINE } },
  ] satisfies Partial<AnswerDecisionCardRequest>[]);
});

test("an answer an agent gave says the draft was changed, and the list says to what", async () => {
  const { email } = await open();
  const card = email();
  const draft = { ...DRAFT, text: MINE };
  expect(
    decisionCardNoticeWords(
      { key: 1, card, kind: "answered_by_you", answer: "yes", said: card.yesLabel, draft },
      t,
    ),
  ).toContain("With changes to the text");
  const { state, answers } = JSON.parse(
    (conflict(card, draft) as OpenGeniApiError & { body: string }).body,
  ).card as DecisionCard;
  const words = decisionCardLastWords(
    { ...card, state, answers },
    { given: new Map(), unsent: new Map() },
    ME,
    t,
  );
  expect(words).toContain(`Changed to: ${DRAFT.to} · ${DRAFT.subject} · Hi Ida,`);
});
