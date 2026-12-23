import type { DecisionCardKind } from "@opengeni/contracts";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { Database } from "../database";
import { decisionCardPlaces } from "../schema";
import { DecisionCardPlaceError } from "./errors";

// One person's stack spans the account's workspaces. Decisions come first,
// then FYIs, each half in `place` order. Every change of the order holds the
// person's stack lock, so two agents moving cards at once both land where they
// asked, one after the other.

/** Where a card goes in its half of the stack. */
export type DecisionCardPlacement = "top" | "bottom" | { before: string } | { after: string };

/** Room between neighbours, so a move normally writes one row. */
const GAP = 1 << 20;

export type StackScope = { accountId: string; subjectId: string };

/**
 * Hold one person's stack order until the transaction ends. Taken after any
 * session and card row lock, and for several people in subject order.
 */
export async function lockDecisionStack(tx: Database, scope: StackScope): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`decision-stack:${scope.accountId}:${scope.subjectId}`}, 0))`,
  );
}

/** The person's open cards in one half of the stack, from the top. Requires the stack lock to act on. */
async function openPlaces(
  tx: Database,
  scope: StackScope,
  kind: DecisionCardKind,
  exceptCardId: string,
) {
  return await tx
    .select({
      cardId: decisionCardPlaces.cardId,
      workspaceId: decisionCardPlaces.workspaceId,
      place: decisionCardPlaces.place,
      awayUntil: decisionCardPlaces.awayUntil,
    })
    .from(decisionCardPlaces)
    .where(
      and(
        eq(decisionCardPlaces.accountId, scope.accountId),
        eq(decisionCardPlaces.subjectId, scope.subjectId),
        eq(decisionCardPlaces.open, true),
        eq(decisionCardPlaces.kind, kind),
        ne(decisionCardPlaces.cardId, exceptCardId),
      ),
    )
    .orderBy(asc(decisionCardPlaces.place), asc(decisionCardPlaces.cardId));
}

/**
 * The sort key that puts a card where asked, and whether it is then the first
 * card the person sees in its half. Requires the stack lock.
 */
export async function choosePlace(
  tx: Database,
  scope: StackScope,
  input: { cardId: string; kind: DecisionCardKind; placement: DecisionCardPlacement; now: Date },
): Promise<{ place: number; first: boolean }> {
  const others = await openPlaces(tx, scope, input.kind, input.cardId);
  const index = ((): number => {
    const { placement } = input;
    if (placement === "top") return 0;
    if (placement === "bottom") return others.length;
    const target = "before" in placement ? placement.before : placement.after;
    const found = others.findIndex((other) => other.cardId === target);
    if (found < 0) {
      throw new DecisionCardPlaceError(
        `Card ${target} is not a waiting ${input.kind === "fyi" ? "FYI" : "decision"} in this stack`,
      );
    }
    return "before" in placement ? found : found + 1;
  })();
  const first = !others
    .slice(0, index)
    .some((other) => other.awayUntil === null || other.awayUntil <= input.now);
  const above = others[index - 1]?.place;
  const below = others[index]?.place;
  if (above === undefined && below === undefined) return { place: 0, first };
  if (above === undefined) return { place: below! - GAP, first };
  if (below === undefined) return { place: above + GAP, first };
  const middle = Math.floor((above + below) / 2);
  if (middle > above && middle < below) return { place: middle, first };
  // No room left between these two: space the half out again.
  for (const [position, other] of others.entries()) {
    await tx
      .update(decisionCardPlaces)
      .set({ place: (position < index ? position : position + 1) * GAP })
      .where(
        and(
          eq(decisionCardPlaces.workspaceId, other.workspaceId),
          eq(decisionCardPlaces.cardId, other.cardId),
          eq(decisionCardPlaces.subjectId, scope.subjectId),
        ),
      );
  }
  return { place: index * GAP, first };
}
