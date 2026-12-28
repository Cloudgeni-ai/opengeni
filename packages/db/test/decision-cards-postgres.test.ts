// Decision cards in the database (docs/decision-cards.md): one order that
// several agents change at once, one answer per card, and a private chat's
// cards seen only by the person who can open the chat.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import type { DecisionCardPriority } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  createDb,
  type DbClient,
  decisionCardAlertStands,
  decisionCardChatAudience,
  getDecisionCard,
  listDecisionCardPlaces,
  readDecisionStack,
  readPlacedDecisionCards,
  reopenDecisionCardForRemovedTurn,
  requestSessionArchive,
  setDecisionCardPriorityForPersonInTransaction,
  setDecisionCardPriorityInTransaction,
  unarchiveSession,
  updateDecisionCardPlace,
  withdrawDecisionCardInTransaction,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
} from "../src";
import { decisionCardDraft as draft, decisionCardFixture } from "./fixtures/decision-cards";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("decision-cards");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 8 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const setup = () => decisionCardFixture(client.db, shared!.admin);

describe("the order of a stack", () => {
  test("the highest priority first, then the nearest deadline, then the oldest", async () => {
    const { chat, post, titles } = await setup();
    const session = await chat();
    const by = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
    await post(session.id, "note", { draft: draft("note", { kind: "fyi" }) });
    await post(session.id, "ordinary");
    await post(session.id, "ordinary, newer");
    await post(session.id, "ordinary, due", {
      draft: draft("ordinary, due", { decideBy: by(48) }),
    });
    await post(session.id, "ordinary, due sooner", {
      draft: draft("ordinary, due sooner", { decideBy: by(2) }),
    });
    await post(session.id, "good to know", { priority: 1 });
    await post(session.id, "stands still", { priority: 3 });
    await post(session.id, "a note they must know", {
      draft: draft("a note they must know", { kind: "fyi" }),
      priority: 4,
    });
    await post(session.id, "now", { priority: 5 });
    expect(await titles()).toEqual([
      "now",
      "a note they must know",
      "stands still",
      "ordinary, due sooner",
      "ordinary, due",
      "ordinary",
      "ordinary, newer",
      "note",
      "good to know",
    ]);
  });

  test("an update keeps the card's priority and age, and takes its new deadline", async () => {
    const { chat, post, settle, titles } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship", { priority: 3 });
    await post(session.id, "newer", { priority: 3 });
    await post(session.id, "ship", { cardId, replaces: 1, draft: draft("ship 2") });
    expect(await titles()).toEqual(["ship 2", "newer"]);
    await settle(cardId, { revision: 2 });
    await post(session.id, "ship", { cardId, replaces: 2, draft: draft("ship 3") });
    expect(await titles()).toEqual(["ship 3", "newer"]);
    const decideBy = new Date(Date.now() + 3_600_000).toISOString();
    const next = await post(session.id, "due", { priority: 3, draft: draft("due", { decideBy }) });
    expect(await titles()).toEqual(["due", "ship 3", "newer"]);
    await post(session.id, "due", {
      cardId: next.cardId,
      replaces: 1,
      draft: draft("due no more"),
    });
    expect(await titles()).toEqual(["ship 3", "newer", "due no more"]);
    // Another kind of card starts from what that kind has.
    await post(session.id, "ship", {
      cardId,
      replaces: 3,
      draft: draft("shipped", { kind: "fyi" }),
    });
    expect(await titles()).toEqual(["newer", "due no more", "shipped"]);
  });

  test("the person's own priority wins over the agent's, in their stack only", async () => {
    const { db, scope, ada, bea, chat, post, settle, titles } = await setup();
    const session = await chat();
    const deciders = [ada, bea];
    const { cardId } = await post(session.id, "ship", { deciders, priority: 4 });
    await post(session.id, "other", { deciders, priority: 3 });
    const priority = async (subjectId: string) => {
      const card = await getDecisionCard(db, { ...scope, cardId, subjectId });
      return [card!.priority, card!.priorityByPerson];
    };
    await updateDecisionCardPlace(db, { ...scope, cardId, subjectId: ada, priority: 2 });
    expect(await titles(ada)).toEqual(["other", "ship"]);
    expect(await titles(bea)).toEqual(["ship", "other"]);
    await withWorkspaceSubjectRls(db, scope.workspaceId, ada, (tx) =>
      setDecisionCardPriorityInTransaction(tx, { ...scope, cardId, priority: 5 }),
    );
    expect(await priority(ada)).toEqual([2, true]);
    expect(await priority(bea)).toEqual([5, false]);
    await post(session.id, "ship", { cardId, deciders, replaces: 1, priority: 5 });
    await settle(cardId, { revision: 2 });
    await post(session.id, "ship", { cardId, deciders, replaces: 2, priority: 1 });
    expect(await priority(ada)).toEqual([2, true]);
    expect(await priority(bea)).toEqual([1, false]);
  });

  test("another agent's priority holds for one person while the card waits", async () => {
    const { db, scope, ada, bea, chat, post, settle } = await setup();
    const session = await chat();
    const deciders = [ada, bea];
    const { cardId } = await post(session.id, "ship", { deciders, priority: 3 });
    const reason = { agentSessionId: crypto.randomUUID(), because: "You said: not this week" };
    const change = (subjectId: string, priority: 1 | 4) =>
      withWorkspaceSubjectRls(db, scope.workspaceId, subjectId, (tx) =>
        setDecisionCardPriorityForPersonInTransaction(tx, {
          ...scope,
          cardId,
          subjectId,
          priority,
          reason,
        }),
      );
    const seen = async (subjectId: string) => {
      const card = await getDecisionCard(db, { ...scope, cardId, subjectId });
      return [card!.priority, card!.priorityReason];
    };
    await change(ada, 1);
    expect(await seen(ada)).toEqual([1, reason]);
    expect(await seen(bea)).toEqual([3, null]);
    // What is agreed with one of them leaves the other's as it was.
    await change(bea, 4);
    await change(ada, 1);
    expect([await seen(ada), await seen(bea)]).toEqual([
      [1, reason],
      [4, reason],
    ]);
    // The card's own agent repeats its number, or says nothing about it.
    const own = (priority: 3 | 5) =>
      withWorkspaceSubjectRls(db, scope.workspaceId, ada, (tx) =>
        setDecisionCardPriorityInTransaction(tx, { ...scope, cardId, priority }),
      );
    await own(3);
    await post(session.id, "ship", { cardId, deciders, replaces: 1, priority: 3 });
    await post(session.id, "ship", { cardId, deciders, replaces: 2 });
    expect(await seen(ada)).toEqual([1, reason]);
    // Another number is news.
    await own(5);
    expect(await seen(ada)).toEqual([5, null]);
    await change(ada, 4);
    await post(session.id, "ship", { cardId, deciders, replaces: 3, priority: 2 });
    expect(await seen(ada)).toEqual([2, null]);
    // The person's own choice takes its place, and stays.
    await change(ada, 4);
    await updateDecisionCardPlace(db, { ...scope, cardId, subjectId: ada, priority: 1 });
    expect(await seen(ada)).toEqual([1, null]);
    await change(ada, 4);
    expect(await seen(ada)).toEqual([1, null]);
    // A card that comes back asks anew.
    await change(bea, 4);
    await settle(cardId, { revision: 4 });
    await expect(change(bea, 1)).rejects.toThrow("already answered");
    await post(session.id, "ship", { cardId, deciders, replaces: 4 });
    expect(await seen(bea)).toEqual([2, null]);
    // Someone no longer asked takes their reason along.
    await change(bea, 4);
    await post(session.id, "ship", { cardId, deciders: [ada], replaces: 5 });
    await post(session.id, "ship", { cardId, deciders, replaces: 6 });
    expect(await seen(bea)).toEqual([2, null]);
    // What was agreed about a decision says nothing about news.
    await change(bea, 4);
    const news = draft("ship", { kind: "fyi" });
    await post(session.id, "ship", { cardId, deciders, replaces: 7, draft: news });
    expect(await seen(bea)).toEqual([1, null]);
  });

  test("what is settled comes after what waits, the latest first", async () => {
    const { db, scope, ada, chat, post, settle } = await setup();
    const session = await chat();
    const [first, second, waits] = [
      await post(session.id, "first", { priority: 5 }),
      await post(session.id, "second", { priority: 1 }),
      await post(session.id, "waits", { priority: 1 }),
    ];
    await settle(first.cardId);
    await settle(second.cardId);
    const places = await listDecisionCardPlaces(db, { ...scope, subjectId: ada });
    expect(places.map((place) => place.cardId)).toEqual([
      waits.cardId,
      second.cardId,
      first.cardId,
    ]);
  });

  test("a settled card takes no new priority", async () => {
    const { db, scope, ada, chat, post, settle } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship");
    await settle(cardId);
    await expect(
      updateDecisionCardPlace(db, { ...scope, cardId, subjectId: ada, priority: 5 }),
    ).rejects.toThrow("already answered");
    await expect(
      withWorkspaceSubjectRls(db, scope.workspaceId, ada, (tx) =>
        setDecisionCardPriorityInTransaction(tx, { ...scope, cardId, priority: 5 }),
      ),
    ).rejects.toThrow("already answered");
  });

  test("cards posted at the same moment all land", async () => {
    const { chat, post, titles } = await setup();
    const session = await chat();
    const names = Array.from({ length: 24 }, (_, index) => `card ${index}`);
    await Promise.all(names.map((name) => post(session.id, name)));
    expect((await titles()).sort()).toEqual([...names].sort());
  });
});

