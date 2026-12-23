import { and, eq, sql } from "drizzle-orm";
import type { Database } from "./database";
import * as schema from "./schema";

/** Unsettled Code Mode operations one turn may have at a time. */
const TURN_BUDGET = 128;
/** At most this many admissions of one turn run at once while its budget has room for all of them. */
const ADMISSION_LANES = 32;

/** `shared`: admissions of a turn run side by side. `exclusive`: one at a time, for the last places. */
export type TurnBudgetMode = "shared" | "exclusive";

/**
 * Take the turn's budget for one admission, until its transaction ends. Must
 * come before every row lock: whoever waits here holds no session, turn or
 * attempt lock.
 *
 * Admissions used to run one at a time, so a burst of parallel calls queued,
 * each waiter keeping a database connection. Now they share the gate, and an
 * operation's lane lets at most one admission per lane be under way. The gate
 * is the key the previous release locks exclusively, so both count correctly
 * beside each other.
 */
export async function lockTurnBudgetTx(
  tx: Pick<Database, "execute">,
  scope: { workspaceId: string; turnId: string },
  operationId: string,
  mode: TurnBudgetMode,
): Promise<void> {
  const gate = `codemode-turn-budget:${scope.workspaceId}:${scope.turnId}`;
  if (mode === "exclusive") {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${gate}, 0))`);
    return;
  }
  await tx.execute(sql`
    select pg_advisory_xact_lock_shared(hashtextextended(${gate}, 0)),
      pg_advisory_xact_lock(hashtextextended(
        ${`${gate}:`} || (hashtextextended(${operationId}, 0) & ${ADMISSION_LANES - 1})::text, 0))
  `);
}

/**
 * Whether this admission fits. Counted after the lock, so it sees every
 * operation committed before; the ones under way beside it are at most one per
 * other lane. While there is room for all lanes the budget can't be exceeded,
 * whatever they do. Otherwise `unsure` asks for the exclusive lock, under which
 * the count is complete.
 */
export async function readTurnBudgetTx(
  tx: Pick<Database, "select">,
  scope: { workspaceId: string; turnId: string },
  mode: TurnBudgetMode,
): Promise<"fits" | "full" | "unsure"> {
  const calls = schema.sessionAttemptCodemodeCalls;
  // Completed receipts never consume the budget.
  const active = await tx
    .select({ operationId: calls.operationId })
    .from(calls)
    .where(
      and(
        eq(calls.workspaceId, scope.workspaceId),
        eq(calls.turnId, scope.turnId),
        sql`${calls.state} in ('queued', 'running', 'waiting_for_approval')`,
      ),
    )
    .limit(TURN_BUDGET);
  if (mode === "exclusive") return active.length < TURN_BUDGET ? "fits" : "full";
  return active.length + ADMISSION_LANES <= TURN_BUDGET ? "fits" : "unsure";
}
