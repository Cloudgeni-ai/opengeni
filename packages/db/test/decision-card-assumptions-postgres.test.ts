// A decision card that says what its agent goes on with (docs/decision-cards.md):
// it closes at its time once, tells the agent once, and never beats an answer.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  assumeDecisionCardInTransaction,
  createDb,
  type DbClient,
  decisionCardAssumptionsAvailable,
  type DueDecisionCard,
  getDecisionCard,
  listDecisionCardPlaces,
  listDueDecisionCards,
  mutateSessionControlInTransaction,
  reopenDecisionCardForRemovedTurn,
  requestSessionArchive,
  setDecisionCardPriorityInTransaction,
  takeBackDecisionCardAnswerInTransaction,
  settleDueDecisionCard,
  unarchiveSession,
  updateDecisionCardPlace,
  withdrawDecisionCardInTransaction,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectRls,
} from "../src";
import { decisionCardDraft as draft, decisionCardFixture } from "./fixtures/decision-cards";

setDefaultTimeout(60_000);

const LIST = "opengeni_private.list_due_decision_cards_v1(integer)";

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("decision-card-assumptions");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 8 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const minutes = (count: number) => new Date(Date.now() + count * 60_000);

async function setup() {
  const { admin } = shared!;
  const cards = await decisionCardFixture(client.db, admin);
  const { scope, ada } = cards;
  /** A card that goes with "the small box" after `at`. */
  const ask = async (
    sessionId: string,
    title: string,
    at: Date | null,
    options: Parameters<typeof cards.post>[2] & { change?: Record<string, unknown> } = {},
  ) => {
    const { change, ...rest } = options;
    return await cards.post(sessionId, title, {
      draft: draft(title, {
        ifYouWait: null,
        assume: { pick: "The small box", ...(at ? { at: at.toISOString() } : {}) },
        ...change,
      }),
      ...rest,
    });
  };
  /** Time passes until this card is due. */
  const passes = async (cardId: string) =>
    void (await admin`
      update decision_cards set assume_at = now() - interval '1 second' where id = ${cardId}`);
  const due = (sessionId: string, cardId: string, revision = 1): DueDecisionCard => ({
    ...scope,
    sessionId,
    cardId,
    revision,
  });
  const read = async (cardId: string, subjectId = ada) =>
    (await getDecisionCard(client.db, { workspaceId: scope.workspaceId, cardId, subjectId }))!;
  const updates = async (sessionId: string) => [
    ...(await admin<
      { kind: string; state: string; summary: string; payload: any; lineage: any }[]
    >`select kind, state, summary, payload, lineage from session_system_updates
      where session_id = ${sessionId} order by created_at`),
  ];
  const openFor = async (subjectId = ada) =>
    (await listDecisionCardPlaces(client.db, { accountId: scope.accountId, subjectId }))
      .filter((place) => place.open)
      .map((place) => place.cardId);
  const asAda = <T>(run: Parameters<typeof withWorkspaceSubjectRls<T>>[3]) =>
    withWorkspaceSubjectRls(client.db, scope.workspaceId, ada, run);
  return { ...cards, ask, passes, due, read, updates, openFor, asAda };
}

