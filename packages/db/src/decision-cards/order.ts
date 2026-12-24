import type { DecisionCardKind, DecisionCardPriority } from "@opengeni/contracts";
import { and, asc, desc, eq, isNull, lte, or, sql } from "drizzle-orm";
import type { Database } from "../database";
import { decisionCardPlaces } from "../schema";

// One person's stack spans the account's workspaces and has one order: the
// highest priority first, then the nearest deadline, then the oldest card. The
// order follows from the cards alone, so nothing has to keep it. Every change
// of a place row still holds the person's stack lock: whether a new card lands
// first is then decided one card at a time, and a change of several rows (an
// archived chat) can't deadlock with another.

export type StackScope = { accountId: string; subjectId: string };

/** What a card has until its agent, or the person, says otherwise. */
export const defaultDecisionCardPriority = (kind: DecisionCardKind): DecisionCardPriority =>
  kind === "fyi" ? 1 : 2;

/** Something is being lost or is broken: such a decision always alerts. */
export const DECISION_CARD_PRIORITY_NOW: DecisionCardPriority = 5;

/** The order of a stack, from the top. */
export const stackOrder = () => [
  desc(decisionCardPlaces.priority),
  sql`${decisionCardPlaces.decideBy} asc nulls last`,
  asc(decisionCardPlaces.createdAt),
  asc(decisionCardPlaces.cardId),
];

/**
 * Hold these people's stacks until the transaction ends. Taken after any
 * session and card row lock, before any place row, and at most once per
 * transaction: always in the same order, so two holders never wait in a ring.
 */
export async function lockDecisionStacks(
  tx: Database,
  accountId: string,
  subjectIds: readonly string[],
): Promise<void> {
  for (const subjectId of [...new Set(subjectIds)].sort()) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`decision-stack:${accountId}:${subjectId}`}, 0))`,
    );
  }
}

/**
 * Whether the card is the first one the person would see: a card they put away
 * and a `hidden` one, whose chat they can't open, don't count. Requires the
 * stack lock.
 */
export async function isFirstInStack(
  tx: Database,
  scope: StackScope,
  input: { cardId: string; hidden?: ReadonlySet<string> | undefined; now: Date },
): Promise<boolean> {
  const top = await tx
    .select({ cardId: decisionCardPlaces.cardId })
    .from(decisionCardPlaces)
    .where(
      and(
        eq(decisionCardPlaces.accountId, scope.accountId),
        eq(decisionCardPlaces.subjectId, scope.subjectId),
        eq(decisionCardPlaces.open, true),
        or(isNull(decisionCardPlaces.awayUntil), lte(decisionCardPlaces.awayUntil, input.now)),
      ),
    )
    .orderBy(...stackOrder())
    .limit((input.hidden?.size ?? 0) + 1);
  return top.find((each) => !input.hidden?.has(each.cardId))?.cardId === input.cardId;
}
