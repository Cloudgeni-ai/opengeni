import { sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

/**
 * `column in ('running', …)` with the states written into the statement, not
 * bound as parameters.
 *
 * Use it wherever a query relies on a partial index that is conditional on
 * those states. PostgreSQL uses a partial index only when the statement proves
 * the index's condition, and in the reusable (generic) plan of a prepared
 * statement a bound `state in ($3, $4)` proves nothing. Such a plan reads every
 * row of the chat or turn and then filters by state. Only states written in
 * code may be passed, so the statement text stays the same for every call.
 */
export function inStates<Column extends PgColumn>(
  column: Column,
  states: readonly Column["_"]["data"][],
): SQL {
  const literals = states.map((state) => {
    if (typeof state !== "string" || !/^[a-z_]+$/.test(state)) {
      throw new Error("inStates takes plain state names");
    }
    return `'${state}'`;
  });
  if (literals.length === 0) throw new Error("inStates needs at least one state");
  return sql`${column} in (${sql.raw(literals.join(", "))})`;
}

/** The condition of `session_attempt_codemode_calls_active_turn_idx`. */
export const UNSETTLED_CODEMODE_CALL_STATES = [
  "queued",
  "running",
  "waiting_for_approval",
] as const;
