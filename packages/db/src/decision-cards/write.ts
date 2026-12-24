import type { DecisionCardAnswerKind, DecisionCardDraft } from "@opengeni/contracts";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceSubjectRls } from "../database";
import { lockTurnAttemptAdmissionFenceTx } from "../session-attempt-fence";
import {
  decisionCardAlerts,
  decisionCardAnswers,
  decisionCardPlaces,
  decisionCards,
} from "../schema";
import {
  DecisionCardAnswerIdError,
  DecisionCardConflictError,
  DecisionCardNotFoundError,
} from "./errors";
import { choosePlace, type DecisionCardPlacement, lockDecisionStacks } from "./order";
import type { DecisionCardRow } from "./read";

// Every write of a decision card, on the caller's transaction: posting shares
// it with the chat event, answering with the message that carries the answer.
// Lock order: session rows (the caller's), cards by id, then every stack the
// write touches (`lockDecisionStacks`), then places.

export type DecisionCardScope = { accountId: string; workspaceId: string };

/** Lock one card; null when it does not exist or its chat is not visible here. */
async function lockCard(tx: Database, scope: DecisionCardScope, cardId: string) {
  const [card] = await tx
    .select()
    .from(decisionCards)
    .where(
      and(
        eq(decisionCards.accountId, scope.accountId),
        eq(decisionCards.workspaceId, scope.workspaceId),
        eq(decisionCards.id, cardId),
      ),
    )
    .for("update")
    .limit(1);
  return card ?? null;
}

const cardIs = (scope: DecisionCardScope, cardId: string) =>
  and(eq(decisionCards.workspaceId, scope.workspaceId), eq(decisionCards.id, cardId));
const placesOf = (scope: DecisionCardScope, cardId: string) =>
  and(eq(decisionCardPlaces.workspaceId, scope.workspaceId), eq(decisionCardPlaces.cardId, cardId));

/** Hold the stack of everyone a locked card asks. Returns who they are. */
async function lockStacksOf(
  tx: Database,
  scope: DecisionCardScope,
  cardIds: readonly string[],
  others: readonly string[] = [],
): Promise<string[]> {
  const places = await tx
    .selectDistinct({ subjectId: decisionCardPlaces.subjectId })
    .from(decisionCardPlaces)
    .where(
      and(
        eq(decisionCardPlaces.workspaceId, scope.workspaceId),
        inArray(decisionCardPlaces.cardId, [...cardIds]),
      ),
    );
  const asked = places.map((place) => place.subjectId);
  await lockDecisionStacks(tx, scope.accountId, [...asked, ...others]);
  return asked;
}

const SYNC_PUSHES_ROUTINE = "opengeni_private.sync_decision_card_pushes_v1(uuid)";

/**
 * Make the phones' queue match these cards' alerts, after changing them.
 * Returns whose phones have an alert on its way now. Does nothing while the
 * database still withholds the routine from the runtime (2143); cards then
 * alert no phone.
 */
async function syncPushes(tx: Database, cardIds: readonly string[]): Promise<string[]> {
  // A separate statement: EXECUTE is checked when a statement starts, so a
  // guard inside the calling statement would not avoid the permission error.
  const [routine] = await rawRows<{ granted: boolean | null }>(
    tx,
    sql`select has_function_privilege(to_regprocedure(${SYNC_PUSHES_ROUTINE})::oid, 'EXECUTE')
      as granted`,
  );
  if (routine?.granted !== true) return [];
  const alerted: string[] = [];
  for (const cardId of cardIds) {
    const rows = await rawRows<{ subject_id: string }>(
      tx,
      sql`select unnest(opengeni_private.sync_decision_card_pushes_v1(${cardId}::uuid))
        as subject_id`,
    );
    alerted.push(...rows.map((row) => row.subject_id));
  }
  return alerted;
}