describe("the list of due cards", () => {
  test("waits for the grant a later release brings", async () => {
    const { chat, ask, passes } = await setup();
    const session = await chat();
    const { cardId } = await ask(session.id, "Which box?", minutes(5));
    await passes(cardId);
    const { admin } = shared!;
    expect(await decisionCardAssumptionsAvailable(client.db)).toBe(false);
    expect(await listDueDecisionCards(client.db, 10).catch(() => "refused")).toBe("refused");
    await admin.unsafe(`grant execute on function ${LIST} to opengeni_app`);
    expect(await decisionCardAssumptionsAvailable(client.db)).toBe(true);
    expect((await listDueDecisionCards(client.db, 100)).map((each) => each.cardId)).toContain(
      cardId,
    );
  });

  test("holds only cards that wait, in chats that are open, once their time has come", async () => {
    const { chat, ask, passes, scope, ada, asAda, due, settle } = await setup();
    await shared!.admin.unsafe(`grant execute on function ${LIST} to opengeni_app`);
    const [open, secret, archived] = [
      await chat(),
      await chat("user_private"),
      await chat("workspace_shared"),
    ];
    const first = await ask(open.id, "First", minutes(5));
    const privately = await ask(secret.id, "Privately", minutes(5));
    const later = await ask(open.id, "Later", minutes(5));
    const whenever = await ask(open.id, "Whenever", null);
    const answered = await ask(open.id, "Answered", minutes(5));
    const withdrawn = await ask(open.id, "Withdrawn", minutes(5));
    const stored = await ask(archived.id, "Stored", minutes(5));
    for (const each of [first, privately, answered, withdrawn, stored]) await passes(each.cardId);
    await settle(answered.cardId);
    await asAda((tx) =>
      withdrawDecisionCardInTransaction(tx, { ...scope, cardId: withdrawn.cardId }),
    );
    await requestSessionArchive(client.db, {
      ...scope,
      sessionId: archived.id,
      subjectId: ada,
    });
    const listed = async () => {
      const mine = new Set([
        ...[first, privately, later, whenever, answered, withdrawn, stored].map((c) => c.cardId),
      ]);
      return (await listDueDecisionCards(client.db, 100)).filter((c) => mine.has(c.cardId));
    };
    expect((await listed()).sort((a, b) => a.cardId.localeCompare(b.cardId))).toEqual(
      [due(open.id, first.cardId), due(secret.id, privately.cardId)].sort((a, b) =>
        a.cardId.localeCompare(b.cardId),
      ),
    );
    expect(await listDueDecisionCards(client.db, 1)).toHaveLength(1);
    // Nor does a list read before the archive close it behind the person's back.
    expect(await settleDueDecisionCard(client.db, due(archived.id, stored.cardId))).toBeNull();
    await unarchiveSession(client.db, { ...scope, sessionId: archived.id });
    expect((await listed()).map((c) => c.cardId)).toContain(stored.cardId);
    expect(await settleDueDecisionCard(client.db, due(archived.id, stored.cardId))).not.toBeNull();
  });
});

