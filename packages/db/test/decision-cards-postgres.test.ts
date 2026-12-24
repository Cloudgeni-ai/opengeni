// Decision cards in the database (docs/decision-cards.md): one order that
// several agents change at once, one answer per card, and a private chat's
// cards seen only by the person who can open the chat.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  createDb,
  type DbClient,
  decisionCardAlertStands,
  decisionCardChatAudience,
  getDecisionCard,
  readDecisionStack,
  readPlacedDecisionCards,
  reopenDecisionCardForRemovedTurn,
  requestSessionArchive,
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

describe("the shared order", () => {
  test("a card goes where it was put, FYIs stay below every decision", async () => {
    const { ada, chat, post, titles } = await setup();
    const session = await chat();
    const first = await post(session.id, "first");
    await post(session.id, "note", {
      draft: draft("note", { kind: "fyi" }),
      placement: { subjectId: ada, place: "top" },
    });
    await post(session.id, "last");
    await post(session.id, "top", { placement: { subjectId: ada, place: "top" } });
    await post(session.id, "after first", {
      placement: { subjectId: ada, place: { after: first.cardId } },
    });
    await post(session.id, "before first", {
      placement: { subjectId: ada, place: { before: first.cardId } },
    });
    expect(await titles()).toEqual(["top", "before first", "first", "after first", "last", "note"]);
  });

  test("agents placing cards at the same moment all land, in one order", async () => {
    const { ada, chat, post, titles } = await setup();
    const session = await chat();
    const anchor = await post(session.id, "anchor");
    const names = Array.from({ length: 24 }, (_, index) => `card ${index}`);
    await Promise.all(
      names.map((name, index) =>
        post(session.id, name, {
          placement: {
            subjectId: ada,
            place: index % 2 === 0 ? { before: anchor.cardId } : { after: anchor.cardId },
          },
        }),
      ),
    );
    const order = await titles();
    expect([...order].sort()).toEqual([...names, "anchor"].sort());
    const at = order.indexOf("anchor");
    expect(order.slice(0, at).every((name) => Number(name.slice(5)) % 2 === 0)).toBe(true);
    expect(order.slice(at + 1).every((name) => Number(name.slice(5)) % 2 === 1)).toBe(true);
  });

  test("room runs out between two cards and the order still holds", async () => {
    const { ada, chat, post, titles } = await setup();
    const session = await chat();
    const top = await post(session.id, "top");
    await post(session.id, "bottom");
    const expected: string[] = [];
    // Each lands right under the top card, halving the room every time.
    for (let index = 0; index < 26; index++) {
      await post(session.id, `n${index}`, {
        placement: { subjectId: ada, place: { after: top.cardId } },
      });
      expected.unshift(`n${index}`);
    }
    expect(await titles()).toEqual(["top", ...expected, "bottom"]);
  });

  test("a place next to a card that is gone is refused", async () => {
    const { ada, chat, post, settle, titles } = await setup();
    const session = await chat();
    const gone = await post(session.id, "gone");
    await settle(gone.cardId);
    await expect(
      post(session.id, "new", { placement: { subjectId: ada, place: { before: gone.cardId } } }),
    ).rejects.toThrow("is not a waiting decision");
    expect(await titles()).toEqual([]);
  });
});