/** Forget the card's alerts, everyone's or only these people's. */
async function dropAlerts(
  tx: Database,
  scope: DecisionCardScope,
  cardId: string,
  subjectIds?: readonly string[],
): Promise<void> {
  await tx
    .delete(decisionCardAlerts)
    .where(
      and(
        eq(decisionCardAlerts.workspaceId, scope.workspaceId),
        eq(decisionCardAlerts.cardId, cardId),
        ...(subjectIds ? [inArray(decisionCardAlerts.subjectId, [...subjectIds])] : []),
      ),
    );
}

export type PostDecisionCardInput = DecisionCardScope & {
  sessionId: string;
  cardId: string;
  key: string;
  draft: DecisionCardDraft;
  /** Who may answer. Each of them can see the chat (checked by the caller). */
  deciders: readonly string[];
  /**
   * Where it goes in one decider's stack. In the others, and when omitted, a
   * new card goes to the bottom, a card that returns to the top, any other stays.
   */
  placement?: { subjectId: string; place: DecisionCardPlacement } | undefined;
  /** The revision an update replaces; null posts a new card. */
  replaces: number | null;
  /** How the card stood when the update read it. One settled since is not replaced unseen. */
  replacesState?: DecisionCardRow["state"] | undefined;
  /** Per decider, the waiting cards in their stack they can't open: none of them is "first". */
  hidden?: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  eventSequence: number;
  now?: Date;
};

/** An answered card shows as with its agent until the turn that read the answer ends. */
const storedState = (state: DecisionCardRow["state"]) =>
  state === "with_agent" || state === "done" ? "answered" : state;

/**
 * Post a card, or update the one with the same key. An updated card waits for
 * the person again, with its earlier answers kept. A decision that lands
 * first in a decider's stack alerts their phones, once per revision; `alerted`
 * says whose phones have that alert on its way.
 */
