import type { SQL } from "drizzle-orm";
import { sent } from "../sent-together";
import type { Database } from "./client";

/**
 * Run a raw SQL query and read its rows as a typed array.
 *
 * Why this exists: the Step I driver widening (`Database = PgDatabase<any, …>`)
 * deliberately sets the query-result HKT to `any` so `db.execute(…)` is callable
 * across drivers whose raw-result shapes differ (postgres-js → row array;
 * node-postgres → `{ rows }`). A side effect is that `db.execute<T>(…)` now
 * resolves to `any`, erasing the per-row element type at the call site. Opengeni's
 * OWN internal raw queries usually run over the postgres-js handle `createDb`
 * builds (array result), while an embedded host may inject a node-postgres style
 * driver (`{ rows }`). Normalize those two standard shapes in one place; reject
 * an unknown driver result rather than silently treating it as an empty query.
 */
export async function rawRows<T extends Record<string, unknown>>(
  executor: Pick<Database, "execute">,
  query: SQL,
): Promise<T[]> {
  // Sent before this function yields, so statements sent together (see
  // sent-together.ts) leave in the order they were written.
  return rowsOf<T>(await sent(executor.execute<T>(query)));
}

/** The rows of a raw statement's answer, whichever driver gave it. */
export function rowsOf<T extends Record<string, unknown>>(result: unknown): T[] {
  if (Array.isArray(result)) {
    return result as T[];
  }
  const rows = (result as { rows?: unknown } | undefined)?.rows;
  if (Array.isArray(rows)) {
    return rows as T[];
  }
  throw new Error("Unsupported database execute() result shape");
}