describe("a card whose time comes", () => {
  test("closes with what it said, everywhere, and tells its agent once", async () => {
    const { chat, ask, passes, due, read, updates, openFor, ada, bea } = await setup();
    const session = await chat();
    const turnId = crypto.randomUUID();
    const { cardId } = await ask(session.id, "Which box?", minutes(5), {
      deciders: [ada, bea],
      turnId,
      priority: 4,
      change: {
        choices: [
          { id: "s", label: "Small" },
          { id: "l", label: "Large" },
        ],
        assume: { pick: "The small box", choiceId: "s", at: minutes(5).toISOString() },
      },
    });
    expect(await settleDueDecisionCard(client.db, due(session.id, cardId))).toBeNull();
    expect((await read(cardId)).state).toBe("waiting");
    await passes(cardId);
    const events = await settleDueDecisionCard(client.db, due(session.id, cardId));
    expect(events!.map((event) => event.type)).toContain("system.update.pending");
    for (const person of [ada, bea]) {
      const now = await read(cardId, person);
      expect(now.state).toBe("assumed");
      expect(now.assumed).toEqual({
        pick: "The small box",
        choiceId: "s",
        at: expect.any(String),
        early: false,
      });
      expect(await openFor(person)).toEqual([]);
    }
    expect(await settleDueDecisionCard(client.db, due(session.id, cardId))).toBeNull();
    const told = await updates(session.id);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      kind: "session_wait_timeout",
      state: "pending",
      payload: {
        waitTurnId: turnId,
        reason: "Which box?",
        decisionCard: {
          cardId,
          key: "Which box?",
          revision: 1,
          pick: "The small box",
          choiceId: "s",
        },
      },
    });
    expect(told[0]!.summary).toMatch(
      /^Nobody answered your decision card "Which box\?" \(key "Which box\?"\) by \d{4}-\d\d-\d\d \d\d:\d\d UTC, so it closed with what you said you would go on with: The small box\. /,
    );
  });

  test("closes also when the person had put it away", async () => {
    const { chat, ask, passes, due, read, alerts, scope, ada } = await setup();
    const session = await chat();
    const { cardId } = await ask(session.id, "Which box?", minutes(5));
    await updateDecisionCardPlace(client.db, {
      ...scope,
      cardId,
      subjectId: ada,
      awayUntil: minutes(60),
    });
    expect(await alerts(cardId)).toHaveLength(1);
    await passes(cardId);
    await settleDueDecisionCard(client.db, due(session.id, cardId));
    expect(await read(cardId)).toMatchObject({ state: "assumed", awayUntil: null });
    expect(await alerts(cardId)).toEqual([]);
  });

  test("comes back when it is posted again, and closes again at its new time", async () => {
    const { chat, ask, passes, due, read, updates, openFor } = await setup();
    const session = await chat();
    const { cardId } = await ask(session.id, "Which box?", minutes(5));
    await passes(cardId);
    await settleDueDecisionCard(client.db, due(session.id, cardId));
    await ask(session.id, "Which box?", minutes(5), {
      cardId,
      replaces: 1,
      replacesState: "assumed",
    });
    expect(await read(cardId)).toMatchObject({ state: "waiting", assumed: null, revision: 2 });
    expect(await openFor()).toEqual([cardId]);
    await passes(cardId);
    // The list was read before the agent changed it.
    expect(await settleDueDecisionCard(client.db, due(session.id, cardId, 1))).toBeNull();
    expect(await settleDueDecisionCard(client.db, due(session.id, cardId, 2))).not.toBeNull();
    expect(await updates(session.id)).toHaveLength(2);
  });

  test("posted again without a time, it has none", async () => {
    const { chat, ask, due } = await setup();
    const session = await chat();
    const { cardId } = await ask(session.id, "Which box?", minutes(5));
    await ask(session.id, "Which box?", null, { cardId, replaces: 1 });
    const [card] = await shared!.admin`select assume_at from decision_cards where id = ${cardId}`;
    expect(card).toEqual({ assume_at: null });
    expect(await settleDueDecisionCard(client.db, due(session.id, cardId, 2))).toBeNull();
  });

  test("a paused chat's card closes and its agent hears of it later; a cancelled one's just closes", async () => {
    const { chat, ask, passes, due, read, updates, scope, ada } = await setup();
    const [paused, cancelled] = [await chat(), await chat()];
    const held = await ask(paused.id, "Held?", minutes(5));
    const over = await ask(cancelled.id, "Over?", minutes(5));
    await withWorkspaceSessionActivityRls(client.db, scope.workspaceId, (tx) =>
      mutateSessionControlInTransaction(tx, {
        ...scope,
        sessionId: paused.id,
        actor: { type: "human", subjectId: ada },
        operationKey: crypto.randomUUID(),
        action: "pause",
      }),
    );
    await shared!.admin`update sessions set status = 'cancelled' where id = ${cancelled.id}`;
    for (const each of [held, over]) await passes(each.cardId);
    expect(await settleDueDecisionCard(client.db, due(paused.id, held.cardId))).not.toBeNull();
    expect(await settleDueDecisionCard(client.db, due(cancelled.id, over.cardId))).toEqual([]);
    expect((await read(held.cardId)).state).toBe("assumed");
    expect((await read(over.cardId)).state).toBe("assumed");
    expect((await updates(paused.id)).map((each) => each.state)).toEqual(["pending"]);
    expect(await updates(cancelled.id)).toEqual([]);
  });
});

