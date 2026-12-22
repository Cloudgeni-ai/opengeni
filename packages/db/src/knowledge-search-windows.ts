import { sql } from "drizzle-orm";
import { withDatabaseStatementTimeout, type Database } from "./database";

/**
 * Knowledge search windows: the entry ids a multi-page retrieval search chose
 * on its first page, kept for 24 hours in an owner-only private table so later
 * pages admit nothing else. A later migration creates the table with this
 * owner-only prune routine, which deletes at most `p_limit` (capped at 10,000)
 * expired windows of its own data schema and returns how many it deleted.
 * This release only sweeps: until that routine exists and the runtime role
 * may execute it (DEFERRED_RUNTIME_PRIVATE_ROUTINES), the sweep is unavailable
 * and does nothing.
 */
const PRUNE_KNOWLEDGE_SEARCH_WINDOWS =
  "opengeni_private.prune_knowledge_search_windows_v1(integer)";

/** The most windows one call deletes; the routine caps it at the same value. */
export const KNOWLEDGE_SEARCH_WINDOW_PRUNE_LIMIT = 10_000;
/** One call's statement timeout. */
export const KNOWLEDGE_SEARCH_WINDOW_PRUNE_CALL_TIMEOUT_MS = 30_000;
/** Full batches one sweep follows with another call at once. */
export const KNOWLEDGE_SEARCH_WINDOW_PRUNE_MAX_CALLS = 50;

function rows<T>(result: T[] | { rows: T[] }): T[] {
  return Array.isArray(result) ? result : result.rows;
}

/**
 * Whether this role may run the prune routine: false while it is absent or
 * its runtime EXECUTE is withheld. Checked in its own statement, because
 * EXECUTE is checked when a statement starts, and on every sweep, because a
 * migration grants it, and a rolled-back release's role provisioning revokes
 * it, under a running worker.
 */
export async function knowledgeSearchWindowPruneAvailable(db: Database): Promise<boolean> {
  const [grant] = rows<{ granted: boolean | null }>(
    await db.execute<{ granted: boolean | null }>(
      sql`select coalesce(has_function_privilege(
          to_regprocedure(${PRUNE_KNOWLEDGE_SEARCH_WINDOWS})::oid, 'EXECUTE'), false) as granted`,
    ),
  );
  return grant?.granted === true;
}

/**
 * Delete expired windows, one call at a time, calling again at once while a
 * call deletes a full batch. Each call is its own short transaction; the
 * routine skips rows another sweep holds, so concurrent workers never wait on
 * each other. Returns the calls made and the windows deleted.
 */
export async function pruneKnowledgeSearchWindows(
  db: Database,
  options: { limit?: number; maxCalls?: number } = {},
): Promise<{ calls: number; deleted: number }> {
  const limit = Math.max(
    1,
    Math.min(
      KNOWLEDGE_SEARCH_WINDOW_PRUNE_LIMIT,
      Math.floor(options.limit ?? KNOWLEDGE_SEARCH_WINDOW_PRUNE_LIMIT),
    ),
  );
  const maxCalls = Math.max(
    1,
    Math.floor(options.maxCalls ?? KNOWLEDGE_SEARCH_WINDOW_PRUNE_MAX_CALLS),
  );
  let calls = 0;
  let deleted = 0;
  for (;;) {
    const [result] = rows<{ deleted: number | string | null }>(
      await withDatabaseStatementTimeout(
        db,
        KNOWLEDGE_SEARCH_WINDOW_PRUNE_CALL_TIMEOUT_MS,
        (bounded) =>
          bounded.execute<{ deleted: number | string | null }>(
            sql`select opengeni_private.prune_knowledge_search_windows_v1(${limit}::integer) as deleted`,
          ),
      ),
    );
    calls += 1;
    const batch = Number(result?.deleted ?? 0);
    deleted += batch;
    if (batch < limit || calls >= maxCalls) return { calls, deleted };
  }
}