export async function postDecisionCardInTransaction(
  tx: Database,
  input: PostDecisionCardInput,
): Promise<{ revision: number; first: string[]; alerted: string[] }> {
  const now = input.now ?? new Date();
  const deciders = [...new Set(input.deciders)].sort();
  const { kind, title, decideBy, ...content } = input.draft;
  const values = {
    kind,
    title,
    content,
    decideBy: decideBy === null ? null : new Date(decideBy),
    eventSequence: input.eventSequence,
    updatedAt: now,
  };
  const previous = input.replaces === null ? null : await lockCard(tx, input, input.cardId);
  if (input.replaces !== null && previous?.revision !== input.replaces) {
    throw new DecisionCardConflictError("changed", input.cardId);
  }
  // Settling a card keeps its revision.
  if (previous && input.replacesState && previous.state !== storedState(input.replacesState)) {
    throw new DecisionCardConflictError("changed", input.cardId);
  }
  const revision = (previous?.revision ?? 0) + 1;
  if (previous) {
    await tx
      .update(decisionCards)
      .set({ ...values, revision, state: "waiting", answerId: null, settledAt: null })
      .where(cardIs(input, input.cardId));
    const asked = await lockStacksOf(tx, input, [input.cardId], deciders);
    const gone = asked.filter((subjectId) => !deciders.includes(subjectId));
    if (gone.length > 0) {
      // Before the places go: they lead to the phones of someone no longer asked.
      await dropAlerts(tx, input, input.cardId, gone);
      await syncPushes(tx, [input.cardId]);
      await tx
        .delete(decisionCardPlaces)
        .where(
          and(placesOf(input, input.cardId), notInArray(decisionCardPlaces.subjectId, deciders)),
        );
    }
  } else {
    const inserted = await tx
      .insert(decisionCards)
      .values({
        ...values,
        id: input.cardId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        cardKey: input.key,
        createdAt: now,
      })
      .onConflictDoNothing({
        target: [decisionCards.workspaceId, decisionCards.sessionId, decisionCards.cardKey],
      })
      .returning({ id: decisionCards.id });
    // A call at the same moment posted this key first.
    if (inserted.length === 0) throw new DecisionCardConflictError("changed", input.cardId);
    await lockDecisionStacks(tx, input.accountId, deciders);
  }
  const first: string[] = [];
  for (const subjectId of deciders) {
    const stack = { accountId: input.accountId, subjectId };
    const [standing] = await tx
      .select()
      .from(decisionCardPlaces)
      .where(and(placesOf(input, input.cardId), eq(decisionCardPlaces.subjectId, subjectId)));
    const asked = input.placement?.subjectId === subjectId ? input.placement.place : undefined;
    const stays = standing?.open === true && standing.kind === kind && asked === undefined;
    const away = standing?.awayUntil && standing.awayUntil > now ? standing.awayUntil : null;
    if (stays) {
      // An alert that hasn't reached a phone yet says what the card says now.
      await tx
        .update(decisionCardAlerts)
        .set({ title, body: alertBody(content), eventSequence: input.eventSequence })
        .where(
          and(
            eq(decisionCardAlerts.workspaceId, input.workspaceId),
            eq(decisionCardAlerts.cardId, input.cardId),
            eq(decisionCardAlerts.subjectId, subjectId),
          ),
        );
    } else if (standing) {
      await dropAlerts(tx, input, input.cardId, [subjectId]);
    }
    // Only the person brings back what they put away; it alerts them then.
    if (away) await alertReturn(tx, input, { ...input, title, content }, subjectId, away);
    if (stays) {
      // Its text changed: the person's open apps read it again.
      await tx
        .update(decisionCardPlaces)
        .set({ updatedAt: now })
        .where(and(placesOf(input, input.cardId), eq(decisionCardPlaces.subjectId, subjectId)));
      continue;
    }
    const chosen = await choosePlace(tx, stack, {
      cardId: input.cardId,
      kind,
      placement: asked ?? (standing ? "top" : "bottom"),
      hidden: input.hidden?.get(subjectId),
      now,
    });
    const row = { kind, open: true, place: chosen.place, awayUntil: away, updatedAt: now };
    await tx
      .insert(decisionCardPlaces)
      .values({
        ...row,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        cardId: input.cardId,
        subjectId,
      })
      .onConflictDoUpdate({
        target: [
          decisionCardPlaces.workspaceId,
          decisionCardPlaces.cardId,
          decisionCardPlaces.subjectId,
        ],
        set: row,
      });
    if (!chosen.first || away) continue;
    first.push(subjectId);
    if (kind !== "decision") continue;
    await tx
      .insert(decisionCardAlerts)
      .values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        cardId: input.cardId,
        subjectId,
        alertKey: `r${revision}`,
        title,
        body: alertBody(content),
        eventSequence: input.eventSequence,
        dueAt: now,
      })
      .onConflictDoNothing();
  }
  return { revision, first, alerted: await syncPushes(tx, [input.cardId]) };
}

const alertBody = (content: { ifYouWait?: unknown }): string =>
  typeof content.ifYouWait === "string" ? `If you wait: ${content.ifYouWait}` : "";

/** The person chose when the card returns, so it alerts then wherever it stands. */
async function alertReturn(
  tx: Database,
  scope: DecisionCardScope,
  card: {
    sessionId: string;
    cardId: string;
    title: string;
    content: { ifYouWait?: unknown };
    eventSequence: number | null;
  },
  subjectId: string,
  at: Date,
): Promise<void> {
  await tx
    .insert(decisionCardAlerts)
    .values({
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      sessionId: card.sessionId,
      cardId: card.cardId,
      subjectId,
      alertKey: `back:${at.getTime()}`,
      title: card.title,
      body: alertBody(card.content),
      eventSequence: card.eventSequence,
      dueAt: at,
    })
    .onConflictDoNothing();
}