describe("in a workspace that turned cards off", () => {
  const because = "Decision cards were turned off before this was answered.";

  async function turnedOff() {
    const rig = await setup();
    await shared!.admin.unsafe(`grant execute on function ${LIST} to opengeni_app`);
    const turn = async (settings: Record<string, boolean>) =>
      void (await shared!.admin`
        update workspaces set settings = ${shared!.admin.json(settings)}
        where id = ${rig.scope.workspaceId}`);
    const listed = async () =>
      (await listDueDecisionCards(client.db, 100)).filter(
        (card) => card.workspaceId === rig.scope.workspaceId,
      );
    return { ...rig, turn, listed };
  }

  test("every waiting decision is taken back, with a time or without, and each chat hears it once", async () => {
    const { chat, ask, passes, post, read, updates, openFor, turn, listed } = await turnedOff();
    const [several, one] = [await chat(), await chat("user_private")];
    const due = await ask(several.id, "Due", minutes(5));
    const later = await ask(several.id, "Later", minutes(60));
    const must = await ask(several.id, "Must wait", null);
    const news = await post(several.id, "News", {
      draft: draft("News", { kind: "fyi", ifYouWait: null, suggestion: null }),
    });
    const alone = await ask(one.id, "Alone", null);
    await passes(due.cardId);
    expect((await listed()).map((card) => card.cardId)).toEqual([due.cardId]);

    await turn({});
    const found = await listed();
    expect(found.map((card) => card.cardId).sort()).toEqual(
      [due, later, must, alone].map((card) => card.cardId).sort(),
    );
    // Two workers that listed the same cards.
    await Promise.all([...found, ...found].map((card) => settleDueDecisionCard(client.db, card)));
    for (const { cardId } of [due, later, must, alone])
      expect(await read(cardId)).toMatchObject({
        state: "withdrawn",
        assumed: null,
        withdrawnBecause: because,
      });
    expect((await read(news.cardId)).state).toBe("waiting");
    expect(await listed()).toEqual([]);

    const told = await updates(several.id);
    expect(told).toHaveLength(1);
    for (const title of ["Due", "Later", "Must wait"])
      expect(told[0]!.summary).toContain(`"${title}" (key `);
    expect(told[0]!.summary).toContain(" are closed. ");
    expect(told[0]!.payload.decisionCard).toBeUndefined();
    const { key } = await read(alone.cardId);
    expect((await updates(one.id)).map((each) => each.summary)).toEqual([
      `Decision cards were turned off in this workspace, so your card "Alone" (key ${JSON.stringify(key)}) is closed. The person may not have been able to answer, and nothing was decided. Don't go on with anything you said you would do without an answer: ask them in your reply first.`,
    ]);

    // They don't come back.
    await turn({ decisionCardsEnabled: true });
    expect(await openFor()).toEqual([news.cardId]);
  });

  test("turned on again before the worker gets there, they wait as before", async () => {
    const { chat, ask, passes, read, updates, turn, listed } = await turnedOff();
    const session = await chat();
    const timed = await ask(session.id, "Timed", minutes(60));
    const must = await ask(session.id, "Must wait", null);
    await turn({ decisionCardsEnabled: false });
    const found = await listed();
    expect(found).toHaveLength(2);
    await turn({ decisionCardsEnabled: true });
    for (const card of found) expect(await settleDueDecisionCard(client.db, card)).toBeNull();
    for (const { cardId } of [timed, must]) expect((await read(cardId)).state).toBe("waiting");
    expect(await updates(session.id)).toEqual([]);
    expect(await listed()).toEqual([]);
    await passes(timed.cardId);
    expect((await listed()).map((card) => card.cardId)).toEqual([timed.cardId]);
    await settleDueDecisionCard(client.db, (await listed())[0]!);
    expect((await read(timed.cardId)).state).toBe("assumed");
  });

  test("a card asked anew meanwhile holds the whole chat's until the next look", async () => {
    const { chat, ask, read, updates, turn, listed } = await turnedOff();
    const session = await chat();
    const { cardId } = await ask(session.id, "Which box?", null, { key: "box" });
    await turn({});
    const [stale] = await listed();
    await ask(session.id, "Which box now?", null, { key: "box", cardId, replaces: 1 });
    expect(await settleDueDecisionCard(client.db, stale!)).toBeNull();
    expect((await read(cardId)).state).toBe("waiting");
    expect(await updates(session.id)).toEqual([]);
    await settleDueDecisionCard(client.db, (await listed())[0]!);
    expect((await read(cardId)).state).toBe("withdrawn");
    expect(await updates(session.id)).toHaveLength(1);
  });

  test("a cancelled chat's close without waking it, an archived chat's wait for it to come back", async () => {
    const { chat, ask, due, read, updates, turn, listed, scope, ada } = await turnedOff();
    const [cancelled, archived] = [await chat(), await chat()];
    const over = await ask(cancelled.id, "Over?", null);
    const stored = await ask(archived.id, "Stored?", null);
    await shared!.admin`update sessions set status = 'cancelled' where id = ${cancelled.id}`;
    await requestSessionArchive(client.db, { ...scope, sessionId: archived.id, subjectId: ada });
    await turn({});
    expect((await listed()).map((card) => card.cardId)).toEqual([over.cardId]);
    expect(await settleDueDecisionCard(client.db, due(cancelled.id, over.cardId))).toEqual([]);
    expect(await read(over.cardId)).toMatchObject({
      state: "withdrawn",
      withdrawnBecause: because,
    });
    expect(await updates(cancelled.id)).toEqual([]);
    expect(await settleDueDecisionCard(client.db, due(archived.id, stored.cardId))).toBeNull();
    await unarchiveSession(client.db, { ...scope, sessionId: archived.id });
    expect((await listed()).map((card) => card.cardId)).toEqual([stored.cardId]);
  });
});

