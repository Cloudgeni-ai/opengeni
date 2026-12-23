import type { DecisionCardAnswerKind, DecisionCardDraft } from "@opengeni/contracts";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceSubjectRls } from "../database";
import {
  decisionCardAlerts,
  decisionCardAnswers,
  decisionCardPlaces,
  decisionCards,
} from "../schema";
import { DecisionCardConflictError, DecisionCardNotFoundError } from "./errors";
import { choosePlace, type DecisionCardPlacement, lockDecisionStack } from "./order";

// Every write of a decision card, on the caller's transaction: posting shares
// it with the chat event, answering with the message that carries the answer.
// Lock order: session rows (the caller's), the card, then stacks by subject.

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

const SYNC_PUSHES_ROUTINE = "opengeni_private.sync_decision_card_pushes_v1(uuid)";

/**
 * Make the phones' queue match these cards' alerts, after changing them. Does
 * nothing while the database still withholds the routine from the runtime
 * (2143); cards then alert no phone.
 */
async function syncPushes(tx: Database, cardIds: readonly string[]): Promise<void> {
  // A separate statement: EXECUTE is checked when a statement starts, so a
  // guard inside the calling statement would not avoid the permission error.
  const [routine] = await rawRows<{ granted: boolean | null }>(
    tx,
    sql`select has_function_privilege(to_regprocedure(${SYNC_PUSHES_ROUTINE})::oid, 'EXECUTE')
      as granted`,
  );
  if (routine?.granted !== true) return;
  for (const cardId of cardIds) {
    await rawRows(tx, sql`select opengeni_private.sync_decision_card_pushes_v1(${cardId}::uuid)`);
  }
}

/** Forget the card's alerts. */
async function dropAlerts(
  tx: Database,
  scope: DecisionCardScope,
  cardId: string,
  subjectId?: string,
): Promise<void> {
  await tx
    .delete(decisionCardAlerts)
    .where(
      and(
        eq(decisionCardAlerts.workspaceId, scope.workspaceId),
        eq(decisionCardAlerts.cardId, cardId),
        ...(subjectId ? [eq(decisionCardAlerts.subjectId, subjectId)] : []),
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
  eventSequence: number;
  now?: Date;
};

/**
 * Post a card, or update the one with the same key. An updated card waits for
 * the person again, with its earlier answers kept. A decision that lands
 * first in a decider's stack alerts their phones, once per revision.
 */
export async function postDecisionCardInTransaction(
  tx: Database,
  input: PostDecisionCardInput,
): Promise<{ revision: number; first: string[] }> {
  const now = input.now ?? new Date();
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
  const revision = (previous?.revision ?? 0) + 1;
  if (previous) {
    await tx
      .update(decisionCards)
      .set({ ...values, revision, state: "waiting", answerId: null, settledAt: null })
      .where(cardIs(input, input.cardId));
    // Before the places go: they lead to the phones of someone no longer asked.
    await dropAlerts(tx, input, input.cardId);
    await syncPushes(tx, [input.cardId]);
    await tx
      .delete(decisionCardPlaces)
      .where(
        and(
          placesOf(input, input.cardId),
          notInArray(decisionCardPlaces.subjectId, [...input.deciders]),
        ),
      );
  } else {
    await tx.insert(decisionCards).values({
      ...values,
      id: input.cardId,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      cardKey: input.key,
      createdAt: now,
    });
  }
  const first: string[] = [];
  for (const subjectId of [...new Set(input.deciders)].sort()) {
    const stack = { accountId: input.accountId, subjectId };
    await lockDecisionStack(tx, stack);
    const [standing] = await tx
      .select()
      .from(decisionCardPlaces)
      .where(and(placesOf(input, input.cardId), eq(decisionCardPlaces.subjectId, subjectId)));
    const asked = input.placement?.subjectId === subjectId ? input.placement.place : undefined;
    const stays = standing?.open === true && standing.kind === kind && asked === undefined;
    const away = standing?.awayUntil && standing.awayUntil > now ? standing.awayUntil : null;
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
  await syncPushes(tx, [input.cardId]);
  return { revision, first };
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
  await tx
    .update(decisionCardPlaces)
    .set({ open: false, awayUntil: null, updatedAt: now })
    .where(placesOf(scope, cardId));
  await dropAlerts(tx, scope, cardId);
  await syncPushes(tx, [cardId]);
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
 * {@link DecisionCardConflictError}, which rolls the caller's message back.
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
  await tx.insert(decisionCardAnswers).values({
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
  });
  await tx
    .update(decisionCards)
    .set({ state: "answered", answerId: input.answerId, settledAt: now, updatedAt: now })
    .where(cardIs(input, input.cardId));
  await closePlaces(tx, input, input.cardId, now);
}

/**
 * The person took back a queued message before the agent read it. When it
 * carried an answer, its card waits for them again, where it stood.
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
  if (card?.answerId !== answer.id) return;
  await tx
    .update(decisionCards)
    .set({ state: "waiting", answerId: null, settledAt: null, updatedAt: now })
    .where(cardIs(input, answer.cardId));
  await tx.delete(decisionCardAnswers).where(eq(decisionCardAnswers.id, answer.id));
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
  await lockDecisionStack(tx, stack);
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
  await dropAlerts(tx, input, input.cardId, input.subjectId);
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
