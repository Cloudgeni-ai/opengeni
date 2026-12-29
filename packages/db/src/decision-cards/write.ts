import {
  type DecisionCardAnswerKind,
  type DecisionCardAssumed,
  type DecisionCardDraft,
  type DecisionCardDraftVersion,
  type DecisionCardPriority,
  type DecisionCardPriorityReason,
  decisionCardContentOf,
} from "@opengeni/contracts";
import { and, desc, eq, inArray, isNotNull, notInArray, or, sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceSubjectRls } from "../database";
import { lockTurnAttemptAdmissionFenceTx } from "../session-attempt-fence";
import {
  decisionCardAlerts,
  decisionCardAnswers,
  decisionCardPlaces,
  decisionCards,
  sessionTurns,
} from "../schema";
import {
  DecisionCardAnswerIdError,
  DecisionCardConflictError,
  DecisionCardNotFoundError,
  settledConflict,
} from "./errors";
import {
  decisionCardAlerts as alertsPhones,
  defaultDecisionCardPriority,
  lockDecisionStacks,
} from "./order";
import type { DecisionCardRow } from "./read";

// Every write of a decision card, on the caller's transaction: posting shares
// it with the chat event, answering with the message that carries the answer.
// Lock order: session rows (the caller's), cards by id, then every stack the
// write touches (`lockDecisionStacks`), then places.

export type DecisionCardScope = { accountId: string; workspaceId: string };

/** What a queued message becomes when it is deleted, or taken out to be edited. */
const REMOVED_TURNS: ReadonlySet<string> = new Set(["cancelled", "withdrawn_for_edit"]);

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

/** How the alert of a card that comes back when the person chose is named. */
const RETURN_ALERT = "back:";

/**
 * A card that became less pressing no longer alerts these people, unless it is
 * one they put away: they chose when that one tells them.
 */