describe("an answer", () => {
  test("in the same second counts, whichever lands first", async () => {
    const { chat, ask, passes, due, read, updates, settle } = await setup();
    const session = await chat();
    for (let round = 0; round < 12; round += 1) {
      const title = `Round ${round}`;
      const before = (await updates(session.id)).length;
      const { cardId } = await ask(session.id, title, minutes(5));
      await passes(cardId);
      const [closed] = await Promise.all([
        settleDueDecisionCard(client.db, due(session.id, cardId)),
        settle(cardId),
      ]);
      const now = await read(cardId);
      expect(now.state).toBe("done");
      expect(now.answers).toHaveLength(1);
      // The agent hears of an assumption exactly when the card kept one.
      expect(now.assumed === null).toBe(closed === null);
      expect(await updates(session.id)).toHaveLength(before + (closed === null ? 0 : 1));
    }
  });

  test("afterwards corrects it, and taking that back leaves what the agent went with", async () => {
    const { chat, ask, passes, due, read, settle, asAda, scope, openFor } = await setup();
    const session = await chat();
    const { cardId } = await ask(session.id, "Which box?", minutes(5));
    await passes(cardId);
    await settleDueDecisionCard(client.db, due(session.id, cardId));
    const { assumed } = await read(cardId);
    const turnId = crypto.randomUUID();
    await settle(cardId, { answer: "words", said: "The large one", turnId });
    expect(await read(cardId)).toMatchObject({ state: "done", assumed });
    await expect(settle(cardId, { answerId: crypto.randomUUID() })).rejects.toThrow(
      "already answered",
    );
    await asAda((tx) => reopenDecisionCardForRemovedTurn(tx, { ...scope, turnId }));
    expect(await read(cardId)).toMatchObject({ state: "assumed", assumed, answers: [] });
    expect(await openFor()).toEqual([]);
    await settle(cardId, { answer: "words", said: "The large one after all" });
    expect((await read(cardId)).answers).toHaveLength(1);
  });

  test("taken back after the card's time lets the agent go on after all", async () => {
    const { chat, ask, passes, due, read, settle, asAda, scope } = await setup();
    const session = await chat();
    const { cardId } = await ask(session.id, "Which box?", minutes(5));
    const turnId = crypto.randomUUID();
    await settle(cardId, { turnId });
    await passes(cardId);
    expect(await settleDueDecisionCard(client.db, due(session.id, cardId))).toBeNull();
    await asAda((tx) => reopenDecisionCardForRemovedTurn(tx, { ...scope, turnId }));
    expect((await read(cardId)).state).toBe("waiting");
    expect(await settleDueDecisionCard(client.db, due(session.id, cardId))).not.toBeNull();
    expect((await read(cardId)).state).toBe("assumed");
  });
});