describe("many changes at once", () => {
  test("archiving a chat of several cards while each gets another priority", async () => {
    const { db, scope, ada, chat, post, titles } = await setup();
    const session = await chat();
    const other = await chat();
    const cards = [];
    for (let index = 0; index < 6; index++) cards.push(await post(session.id, `c${index}`));
    const elsewhere = await post(other.id, "elsewhere");
    for (let round = 0; round < 4; round++) {
      const outcomes = await Promise.allSettled([
        requestSessionArchive(db, { ...scope, sessionId: session.id, subjectId: ada }),
        ...[...cards]
          .reverse()
          .map(({ cardId }) =>
            updateDecisionCardPlace(db, { ...scope, cardId, subjectId: ada, priority: 4 }),
          ),
        updateDecisionCardPlace(db, {
          ...scope,
          cardId: elsewhere.cardId,
          subjectId: ada,
          priority: 4,
        }),
      ]);
      // A change of a card whose chat was archived first finds no card.
      const lost = outcomes.flatMap((outcome) =>
        outcome.status === "rejected" ? [String(outcome.reason)] : [],
      );
      expect(lost.filter((reason) => !reason.includes("Decision card not found"))).toEqual([]);
      expect(await titles()).toEqual(["elsewhere"]);
      await unarchiveSession(db, { ...scope, sessionId: session.id });
      expect((await titles()).sort()).toEqual(["c0", "c1", "c2", "c3", "c4", "c5", "elsewhere"]);
    }
  });
});

