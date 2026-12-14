import { sql, type SQL } from "drizzle-orm";
import * as schema from "./schema";

/**
 * Restricts a `session_history_items` read or write to the live history
 * (`active` rows).
 *
 * Written as the bare column, never as `active = $n`. The only index that
 * finds a session's live rows without reading the rest of its history is the
 * partial `session_history_items_active_idx` (`WHERE active`). PostgreSQL can
 * use a partial index only when the query's predicate proves the index's, and
 * a bound parameter proves nothing: once a prepared statement switches to its
 * generic plan, a `active = $n` lookup falls back to the full
 * (workspace, session, position) index and filters every row the session ever
 * had. A long-lived session keeps hundreds of thousands of inactive rows after
 * its compactions, so a lookup that should read its few hundred live rows read
 * all of them instead, for seconds, under the session's write fence.
 */
export function liveSessionHistoryItem(): SQL {
  return sql`${schema.sessionHistoryItems.active}`;
}