describe("taking back what an agent answered for someone", () => {
  /** An answer to the card, by an agent for Ada unless `change` says otherwise. */
  async function answered(at: Date | null, change: Record<string, unknown> = {}) {
    const cards = await setup();
    const session = await cards.chat();
    const { cardId } = await cards.ask(session.id, "Which box?", at);
    const answerId = crypto.randomUUID();
    const settle = async (over: Record<string, unknown> = {}) =>
      void (await cards.settle(cardId, {
        answerId,
        agentSessionId: session.id,
        ...change,
        ...over,
      }));
    const takeBack = async (over: Record<string, unknown> = {}) =>
      await cards.asAda((tx) =>
        takeBackDecisionCardAnswerInTransaction(tx, {
          ...cards.scope,
          cardId,
          answerId,
          subjectId: cards.ada,
          ...over,
        }),
      );
    return { ...cards, session, cardId, answerId, settle, takeBack };
  }

  test("the card waits again, and the answer stays on it, marked", async () => {
    const { cardId, answerId, settle, takeBack, read, openFor, alerts } = await answered(null);
    await settle();
    expect(await openFor()).toEqual([]);
    expect(await takeBack()).not.toBeNull();
    const card = await read(cardId);
    expect(card).toMatchObject({ state: "waiting", revision: 1 });
    expect(card.answers).toEqual([
      expect.objectContaining({ id: answerId, takenBackAt: expect.any(String) }),
    ]);
    expect(await openFor()).toEqual([cardId]);
    expect(await alerts(cardId)).toEqual([]);
    // Again changes nothing, and the person can answer it themselves.
    expect(await takeBack()).toBeNull();
    await settle({ answerId: crypto.randomUUID(), agentSessionId: null, answer: "no" });
    expect((await read(cardId)).answers.map((each) => each.takenBackAt === null)).toEqual([
      false,
      true,
    ]);
    // What they answered since stands, however late the first one is taken back.
    expect(await takeBack()).toBeNull();
    expect(await openFor()).toEqual([]);
  });

  test("only their own, only an agent's, and only while it is the card's answer", async () => {
    const theirs = await answered(null);
    await theirs.settle();
    await expect(theirs.takeBack({ subjectId: theirs.bea })).rejects.toThrow("not found");
    await expect(theirs.takeBack({ answerId: crypto.randomUUID() })).rejects.toThrow("not found");
    await theirs.post(theirs.session.id, "Which box?", {
      cardId: theirs.cardId,
      replaces: 1,
      draft: draft("Which box?", { changed: "The large one is sold out" }),
    });
    await expect(theirs.takeBack()).rejects.toThrow("changed this card");
    const own = await answered(null, { agentSessionId: null });
    await own.settle();
    await expect(own.takeBack()).rejects.toThrow("not found");
    expect(await own.openFor()).toEqual([]);
  });

  test("after the card's time it waits without one; before, it keeps it", async () => {
    const late = await answered(minutes(5));
    await late.settle();
    await late.passes(late.cardId);
    await late.takeBack();
    const card = await late.read(late.cardId);
    expect(card.state).toBe("waiting");
    expect(card.content.assume).toEqual({ pick: "The small box" });
    const due = late.due(late.session.id, late.cardId);
    expect(await settleDueDecisionCard(client.db, due)).toBeNull();
    const early = await answered(minutes(5));
    await early.settle();
    await early.takeBack();
    expect((await early.read(early.cardId)).content.assume).toMatchObject({
      at: expect.any(String),
    });
    await early.passes(early.cardId);
    const now = early.due(early.session.id, early.cardId);
    expect(await settleDueDecisionCard(client.db, now)).not.toBeNull();
  });

  test("after the agent had gone on, the card is back at what it chose", async () => {
    const { session, cardId, settle, takeBack, passes, due, read, openFor } = await answered(
      minutes(5),
    );
    await passes(cardId);
    await settleDueDecisionCard(client.db, due(session.id, cardId));
    const { assumed } = await read(cardId);
    await settle({ answer: "words", said: "The large one" });
    await takeBack();
    expect(await read(cardId)).toMatchObject({ state: "assumed", assumed });
    expect(await openFor()).toEqual([]);
  });

  test("undone before its chat read of it, the answer counts again as it did", async () => {
    const turnId = crypto.randomUUID();
    const undo = async ({ asAda, scope }: Awaited<ReturnType<typeof answered>>) =>
      await asAda((tx) => reopenDecisionCardForRemovedTurn(tx, { ...scope, turnId }));
    const waits = await answered(null);
    await waits.settle();
    const before = await waits.read(waits.cardId);
    await waits.takeBack({ turnId });
    await undo(waits);
    const after = await waits.read(waits.cardId);
    expect(after).toMatchObject({ state: before.state, answers: [{ takenBackAt: null }] });
    expect(await waits.openFor()).toEqual([]);

    // Where the agent had gone on first, too.
    const gone = await answered(minutes(5));
    await gone.passes(gone.cardId);
    await settleDueDecisionCard(client.db, gone.due(gone.session.id, gone.cardId));
    await gone.settle({ answer: "words", said: "The large one" });
    await gone.takeBack({ turnId });
    await undo(gone);
    expect(await gone.read(gone.cardId)).toMatchObject({
      state: "done",
      assumed: { pick: "The small box" },
      answers: [{ said: "The large one", takenBackAt: null }],
    });
  });

  test("undone after the card moved on, it changes nothing", async () => {
    const takenBack = async (at: Date | null = null) => {
      const turnId = crypto.randomUUID();
      const card = await answered(at);
      await card.settle();
      await card.takeBack({ turnId });
      const undo = async () => {
        const before = await card.read(card.cardId);
        await card.asAda((tx) => reopenDecisionCardForRemovedTurn(tx, { ...card.scope, turnId }));
        expect(await card.read(card.cardId)).toEqual(before);
        return before.state;
      };
      return { ...card, undo };
    };
    const own = await takenBack();
    await own.settle({ answerId: crypto.randomUUID(), agentSessionId: null, answer: "no" });
    expect(await own.undo()).toBe("done");

    const asked = await takenBack();
    await asked.post(asked.session.id, "Which box?", {
      cardId: asked.cardId,
      replaces: 1,
      draft: draft("Which box?", { changed: "The large one is sold out" }),
    });
    expect(await asked.undo()).toBe("waiting");
    expect(await asked.openFor()).toEqual([asked.cardId]);

    const gone = await takenBack(minutes(5));
    await gone.passes(gone.cardId);
    await settleDueDecisionCard(client.db, gone.due(gone.session.id, gone.cardId));
    expect(await gone.undo()).toBe("assumed");
  });
});