/** Take a waiting card back. False when it was answered or withdrawn already. */
export async function withdrawDecisionCardInTransaction(
  tx: Database,
  input: DecisionCardScope & { cardId: string; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const card = await lockCard(tx, input, input.cardId);
  if (card?.state !== "waiting") return false;
  await tx
    .update(decisionCards)
    .set({ state: "withdrawn", settledAt: now, updatedAt: now })
    .where(cardIs(input, input.cardId));
  await closePlaces(tx, input, input.cardId, now);
  return true;
}

async function closePlaces(
  tx: Database,
  scope: DecisionCardScope,
  cardId: string,
  now: Date,
): Promise<void> {
  await lockStacksOf(tx, scope, [cardId]);
  await tx
    .update(decisionCardPlaces)
    .set({ open: false, awayUntil: null, updatedAt: now })
    .where(placesOf(scope, cardId));
  await dropAlerts(tx, scope, cardId);
  await syncPushes(tx, [cardId]);
}

/**
 * Takes back the FYIs that earlier runs of this chat's schedule left unread
 * under the same key, so a daily note is one card and not a pile. Nothing for
 * a chat no schedule started. Decisions stay: each still needs its answer.
 */
export async function withdrawEarlierRunCards(
  db: Database,
  input: DecisionCardScope & { sessionId: string; subjectId: string; key: string },
): Promise<{ cardId: string; sessionId: string; title: string }[]> {
  const asPerson = <T>(run: (tx: Database) => Promise<T>) =>
    withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, run);
  const earlier = await asPerson((tx) =>
    rawRows<{ card_id: string; session_id: string; title: string }>(
      tx,
      // One row per schedule for this chat: it may have thousands of runs.
      sql`with mine as (
          select task_id, max(created_at) as last_at from scheduled_task_runs
          where workspace_id = ${input.workspaceId}::uuid and session_id = ${input.sessionId}::uuid
            and trigger_type in ('scheduled', 'manual', 'initial')
          group by task_id
        )
        select distinct card.id as card_id, card.session_id, card.title
        from mine
        join scheduled_task_runs before
          on before.workspace_id = ${input.workspaceId}::uuid and before.task_id = mine.task_id
            and before.created_at < mine.last_at and before.session_id <> ${input.sessionId}::uuid
            and before.trigger_type in ('scheduled', 'manual', 'initial')
        join decision_cards card
          on card.workspace_id = before.workspace_id and card.session_id = before.session_id
            and card.card_key = ${input.key} and card.kind = 'fyi' and card.state = 'waiting'
        where not exists (select 1 from decision_card_places place
          where place.workspace_id = card.workspace_id and place.card_id = card.id
            and place.subject_id <> ${input.subjectId})`,
    ),
  );
  const withdrawn: { cardId: string; sessionId: string; title: string }[] = [];
  // One transaction each: a stack is locked after its card, never before another.
  for (const { card_id: cardId, session_id: sessionId, title } of earlier) {
    if (await asPerson((tx) => withdrawDecisionCardInTransaction(tx, { ...input, cardId })))
      withdrawn.push({ cardId, sessionId, title });
  }
  return withdrawn;
}

export type SettleDecisionCardInput = DecisionCardScope & {
  cardId: string;
  /** The revision the person saw; a card that changed since is not answered. */
  revision: number;
  answerId: string;
  /** The decider whose answer it is. */
  subjectId: string;
  /** The chat whose agent answered for them. */
  agentSessionId?: string | null;
  answer: DecisionCardAnswerKind;
  choiceId?: string | null;
  said: string;
  turnId?: string | null;
  now?: Date;
};

/**
 * Record a decider's answer. The first one wins: anything else throws
 * {@link DecisionCardConflictError}, which rolls the caller's message back. So
 * does an answer id that is taken ({@link DecisionCardAnswerIdError}).
 */