describe("a card's life", () => {
  test("an answer id that is taken is refused and the card still waits", async () => {
    const { chat, post, settle, titles } = await setup();
    const session = await chat();
    const first = await post(session.id, "first");
    const second = await post(session.id, "second");
    const answerId = crypto.randomUUID();
    await settle(first.cardId, { answerId });
    await expect(settle(second.cardId, { answerId })).rejects.toMatchObject({
      name: "DecisionCardAnswerIdError",
    });
    expect(await titles()).toEqual(["second"]);
    await settle(second.cardId);
  });

  test("the longest answer fits after the button's own words", async () => {
    const { db, scope, ada, chat, post, settle } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship");
    const said = `${"y".repeat(60)}\n\n${"w".repeat(20_000)}`;
    await settle(cardId, { said });
    const card = await getDecisionCard(db, { ...scope, cardId, subjectId: ada });
    expect(card?.answers[0]?.said).toBe(said);
  });

  test("the first answer wins and a second one changes nothing", async () => {
    const { db, scope, ada, chat, post, settle } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship");
    const outcomes = await Promise.allSettled([
      settle(cardId, { said: "Yes" }),
      settle(cardId, { answer: "no", said: "No" }),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const card = await getDecisionCard(db, { ...scope, cardId, subjectId: ada });
    expect(card?.answers).toHaveLength(1);
    expect(card?.state).toBe("done");
  });

  test("an answer to an older version is refused", async () => {
    const { chat, post, settle } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship");
    await post(session.id, "ship", { cardId, replaces: 1, draft: draft("ship", { body: "New" }) });
    await expect(settle(cardId)).rejects.toMatchObject({ reason: "changed" });
    await settle(cardId, { revision: 2 });
  });

  test("a returning card keeps its earlier answer", async () => {
    const { db, scope, ada, chat, post, settle, titles } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship");
    await post(session.id, "other");
    await settle(cardId, { answer: "words", said: "Which version?" });
    expect(await titles()).toEqual(["other"]);
    const again = await post(session.id, "ship", {
      cardId,
      replaces: 1,
      draft: draft("ship", { changed: "Added the version" }),
    });
    expect(again).toMatchObject({ revision: 2 });
    expect(await titles()).toEqual(["ship", "other"]);
    const card = await getDecisionCard(db, { ...scope, cardId, subjectId: ada });
    expect(card?.answers.map((answer) => answer.said)).toEqual(["Which version?"]);
  });

  test("taking back the queued message puts the card back where it stood", async () => {
    const { db, scope, chat, post, settle, titles } = await setup();
    const session = await chat();
    await post(session.id, "a");
    const { cardId } = await post(session.id, "b");
    await post(session.id, "c");
    const turnId = crypto.randomUUID();
    await settle(cardId, { turnId });
    expect(await titles()).toEqual(["a", "c"]);
    await withWorkspaceRls(db, scope.workspaceId, (tx) =>
      reopenDecisionCardForRemovedTurn(tx, { ...scope, turnId }),
    );
    expect(await titles()).toEqual(["a", "b", "c"]);
    await settle(cardId);
  });

  test("taking back an answer the agent already asked about again removes only the answer", async () => {
    const { db, scope, ada, chat, post, settle, titles } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship");
    const turnId = crypto.randomUUID();
    await settle(cardId, { turnId });
    await post(session.id, "ship", { cardId, replaces: 1, draft: draft("ship", { changed: "x" }) });
    await withWorkspaceRls(db, scope.workspaceId, (tx) =>
      reopenDecisionCardForRemovedTurn(tx, { ...scope, turnId }),
    );
    const card = await getDecisionCard(db, { ...scope, cardId, subjectId: ada });
    expect(card).toMatchObject({ state: "waiting", revision: 2, answers: [] });
    expect(await titles()).toEqual(["ship"]);
  });

  test("a chat's archive takes its waiting cards out and restoring brings them back", async () => {
    const { db, scope, ada, chat, post, settle, titles, alerts } = await setup();
    const session = await chat();
    const other = await chat();
    const waiting = await post(session.id, "waiting");
    const answered = await post(session.id, "answered");
    await settle(answered.cardId);
    await post(other.id, "elsewhere");
    const awayUntil = new Date(Date.now() + 3_600_000);
    await updateDecisionCardPlace(db, {
      ...scope,
      cardId: waiting.cardId,
      subjectId: ada,
      awayUntil,
    });
    await requestSessionArchive(db, { ...scope, sessionId: session.id, subjectId: ada });
    expect(await titles()).toEqual(["elsewhere"]);
    expect(await alerts(waiting.cardId)).toEqual([]);
    await unarchiveSession(db, { ...scope, sessionId: session.id });
    expect(await titles()).toEqual(["waiting", "elsewhere"]);
    // Still away until the person's own date, and still telling them then.
    expect((await alerts(waiting.cardId)).map((alert) => alert.due)).toEqual([awayUntil]);
    // The same once the moment to undo has passed.
    const earlier = new Date(Date.now() - 600_000);
    await requestSessionArchive(db, { ...scope, sessionId: session.id, subjectId: ada }, earlier);
    expect(await titles()).toEqual(["elsewhere"]);
    expect((await unarchiveSession(db, { ...scope, sessionId: session.id }))?.outcome).not.toBe(
      "undone",
    );
    expect(await titles()).toEqual(["waiting", "elsewhere"]);
  });
});

describe("phone alerts", () => {
  test("a decision that costs something today alerts, wherever it lands; nothing else does", async () => {
    const { chat, post, alerts } = await setup();
    const session = await chat();
    const keys = async (cardId: string) => (await alerts(cardId)).map((alert) => alert.key);
    // The only card in the stack, and still quiet.
    const calm = await post(session.id, "no hurry");
    expect(await keys(calm.cardId)).toEqual([]);
    expect(await keys((await post(session.id, "waits", { priority: 3 })).cardId)).toEqual([]);
    const now = await post(session.id, "now", { priority: 5 });
    const today = await post(session.id, "today", { priority: 4 });
    expect([await keys(now.cardId), await keys(today.cardId)]).toEqual([["r1"], ["r1"]]);
    const note = draft("note", { kind: "fyi" });
    expect(
      await keys((await post(session.id, "note", { draft: note, priority: 5 })).cardId),
    ).toEqual([]);
  });

  test("a card that comes back alerts by the same rule, once per version", async () => {
    const { chat, post, settle, alerts } = await setup();
    const session = await chat();
    const again = async (key: string, priority: DecisionCardPriority) => {
      const { cardId } = await post(session.id, key, { priority });
      await settle(cardId, { answer: "words", said: "Which version?" });
      expect(await alerts(cardId)).toEqual([]);
      await post(session.id, key, { cardId, replaces: 1, draft: draft(`${key} 2`) });
      const back = (await alerts(cardId)).map((alert) => alert.key);
      // Reworded while it waits.
      await post(session.id, key, { cardId, replaces: 2, draft: draft(`${key} 3`) });
      expect((await alerts(cardId)).map((alert) => alert.key)).toEqual(back);
      return back;
    };
    expect(await again("today", 4)).toEqual(["r2"]);
    expect(await again("waits", 3)).toEqual([]);
  });

  test("a card that became more pressing alerts, by its new text only", async () => {
    const { db, scope, ada, chat, post, alerts } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship");
    const keys = async () => (await alerts(cardId)).map((alert) => alert.key);
    await withWorkspaceSubjectRls(db, scope.workspaceId, ada, (tx) =>
      setDecisionCardPriorityInTransaction(tx, { ...scope, cardId, priority: 4 }),
    );
    expect(await keys()).toEqual([]);
    // Reworded, but no more pressing than it was.
    await post(session.id, "ship", { cardId, replaces: 1, draft: draft("ship 2") });
    expect(await keys()).toEqual([]);
    await post(session.id, "ship", { cardId, replaces: 2, draft: draft("ship 3"), priority: 5 });
    expect(await keys()).toEqual(["r3"]);
    // Theirs stays, so a higher number from the agent changes and alerts nothing.
    await updateDecisionCardPlace(db, { ...scope, cardId, subjectId: ada, priority: 1 });
    await post(session.id, "ship", { cardId, replaces: 3, draft: draft("ship 4"), priority: 5 });
    expect(await keys()).toEqual([]);
  });

  test("a card that became less pressing no longer alerts, whoever says so", async () => {
    const { db, scope, ada, bea, chat, post, alerts } = await setup();
    const session = await chat();
    const deciders = [ada, bea];
    const keys = async (cardId: string) => (await alerts(cardId)).map((alert) => alert.key);
    const as = (run: Parameters<typeof withWorkspaceSubjectRls<void>>[3]) =>
      withWorkspaceSubjectRls(db, scope.workspaceId, ada, run);
    const own = async (cardId: string, priority: DecisionCardPriority) =>
      await as((tx) => setDecisionCardPriorityInTransaction(tx, { ...scope, cardId, priority }));

    const byAgent = await post(session.id, "by its agent", { priority: 5 });
    await own(byAgent.cardId, 4);
    expect(await keys(byAgent.cardId)).toEqual(["r1"]);
    await own(byAgent.cardId, 3);
    expect(await keys(byAgent.cardId)).toEqual([]);

    // Who chose a level themselves keeps it, and the alert with it.
    const chosen = await post(session.id, "chosen", { deciders, priority: 4 });
    const place = { ...scope, cardId: chosen.cardId, subjectId: ada };
    await updateDecisionCardPlace(db, { ...place, priority: 5 });
    await own(chosen.cardId, 1);
    expect(await keys(chosen.cardId)).toEqual(["r1"]);

    const { cardId } = await post(session.id, "reworded", { priority: 4 });
    await post(session.id, "reworded", { cardId, replaces: 1, draft: draft("again") });
    expect(await keys(cardId)).toEqual(["r1"]);
    await post(session.id, "reworded", { cardId, replaces: 2, priority: 3 });
    expect(await keys(cardId)).toEqual([]);

    // Another agent, and the person, change it for one person only.
    for (const lower of [
      async (id: string) =>
        await as((tx) =>
          setDecisionCardPriorityForPersonInTransaction(tx, {
            ...scope,
            cardId: id,
            subjectId: ada,
            priority: 2,
            reason: { agentSessionId: crypto.randomUUID(), because: "Next week" },
          }),
        ),
      async (id: string) =>
        await updateDecisionCardPlace(db, { ...scope, cardId: id, subjectId: ada, priority: 2 }),
    ]) {
      const both = await post(session.id, crypto.randomUUID(), { deciders, priority: 4 });
      expect(await keys(both.cardId)).toEqual(["r1", "r1"]);
      await lower(both.cardId);
      expect(await keys(both.cardId)).toEqual(["r1"]);
    }
  });

  test("the person's own priority decides whether a card that comes back alerts", async () => {
    const { db, scope, ada, chat, post, settle, alerts } = await setup();
    const session = await chat();
    for (const [agents, theirs, alerted] of [
      [2, 4, ["r2"]],
      [5, 1, []],
    ] as const) {
      const key = `${agents} and ${theirs}`;
      const { cardId } = await post(session.id, key, { priority: agents });
      await updateDecisionCardPlace(db, { ...scope, cardId, subjectId: ada, priority: theirs });
      await settle(cardId, { answer: "words", said: "Which version?" });
      await post(session.id, key, { cardId, replaces: 1 });
      expect((await alerts(cardId)).map((alert) => alert.key)).toEqual([...alerted]);
    }
  });

  test("a card put away alerts when it returns, unless it is settled first", async () => {
    const { db, scope, ada, chat, post, settle, alerts } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship");
    const awayUntil = new Date(Date.now() + 3_600_000);
    await updateDecisionCardPlace(db, { ...scope, cardId, subjectId: ada, awayUntil });
    expect(await alerts(cardId)).toEqual([{ key: `back:${awayUntil.getTime()}`, due: awayUntil }]);
    // A new version keeps the person's own date.
    const back = [{ key: `back:${awayUntil.getTime()}`, due: awayUntil }];
    await post(session.id, "ship", { cardId, replaces: 1, draft: draft("ship 2") });
    expect(await alerts(cardId)).toEqual(back);
    // However pressing it became, or how little.
    await post(session.id, "ship", { cardId, replaces: 2, draft: draft("ship 3"), priority: 5 });
    expect(await alerts(cardId)).toEqual(back);
    await post(session.id, "ship", { cardId, replaces: 3, draft: draft("ship 4"), priority: 1 });
    await updateDecisionCardPlace(db, { ...scope, cardId, subjectId: ada, priority: 2 });
    expect(await alerts(cardId)).toEqual(back);
    await settle(cardId, { revision: 4 });
    expect(await alerts(cardId)).toEqual([]);
  });
});

describe("a card that no longer reaches its person", () => {
  test("keeps its place but counts for nothing", async () => {
    const { db, scope, ada, bea, chat, post } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship", { deciders: [ada, bea], priority: 4 });
    const stack = (subjectId: string) =>
      readDecisionStack(db, { accountId: scope.accountId, subjectId });
    expect(await stack(bea)).toMatchObject([
      { cardId, sessionId: session.id, key: "ship", sessionPrivate: false },
    ]);
    const alertKey = "r1";
    const stands = (subjectId: string) =>
      decisionCardAlertStands(db, { ...scope, subjectId, cardId, alertKey });
    expect(await stands(bea)).toBe(true);
    await shared!.admin`
      delete from workspace_memberships
      where workspace_id = ${scope.workspaceId} and subject_id = ${bea}`;
    expect(await stack(bea)).toEqual([]);
    expect(await stands(bea)).toBe(false);
    expect(
      (
        await decisionCardChatAudience(db, {
          ...scope,
          sessionId: session.id,
          subjectIds: [ada, bea],
        })
      ).canSee,
    ).toEqual(new Set([ada]));
    expect(await stack(ada)).toHaveLength(1);
    expect(await stands(ada)).toBe(true);
    await shared!.admin`
      update workspaces set settings = '{}'::jsonb where id = ${scope.workspaceId}`;
    expect(await stack(ada)).toEqual([]);
    expect(await stands(ada)).toBe(false);
  });

  test("a deleted chat leaves no alert standing", async () => {
    const { db, scope, ada, chat, post } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship", { priority: 4 });
    const alert = { ...scope, subjectId: ada, cardId, alertKey: "r1" };
    expect(await decisionCardAlertStands(db, alert)).toBe(true);
    await shared!.admin`delete from sessions where id = ${session.id}`;
    expect(await decisionCardAlertStands(db, alert)).toBe(false);
  });
});

describe("who sees a card", () => {
  test("a private chat's card, answers and alerts are its owner's alone", async () => {
    const { db, scope, ada, bea, chat, post, settle } = await setup();
    const session = await chat("user_private");
    const { cardId } = await post(session.id, "private", { priority: 4 });
    const seenBy = async (subjectId: string) =>
      await withWorkspaceSubjectRls(db, scope.workspaceId, subjectId, async (tx) => {
        const rows = await tx.execute(sql`select
          (select count(*)::int from decision_cards) as cards,
          (select count(*)::int from decision_card_answers) as answers,
          (select count(*)::int from decision_card_alerts) as alerts`);
        return (rows as unknown as Record<string, number>[])[0];
      });
    expect(await seenBy(ada)).toEqual({ cards: 1, answers: 0, alerts: 1 });
    expect(await seenBy(bea)).toEqual({ cards: 0, answers: 0, alerts: 0 });
    expect(await getDecisionCard(db, { ...scope, cardId, subjectId: bea })).toBeNull();
    // Even a place in her own stack shows her nothing of it.
    expect(
      await readPlacedDecisionCards(db, bea, [
        {
          cardId,
          workspaceId: scope.workspaceId,
          kind: "decision",
          open: true,
          awayUntil: null,
          priority: 2,
          priorityByPerson: false,
          decideBy: null,
          createdAt: new Date().toISOString(),
        },
      ]),
    ).toEqual([]);
    expect(
      await decisionCardChatAudience(db, {
        ...scope,
        sessionId: session.id,
        subjectIds: [ada, bea],
      }),
    ).toEqual({ private: true, canSee: new Set([ada]) });
    await expect(
      withWorkspaceSubjectRls(db, scope.workspaceId, bea, (tx) =>
        withdrawDecisionCardInTransaction(tx, { ...scope, cardId }),
      ),
    ).resolves.toBe(false);
    await settle(cardId);
    expect(await seenBy(ada)).toEqual({ cards: 1, answers: 1, alerts: 0 });
    expect(await seenBy(bea)).toEqual({ cards: 0, answers: 0, alerts: 0 });
  });

  test("only someone the card asks can settle it", async () => {
    const { bea, chat, post, settle, titles } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship");
    await expect(settle(cardId, { subjectId: bea })).rejects.toThrow();
    expect(await titles()).toEqual(["ship"]);
  });
});