async function dropNewsAlerts(
  tx: Database,
  scope: DecisionCardScope,
  card: { id: string; kind: DecisionCardRow["kind"] },
  priority: DecisionCardPriority,
  subjectIds: readonly string[],
): Promise<void> {
  if (subjectIds.length === 0 || alertsPhones(card.kind, priority)) return;
  await tx
    .delete(decisionCardAlerts)
    .where(
      and(
        eq(decisionCardAlerts.workspaceId, scope.workspaceId),
        eq(decisionCardAlerts.cardId, card.id),
        inArray(decisionCardAlerts.subjectId, [...subjectIds]),
        sql`not starts_with(${decisionCardAlerts.alertKey}, ${RETURN_ALERT})`,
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
   * What waiting costs them. When omitted, an updated card keeps what it had and
   * a new one gets what its kind starts with. A decider who chose the card's
   * priority themselves keeps theirs.
   */
  priority?: DecisionCardPriority | undefined;
  /** The revision an update replaces; null posts a new card. */
  replaces: number | null;
  /** How the card stood when the update read it. One settled since is not replaced unseen. */
  replacesState?: DecisionCardRow["state"] | undefined;
  eventSequence: number;
  /** The turn that posts it: what the agent wakes as when its own assumption comes into force. */
  turnId?: string | null | undefined;
  now?: Date;
};

/** An answered card shows as with its agent until the turn that read the answer ends. */
const storedState = (state: DecisionCardRow["state"]) =>
  state === "with_agent" || state === "done" ? "answered" : state;

/**
 * Post a card, or update the one with the same key. An updated card waits for
 * the person again, with its earlier answers kept. A new or returning decision,
 * or one whose priority rose, alerts a decider's phones when its priority calls
 * for it (`decisionCardAlerts`), once per revision; `alerted` says whose phones
 * have that alert on its way.
 */
export async function postDecisionCardInTransaction(
  tx: Database,
  input: PostDecisionCardInput,
): Promise<{ revision: number; alerted: string[] }> {
  const now = input.now ?? new Date();
  const deciders = [...new Set(input.deciders)].sort();
  const { kind, title, decideBy } = input.draft;
  const content = decisionCardContentOf(input.draft);
  const assumeAt = content.assume?.at === undefined ? null : new Date(content.assume.at);
  const deadline = decideBy === null ? null : new Date(decideBy);
  const values = {
    kind,
    title,
    content,
    decideBy: deadline,
    assumeAt,
    postedTurnId: input.turnId ?? null,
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
  const priority =
    input.priority ??
    (previous?.kind === kind ? previous.priority : defaultDecisionCardPriority(kind));
  // What other agents agreed with a person holds while the card waits, until
  // its own agent gives it another number.
  const agreed =
    previous?.state === "waiting" && previous.kind === kind && priority === previous.priority;
  const priorityReasons = Object.fromEntries(
    Object.entries(agreed ? previous.priorityReasons : {}).filter(([subjectId]) =>
      deciders.includes(subjectId),
    ),
  );
  if (previous) {
    await tx
      .update(decisionCards)
      .set({
        ...values,
        priority,
        priorityReasons,
        revision,
        state: "waiting",
        answerId: null,
        settledAt: null,
        assumed: null,
        withdrawnBecause: null,
      })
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
        priority,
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
  for (const subjectId of deciders) {
    const [standing] = await tx
      .select()
      .from(decisionCardPlaces)
      .where(and(placesOf(input, input.cardId), eq(decisionCardPlaces.subjectId, subjectId)));
    const theirs =
      standing && (standing.priorityByPerson || priorityReasons[subjectId])
        ? standing.priority
        : priority;
    // It waited already and is no more pressing than before.
    const stays = standing?.open === true && standing.kind === kind && theirs <= standing.priority;
    const away = standing?.awayUntil && standing.awayUntil > now ? standing.awayUntil : null;
    if (stays) {
      await dropNewsAlerts(tx, input, { id: input.cardId, kind }, theirs, [subjectId]);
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
    const row = {
      kind,
      open: true,
      priority: theirs,
      // The stack goes by whichever comes first.
      decideBy: assumeAt && (!deadline || assumeAt < deadline) ? assumeAt : deadline,
      createdAt: previous?.createdAt ?? now,
      awayUntil: away,
      // Changed even when only its text did: the person's open apps read it again.
      updatedAt: now,
    };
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
    if (stays || away || !alertsPhones(kind, theirs)) continue;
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
  return { revision, alerted: await syncPushes(tx, [input.cardId]) };
}

type AlertContent = { ifYouWait?: unknown; assume?: unknown };

const alertBody = ({ ifYouWait, assume }: AlertContent): string => {
  if (typeof ifYouWait === "string") return `If you wait: ${ifYouWait}`;
  const pick = (assume as { pick?: unknown } | null | undefined)?.pick;
  return typeof pick === "string" ? `Otherwise: ${pick}` : "";
};

/** The person chose when the card returns, so it alerts then wherever it stands. */
async function alertReturn(
  tx: Database,
  scope: DecisionCardScope,
  card: {
    sessionId: string;
    cardId: string;
    title: string;
    content: AlertContent;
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
      alertKey: `${RETURN_ALERT}${at.getTime()}`,
      title: card.title,
      body: alertBody(card.content),
      eventSequence: card.eventSequence,
      dueAt: at,
    })
    .onConflictDoNothing();
}

/** Take a waiting card back. False when it no longer waits. */
export async function withdrawDecisionCardInTransaction(
  tx: Database,
  input: DecisionCardScope & { cardId: string; because?: string | undefined; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const card = await lockCard(tx, input, input.cardId);
  if (card?.state !== "waiting") return false;
  await tx
    .update(decisionCards)
    .set({
      state: "withdrawn",
      withdrawnBecause: input.because ?? null,
      settledAt: now,
      updatedAt: now,
    })
    .where(cardIs(input, input.cardId));
  await closePlaces(tx, input, input.cardId, now);
  return true;
}

/**
 * Close a waiting card with what its agent goes on with instead of an answer.
 * With `pick`, the agent does so itself. Without, the time the card named has
 * come, and it goes with what the card said. Null when the card no longer
 * waits, changed, or its time hasn't come. The person can still answer it.
 */
export async function assumeDecisionCardInTransaction(
  tx: Database,
  input: DecisionCardScope & {
    cardId: string;
    revision: number;
    pick?: { pick: string; choiceId?: string | undefined } | undefined;
    /** Why the agent goes on itself, for the person to read. */
    because?: string | undefined;
    now?: Date;
  },
): Promise<{ card: typeof decisionCards.$inferSelect; assumed: DecisionCardAssumed } | null> {
  const now = input.now ?? new Date();
  const card = await lockCard(tx, input, input.cardId);
  if (card?.state !== "waiting" || card.revision !== input.revision) return null;
  const due = card.assumeAt !== null && card.assumeAt <= now;
  const said = (card.content as { assume?: DecisionCardDraft["assume"] }).assume;
  const goesWith = input.pick ?? (due ? said : null);
  if (!goesWith) return null;
  const assumed: DecisionCardAssumed = {
    pick: goesWith.pick,
    choiceId: goesWith.choiceId ?? null,
    at: now.toISOString(),
    early: !due,
    ...(input.because ? { because: input.because } : {}),
  };
  await tx
    .update(decisionCards)
    .set({ state: "assumed", assumed, settledAt: now, updatedAt: now })
    .where(cardIs(input, input.cardId));
  await closePlaces(tx, input, input.cardId, now);
  return { card, assumed };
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
  /** Their own version of the card's draft, when they changed it. */
  draft?: DecisionCardDraftVersion | null;
  turnId?: string | null;
  now?: Date;
};

/**
 * Record a decider's answer. The first one wins, also over what the agent went
 * on with when nobody had answered: anything else throws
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
  if (card.state !== "waiting" && card.state !== "assumed") {
    throw new DecisionCardConflictError(card.state, input.cardId);
  }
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
      draft: input.draft ?? null,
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
 * Take several waiting cards back, each at the revision that was read. False,
 * with nothing changed, when one of them moved on. All cards are locked before
 * any stack, as everywhere else.
 */
export async function withdrawDecisionCardsInTransaction(
  tx: Database,
  scope: DecisionCardScope,
  cards: readonly { id: string; revision: number }[],
  because: string,
): Promise<boolean> {
  const ids = cards.map((card) => card.id);
  const locked = await tx
    .select({ id: decisionCards.id, revision: decisionCards.revision })
    .from(decisionCards)
    .where(
      and(
        eq(decisionCards.workspaceId, scope.workspaceId),
        inArray(decisionCards.id, ids),
        eq(decisionCards.state, "waiting"),
      ),
    )
    .orderBy(decisionCards.id)
    .for("update");
  const revisions = new Map(locked.map((card) => [card.id, card.revision]));
  if (!cards.every((card) => revisions.get(card.id) === card.revision)) return false;
  await lockStacksOf(tx, scope, ids);
  for (const cardId of ids)
    await withdrawDecisionCardInTransaction(tx, { ...scope, cardId, because });
  return true;
}

/**
 * The person took back a queued message before the agent read it. When it
 * carried an answer, its card waits for them again, where it stood, or is back
 * at what the agent had gone on with. A card the agent changed meanwhile waits
 * already; only the answer goes. When it took back an answer, that answer
 * counts again, also when their own answer after it is removed last.
 */
export async function reopenDecisionCardForRemovedTurn(
  tx: Database,
  input: DecisionCardScope & { turnId: string; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();
  const [answer] = await tx
    .select()
    .from(decisionCardAnswers)
    .where(
      and(
        eq(decisionCardAnswers.workspaceId, input.workspaceId),
        or(
          eq(decisionCardAnswers.turnId, input.turnId),
          eq(decisionCardAnswers.takenBackTurnId, input.turnId),
        ),
      ),
    )
    .limit(1);
  if (!answer) return;
  if (answer.turnId !== input.turnId) {
    await countAnswerAgain(tx, input, answer, now);
    return;
  }
  const card = await lockCard(tx, input, answer.cardId);
  if (!card) return;
  if (card.answerId !== answer.id) {
    await tx.delete(decisionCardAnswers).where(eq(decisionCardAnswers.id, answer.id));
    return;
  }
  await reopenAnswered(tx, card, { now, overdue: false });
  await tx.delete(decisionCardAnswers).where(eq(decisionCardAnswers.id, answer.id));
  const unheard = await takenBackUnheard(tx, card);
  if (unheard) await countAnswerAgain(tx, input, unheard, now);
}

/** The answer taken back last, when the message about it was removed before the agent read it. */
async function takenBackUnheard(tx: Database, card: typeof decisionCards.$inferSelect) {
  const [last] = await tx
    .select({ answer: decisionCardAnswers, turn: sessionTurns })
    .from(decisionCardAnswers)
    .leftJoin(
      sessionTurns,
      and(
        eq(sessionTurns.workspaceId, decisionCardAnswers.workspaceId),
        eq(sessionTurns.id, decisionCardAnswers.takenBackTurnId),
      ),
    )
    .where(
      and(
        eq(decisionCardAnswers.workspaceId, card.workspaceId),
        eq(decisionCardAnswers.cardId, card.id),
        isNotNull(decisionCardAnswers.takenBackAt),
      ),
    )
    .orderBy(desc(decisionCardAnswers.takenBackAt))
    .limit(1);
  const removed = last?.turn && !last.turn.startedAt && REMOVED_TURNS.has(last.turn.status);
  return removed ? last.answer : null;
}

/**
 * The agent never heard that this answer was taken back, so the card is
 * answered by it again. A card that was asked anew, answered, closed or gone on
 * with since stands as it is.
 */
async function countAnswerAgain(
  tx: Database,
  scope: DecisionCardScope,
  answer: typeof decisionCardAnswers.$inferSelect,
  now: Date,
): Promise<void> {
  const card = await lockCard(tx, scope, answer.cardId);
  if (!card || !answer.takenBackAt || card.revision !== answer.cardRevision) return;
  const asItWasLeft = card.assumed
    ? card.state === "assumed" && new Date(card.assumed.at) <= answer.createdAt
    : card.state === "waiting";
  if (!asItWasLeft) return;
  await tx
    .update(decisionCards)
    .set({
      state: "answered",
      answerId: answer.id,
      settledAt: answer.createdAt,
      updatedAt: now,
    })
    .where(cardIs(card, card.id));
  await closePlaces(tx, card, card.id, now);
  await tx
    .update(decisionCardAnswers)
    .set({ takenBackAt: null })
    .where(eq(decisionCardAnswers.id, answer.id));
}

/**
 * An answered card without its answer: it waits where it stood, or is back at
 * what the agent had gone on with. It alerts nobody. An overdue one waits
 * without the time its agent named, instead of closing at once.
 */
async function reopenAnswered(
  tx: Database,
  card: typeof decisionCards.$inferSelect,
  { now, overdue }: { now: Date; overdue: boolean },
): Promise<void> {
  const { assumed } = card;
  const { assume } = card.content as { assume?: DecisionCardDraft["assume"] };
  await tx
    .update(decisionCards)
    .set({
      state: assumed ? "assumed" : "waiting",
      answerId: null,
      settledAt: assumed ? new Date(assumed.at) : null,
      updatedAt: now,
      ...(overdue
        ? { assumeAt: null, content: { ...card.content, assume: { ...assume, at: undefined } } }
        : {}),
    })
    .where(cardIs(card, card.id));
  await lockStacksOf(tx, card, [card.id]);
  await tx
    .update(decisionCardPlaces)
    .set({ open: !assumed, updatedAt: now, ...(overdue ? { decideBy: card.decideBy } : {}) })
    .where(placesOf(card, card.id));
}

/**
 * The person takes back an answer an agent gave for them. The answer stays on
 * the card, marked, so no agent gives it again. Null when it was taken back
 * already; throws {@link DecisionCardConflictError} when the card has moved on.
 */
export async function takeBackDecisionCardAnswerInTransaction(
  tx: Database,
  input: DecisionCardScope & {
    cardId: string;
    answerId: string;
    subjectId: string;
    /** The turn that tells the chat. */
    turnId?: string | null;
    now?: Date;
  },
): Promise<typeof decisionCards.$inferSelect | null> {
  const now = input.now ?? new Date();
  const card = await lockCard(tx, input, input.cardId);
  if (!card) throw new DecisionCardNotFoundError();
  const [answer] = await tx
    .select()
    .from(decisionCardAnswers)
    .where(
      and(
        eq(decisionCardAnswers.workspaceId, input.workspaceId),
        eq(decisionCardAnswers.cardId, input.cardId),
        eq(decisionCardAnswers.id, input.answerId),
        eq(decisionCardAnswers.subjectId, input.subjectId),
      ),
    );
  if (!answer?.agentSessionId) throw new DecisionCardNotFoundError();
  if (answer.takenBackAt) return null;
  if (card.answerId !== answer.id) {
    throw new DecisionCardConflictError(
      card.state === "answered" || card.state === "withdrawn" ? card.state : "changed",
      input.cardId,
    );
  }
  // Its agent was just told to stop, so it doesn't go on at a time that has passed.
  const overdue = !card.assumed && card.assumeAt !== null && card.assumeAt <= now;
  await reopenAnswered(tx, card, { now, overdue });
  await tx
    .update(decisionCardAnswers)
    .set({ takenBackAt: now, takenBackTurnId: input.turnId ?? null })
    .where(eq(decisionCardAnswers.id, answer.id));
  return card;
}

/**
 * One decider's own handling of a waiting card: put it away until a time, bring
 * it back, or choose its priority, which the agent then no longer changes.
 */
export async function updateDecisionCardPlaceInTransaction(
  tx: Database,
  input: DecisionCardScope & {
    cardId: string;
    subjectId: string;
    awayUntil?: Date | null | undefined;
    priority?: DecisionCardPriority | undefined;
    now?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  const card = await lockCard(tx, input, input.cardId);
  if (!card) throw new DecisionCardNotFoundError();
  if (card.state !== "waiting") {
    throw new DecisionCardConflictError(settledConflict(card.state), input.cardId);
  }
  await lockDecisionStacks(tx, input.accountId, [input.subjectId]);
  const mine = and(
    placesOf(input, input.cardId),
    eq(decisionCardPlaces.subjectId, input.subjectId),
    eq(decisionCardPlaces.open, true),
  );
  const [standing] = await tx.select().from(decisionCardPlaces).where(mine);
  if (!standing) throw new DecisionCardNotFoundError();
  const awayUntil = input.awayUntil === undefined ? standing.awayUntil : input.awayUntil;
  await tx
    .update(decisionCardPlaces)
    .set({
      awayUntil,
      ...(input.priority ? { priority: input.priority, priorityByPerson: true } : {}),
      updatedAt: now,
    })
    .where(mine);
  if (input.priority) {
    await setPriorityReasons(
      tx,
      input,
      input.cardId,
      without(card.priorityReasons, input.subjectId),
    );
    await dropNewsAlerts(tx, input, card, input.priority, [input.subjectId]);
  }
  if (input.awayUntil !== undefined) {
    await dropAlerts(tx, input, input.cardId, [input.subjectId]);
    if (awayUntil && awayUntil > now) {
      await alertReturn(tx, input, { ...card, cardId: card.id }, input.subjectId, awayUntil);
    }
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

type PriorityReasons = Record<string, DecisionCardPriorityReason>;

const without = (reasons: PriorityReasons, subjectId: string): PriorityReasons =>
  Object.fromEntries(Object.entries(reasons).filter(([each]) => each !== subjectId));

async function setPriorityReasons(
  tx: Database,
  scope: DecisionCardScope,
  cardId: string,
  priorityReasons: PriorityReasons,
): Promise<void> {
  await tx.update(decisionCards).set({ priorityReasons }).where(cardIs(scope, cardId));
}

/**
 * Another chat's agent changes a waiting card's priority for the person it works
 * for: in their stack only, with the reason they see. Their own choice stays.
 * It alerts nobody.
 */
export async function setDecisionCardPriorityForPersonInTransaction(
  tx: Database,
  input: DecisionCardScope & {
    cardId: string;
    subjectId: string;
    priority: DecisionCardPriority;
    reason: DecisionCardPriorityReason;
    now?: Date;
  },
): Promise<void> {
  const card = await lockCard(tx, input, input.cardId);
  if (!card) throw new DecisionCardNotFoundError();
  if (card.state !== "waiting") {
    throw new DecisionCardConflictError(settledConflict(card.state), input.cardId);
  }
  await lockDecisionStacks(tx, input.accountId, [input.subjectId]);
  const changed = await tx
    .update(decisionCardPlaces)
    .set({ priority: input.priority, updatedAt: input.now ?? new Date() })
    .where(
      and(
        placesOf(input, input.cardId),
        eq(decisionCardPlaces.subjectId, input.subjectId),
        eq(decisionCardPlaces.priorityByPerson, false),
      ),
    )
    .returning({ cardId: decisionCardPlaces.cardId });
  if (changed.length === 0) return;
  await dropNewsAlerts(tx, input, card, input.priority, [input.subjectId]);
  await syncPushes(tx, [input.cardId]);
  await setPriorityReasons(tx, input, input.cardId, {
    ...card.priorityReasons,
    [input.subjectId]: input.reason,
  });
}

/**
 * The card's own agent gives a waiting card another priority, in the stack of
 * everyone it asks who has not chosen one themselves. It alerts nobody: only
 * what a card says does.
 */
export async function setDecisionCardPriorityInTransaction(
  tx: Database,
  input: DecisionCardScope & { cardId: string; priority: DecisionCardPriority; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();
  const { priority } = input;
  const card = await lockCard(tx, input, input.cardId);
  if (!card) throw new DecisionCardNotFoundError();
  if (card.state !== "waiting") {
    throw new DecisionCardConflictError(settledConflict(card.state), input.cardId);
  }
  // Repeating its own number doesn't undo what another agent agreed with them.
  if (card.priority === priority) return;
  await tx
    .update(decisionCards)
    .set({ priority, priorityReasons: {} })
    .where(cardIs(input, input.cardId));
  await lockStacksOf(tx, input, [input.cardId]);
  const changed = await tx
    .update(decisionCardPlaces)
    .set({ priority, updatedAt: now })
    .where(and(placesOf(input, input.cardId), eq(decisionCardPlaces.priorityByPerson, false)))
    .returning({ subjectId: decisionCardPlaces.subjectId });
  const subjectIds = changed.map((place) => place.subjectId);
  await dropNewsAlerts(tx, input, card, priority, subjectIds);
  await syncPushes(tx, [input.cardId]);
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