export async function settleDecisionCardInTransaction(
  tx: Database,
  input: SettleDecisionCardInput,
): Promise<void> {
  const now = input.now ?? new Date();
  const card = await lockCard(tx, input, input.cardId);
  if (!card) throw new DecisionCardNotFoundError();
  const [decider] = await tx
    .select({ subjectId: decisionCardPlaces.subjectId })
    .from(decisionCardPlaces)
    .where(and(placesOf(input, input.cardId), eq(decisionCardPlaces.subjectId, input.subjectId)));
  if (!decider) throw new DecisionCardNotFoundError();
  if (card.state !== "waiting") throw new DecisionCardConflictError(card.state, input.cardId);
  if (card.revision !== input.revision) {
    throw new DecisionCardConflictError("changed", input.cardId);
  }
  const recorded = await tx
    .insert(decisionCardAnswers)
    .values({
      id: input.answerId,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: card.sessionId,
      cardId: input.cardId,
      cardRevision: input.revision,
      subjectId: input.subjectId,
      agentSessionId: input.agentSessionId ?? null,
      answer: input.answer,
      choiceId: input.choiceId ?? null,
      said: input.said,
      turnId: input.turnId ?? null,
      createdAt: now,
    })
    .onConflictDoNothing({ target: decisionCardAnswers.id })
    .returning({ id: decisionCardAnswers.id });
  if (recorded.length === 0) throw new DecisionCardAnswerIdError();
  await tx
    .update(decisionCards)
    .set({ state: "answered", answerId: input.answerId, settledAt: now, updatedAt: now })
    .where(cardIs(input, input.cardId));
  await closePlaces(tx, input, input.cardId, now);
}

/**
 * The person took back a queued message before the agent read it. When it
 * carried an answer, its card waits for them again, where it stood. A card
 * the agent changed meanwhile waits already; only the answer goes.
 */