describe("many changes at once", () => {
  test("archiving a chat of several cards while each of them is moved", async () => {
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
            updateDecisionCardPlace(db, { ...scope, cardId, subjectId: ada, placement: "top" }),
          ),
        updateDecisionCardPlace(db, {
          ...scope,
          cardId: elsewhere.cardId,
          subjectId: ada,
          placement: "top",
        }),
      ]);
      // A move of a card whose chat was archived first finds no card to move.
      const lost = outcomes.flatMap((outcome) =>
        outcome.status === "rejected" ? [String(outcome.reason)] : [],
      );
      expect(lost.filter((reason) => !reason.includes("Decision card not found"))).toEqual([]);
      expect(await titles()).toEqual(["elsewhere"]);
      await unarchiveSession(db, { ...scope, sessionId: session.id });
      expect((await titles()).sort()).toEqual(["c0", "c1", "c2", "c3", "c4", "c5", "elsewhere"]);
    }
  });

  test("spacing the order out again doesn't wait for a chat that is being deleted", async () => {
    const { ada, chat, post, titles } = await setup();
    const session = await chat();
    const leaving = await chat();
    const top = await post(session.id, "top");
    const gone = await post(leaving.id, "gone");
    await post(session.id, "bottom");
    const under = { subjectId: ada, place: { after: top.cardId } };
    const connection = await shared!.admin.reserve();
    try {
      await connection`begin`;
      await connection`delete from decision_card_places where card_id = ${gone.cardId}`;
      // Enough to run out of room between two neighbours.
      for (let index = 0; index < 22; index++) {
        await post(session.id, `n${index}`, { placement: under });
      }
      await connection`commit`;
    } finally {
      connection.release();
    }
    const order = await titles();
    expect(order[0]).toBe("top");
    expect(order.at(-1)).toBe("bottom");
    expect(order).toHaveLength(24);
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

  test("a returning card goes to the top with its earlier answer", async () => {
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
    expect(again).toMatchObject({ revision: 2, first: [ada] });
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
  test("only a decision that lands first alerts, once per version", async () => {
    const { ada, chat, post, alerts } = await setup();
    const session = await chat();
    const top = await post(session.id, "top");
    const below = await post(session.id, "below");
    const note = await post(session.id, "note", { draft: draft("note", { kind: "fyi" }) });
    expect((await alerts(top.cardId)).map((alert) => alert.key)).toEqual(["r1"]);
    expect(await alerts(below.cardId)).toEqual([]);
    expect(await alerts(note.cardId)).toEqual([]);
    // The same card, reworded where it stands, stays quiet.
    await post(session.id, "below", { cardId: below.cardId, replaces: 1 });
    expect(await alerts(below.cardId)).toEqual([]);
    const above = await post(session.id, "above", { placement: { subjectId: ada, place: "top" } });
    expect((await alerts(above.cardId)).map((alert) => alert.key)).toEqual(["r1"]);
  });

  test("a card put away alerts when it returns, unless it is settled first", async () => {
    const { db, scope, ada, chat, post, settle, alerts } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship");
    const awayUntil = new Date(Date.now() + 3_600_000);
    await updateDecisionCardPlace(db, { ...scope, cardId, subjectId: ada, awayUntil });
    expect(await alerts(cardId)).toEqual([{ key: `back:${awayUntil.getTime()}`, due: awayUntil }]);
    // A new version keeps the person's own date.
    await post(session.id, "ship", { cardId, replaces: 1, draft: draft("ship 2") });
    expect(await alerts(cardId)).toEqual([{ key: `back:${awayUntil.getTime()}`, due: awayUntil }]);
    await settle(cardId, { revision: 2 });
    expect(await alerts(cardId)).toEqual([]);
  });

  test("the first awake card alerts although one that is away stands above it", async () => {
    const { db, scope, ada, chat, post, alerts } = await setup();
    const session = await chat();
    const away = await post(session.id, "away");
    await updateDecisionCardPlace(db, {
      ...scope,
      cardId: away.cardId,
      subjectId: ada,
      awayUntil: new Date(Date.now() + 3_600_000),
    });
    const next = await post(session.id, "next");
    expect((await alerts(next.cardId)).map((alert) => alert.key)).toEqual(["r1"]);
  });
});

describe("a card that no longer reaches its person", () => {
  test("keeps its place but counts for nothing", async () => {
    const { db, scope, ada, bea, chat, post } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship", { deciders: [ada, bea] });
    const stack = (subjectId: string) =>
      readDecisionStack(db, { accountId: scope.accountId, subjectId });
    expect((await stack(bea)).entries).toMatchObject([
      { cardId, sessionId: session.id, key: "ship", sessionPrivate: false },
    ]);
    const alertKey = "r1";
    const stands = (subjectId: string) =>
      decisionCardAlertStands(db, { ...scope, subjectId, cardId, alertKey });
    expect(await stands(bea)).toBe(true);
    await shared!.admin`
      delete from workspace_memberships
      where workspace_id = ${scope.workspaceId} and subject_id = ${bea}`;
    expect(await stack(bea)).toEqual({ entries: [], hidden: new Set([cardId]) });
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
    // A card above everything she still sees is the first one again.
    const next = await post(session.id, "next", {
      deciders: [bea],
      hidden: new Map([[bea, new Set([cardId])]]),
    });
    expect(next.first).toEqual([bea]);

    expect((await stack(ada)).entries).toHaveLength(1);
    expect(await stands(ada)).toBe(true);
    await shared!.admin`
      update workspaces set settings = '{}'::jsonb where id = ${scope.workspaceId}`;
    expect(await stack(ada)).toEqual({ entries: [], hidden: new Set([cardId]) });
    expect(await stands(ada)).toBe(false);
  });

  test("a deleted chat leaves no alert standing", async () => {
    const { db, scope, ada, chat, post } = await setup();
    const session = await chat();
    const { cardId } = await post(session.id, "ship");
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
    const { cardId } = await post(session.id, "private");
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
        { cardId, workspaceId: scope.workspaceId, kind: "decision", open: true, awayUntil: null },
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
