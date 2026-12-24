import type { DecisionCardKind, DecisionCardPriority } from "@opengeni/contracts";
import { asc, desc, sql } from "drizzle-orm";
import type { Database } from "../database";
import { decisionCardPlaces } from "../schema";

// One person's stack spans the account's workspaces and has one order: the
// highest priority first, then the nearest deadline, then the oldest card. The
// order follows from the cards alone, so nothing has to keep it. Every change
// of a place row still holds the person's stack lock, so a change of several
// rows (an archived chat) can't deadlock with another.

export type StackScope = { accountId: string; subjectId: string };

/** What a card has until its agent, or the person, says otherwise. */
export const defaultDecisionCardPriority = (kind: DecisionCardKind): DecisionCardPriority =>
  kind === "fyi" ? 1 : 2;

/**
 * Whether a card alerts its person's phones when it is new, comes back or got
 * more pressing: a decision that waiting costs something today. The whole rule.
 */
export const decisionCardAlerts = (
  kind: DecisionCardKind,
  priority: DecisionCardPriority,
): boolean => kind === "decision" && priority >= 4;

/** The same rule for what stops work in a chat: also at 3 while the person is in that chat. */
export const decisionRequestAlerts = (
  priority: DecisionCardPriority,
  personIsThere: boolean,
): boolean => decisionCardAlerts("decision", priority) || (priority === 3 && personIsThere);

/** The order of a stack, from the top. */
export const stackOrder = () => [
  desc(decisionCardPlaces.priority),
  sql`${decisionCardPlaces.decideBy} asc nulls last`,
  asc(decisionCardPlaces.createdAt),
  asc(decisionCardPlaces.cardId),
];

type StackPosition = {
  id: string;
  priority: DecisionCardPriority;
  /** The deadline, or when the agent goes on without them, whichever comes first. */
  decideBy: string | null;
  createdAt: string;
};

/** {@link stackOrder} for what is already read, with cards and requests together. */
export function compareInStack(a: StackPosition, b: StackPosition): number {
  const time = (value: string | null) => (value === null ? Infinity : Date.parse(value));
  const deadlines = time(a.decideBy) === time(b.decideBy) ? 0 : time(a.decideBy) - time(b.decideBy);
  return (
    b.priority - a.priority ||
    deadlines ||
    time(a.createdAt) - time(b.createdAt) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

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