export async function reopenDecisionCardForRemovedTurn(
  tx: Database,
  input: DecisionCardScope & { turnId: string; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();
  const [answer] = await tx
    .select({ id: decisionCardAnswers.id, cardId: decisionCardAnswers.cardId })
    .from(decisionCardAnswers)
    .where(
      and(
        eq(decisionCardAnswers.workspaceId, input.workspaceId),
        eq(decisionCardAnswers.turnId, input.turnId),
      ),
    )
    .limit(1);
  if (!answer) return;
  const card = await lockCard(tx, input, answer.cardId);
  if (!card) return;
  if (card.answerId !== answer.id) {
    await tx.delete(decisionCardAnswers).where(eq(decisionCardAnswers.id, answer.id));
    return;
  }
  await tx
    .update(decisionCards)
    .set({ state: "waiting", answerId: null, settledAt: null, updatedAt: now })
    .where(cardIs(input, answer.cardId));
  await tx.delete(decisionCardAnswers).where(eq(decisionCardAnswers.id, answer.id));
  await lockStacksOf(tx, input, [answer.cardId]);
  await tx
    .update(decisionCardPlaces)
    .set({ open: true, updatedAt: now })
    .where(placesOf(input, answer.cardId));
}

/** Put a waiting card away until a time, bring it back, or move it, in one decider's stack. */
export async function updateDecisionCardPlaceInTransaction(
  tx: Database,
  input: DecisionCardScope & {
    cardId: string;
    subjectId: string;
    awayUntil?: Date | null | undefined;
    placement?: DecisionCardPlacement | undefined;
    now?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  const card = await lockCard(tx, input, input.cardId);
  if (!card) throw new DecisionCardNotFoundError();
  if (card.state !== "waiting") throw new DecisionCardConflictError(card.state, input.cardId);
  const stack = { accountId: input.accountId, subjectId: input.subjectId };
  await lockDecisionStacks(tx, input.accountId, [input.subjectId]);
  const mine = and(
    placesOf(input, input.cardId),
    eq(decisionCardPlaces.subjectId, input.subjectId),
    eq(decisionCardPlaces.open, true),
  );
  const [standing] = await tx.select().from(decisionCardPlaces).where(mine);
  if (!standing) throw new DecisionCardNotFoundError();
  const place = input.placement
    ? (
        await choosePlace(tx, stack, {
          cardId: input.cardId,
          kind: standing.kind,
          placement: input.placement,
          now,
        })
      ).place
    : standing.place;
  const awayUntil = input.awayUntil === undefined ? standing.awayUntil : input.awayUntil;
  await tx.update(decisionCardPlaces).set({ place, awayUntil, updatedAt: now }).where(mine);
  if (input.awayUntil === undefined) return;
  await dropAlerts(tx, input, input.cardId, [input.subjectId]);
  if (awayUntil && awayUntil > now) {
    await alertReturn(tx, input, { ...card, cardId: card.id }, input.subjectId, awayUntil);
  }
  await syncPushes(tx, [input.cardId]);
}

/** {@link updateDecisionCardPlaceInTransaction} as the person whose stack it is. */
export async function updateDecisionCardPlace(
  db: Database,
  input: Parameters<typeof updateDecisionCardPlaceInTransaction>[1],
): Promise<void> {
  await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, (tx) =>
    updateDecisionCardPlaceInTransaction(tx, input),
  );
}

/**
 * One of an agent's writes that posts nothing in its chat, only while the
 * calling attempt still owns the turn. False when it no longer does; `write`
 * has then not run.
 */
export async function writeDecisionCardForAttempt(
  db: Database,
  attempt: {
    workspaceId: string;
    subjectId: string;
    callerSessionId: string;
    callerTurnId: string;
    callerExecutionGeneration: number;
    callerAttemptId: string;
  },
  write: (tx: Database) => Promise<void>,
): Promise<boolean> {
  return await withWorkspaceSubjectRls(db, attempt.workspaceId, attempt.subjectId, async (tx) => {
    const fence = await lockTurnAttemptAdmissionFenceTx(tx, {
      workspaceId: attempt.workspaceId,
      sessionId: attempt.callerSessionId,
      turnId: attempt.callerTurnId,
      executionGeneration: attempt.callerExecutionGeneration,
      attemptId: attempt.callerAttemptId,
    });
    if (!fence.allowed) return false;
    await write(tx);
    return true;
  });
}

/** Archiving a chat takes its cards out of every stack; restoring it brings the waiting ones back. */
export async function setDecisionCardsArchivedInTransaction(
  tx: Database,
  input: { workspaceId: string; sessionIds: readonly string[]; archived: boolean },
): Promise<void> {
  if (input.sessionIds.length === 0) return;
  const cards = await tx
    .select()
    .from(decisionCards)
    .where(
      and(
        eq(decisionCards.workspaceId, input.workspaceId),
        inArray(decisionCards.sessionId, [...input.sessionIds]),
        eq(decisionCards.state, "waiting"),
      ),
    )
    .orderBy(decisionCards.id)
    .for("update");
  if (cards.length === 0) return;
  const ids = cards.map((card) => card.id);
  await lockStacksOf(tx, cards[0]!, ids);
  const places = await tx
    .update(decisionCardPlaces)
    .set({ open: !input.archived, updatedAt: sql`now()` })
    .where(
      and(
        eq(decisionCardPlaces.workspaceId, input.workspaceId),
        inArray(decisionCardPlaces.cardId, ids),
      ),
    )
    .returning();
  if (!input.archived) {
    // What the person put away still tells them when it returns.
    for (const { cardId, subjectId, awayUntil } of places) {
      const card = cards.find((each) => each.id === cardId);
      if (!card || !awayUntil || awayUntil <= new Date()) continue;
      await alertReturn(tx, card, { ...card, cardId }, subjectId, awayUntil);
    }
    await syncPushes(tx, ids);
    return;
  }
  await tx
    .delete(decisionCardAlerts)
    .where(
      and(
        eq(decisionCardAlerts.workspaceId, input.workspaceId),
        inArray(decisionCardAlerts.cardId, ids),
      ),
    );
  await syncPushes(tx, ids);
}