test("an agent that goes on early says with what, and the card says it was early", async () => {
  const { chat, ask, read, asAda, scope, openFor } = await setup();
  const session = await chat();
  const { cardId } = await ask(session.id, "Which box?", null);
  const assume = (input: { revision: number; pick?: { pick: string } }) =>
    asAda((tx) => assumeDecisionCardInTransaction(tx, { ...scope, cardId, ...input }));
  // The card names no time, so it can't close by itself.
  expect(await assume({ revision: 1 })).toBeNull();
  expect(await assume({ revision: 2, pick: { pick: "The large box" } })).toBeNull();
  expect(await assume({ revision: 1, pick: { pick: "The large box" } })).not.toBeNull();
  expect(await read(cardId)).toMatchObject({
    state: "assumed",
    assumed: { pick: "The large box", choiceId: null, early: true },
  });
  expect(await openFor()).toEqual([]);
  // Its priority no longer means anything.
  await expect(
    asAda((tx) => setDecisionCardPriorityInTransaction(tx, { ...scope, cardId, priority: 5 })),
  ).rejects.toThrow("changed this card");
});

test("the stack goes by whichever comes first, the deadline or the assumption", async () => {
  const { chat, ask, titles } = await setup();
  const session = await chat();
  const by = (count: number) => ({ change: { decideBy: minutes(count).toISOString() } });
  await ask(session.id, "Third", minutes(90), by(30));
  await ask(session.id, "First", minutes(10), by(60));
  await ask(session.id, "Second", minutes(20));
  await ask(session.id, "Last", null);
  expect(await titles()).toEqual(["First", "Second", "Third", "Last"]);
});

test("a phone alert says what happens otherwise", async () => {
  const { chat, ask } = await setup();
  const session = await chat();
  const { cardId } = await ask(session.id, "Which box?", minutes(5), { priority: 4 });
  const [alert] = await shared!.admin<{ body: string }[]>`
    select body from decision_card_alerts where card_id = ${cardId}`;
  expect(alert!.body).toBe("Otherwise: The small box");
});

test("the reason for taking a card back is kept until it is asked again", async () => {
  const { chat, ask, read, asAda, scope } = await setup();
  const session = await chat();
  const { cardId } = await ask(session.id, "Which box?", minutes(5));
  await asAda((tx) =>
    withdrawDecisionCardInTransaction(tx, { ...scope, cardId, because: "The box is gone" }),
  );
  expect(await read(cardId)).toMatchObject({
    state: "withdrawn",
    withdrawnBecause: "The box is gone",
  });
  await ask(session.id, "Which box?", minutes(5), { cardId, replaces: 1 });
  expect(await read(cardId)).toMatchObject({ state: "waiting", withdrawnBecause: null });
});
