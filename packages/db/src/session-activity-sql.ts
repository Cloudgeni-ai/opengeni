import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import * as schema from "./schema";

/**
 * A session's activity time: when something last happened in it. It lives on
 * the session's compact event cursor row (1878), not on the wide sessions row:
 * event appends stamp it with the cursor advance, and a sessions trigger copies
 * every other activity change there. `sessionId` is the session id expression
 * of the surrounding query.
 */
export function sessionActivityAtSql(sessionId: SQLWrapper): SQL<Date> {
  return sql<Date>`(select activity_cursor.activity_at
    from ${schema.sessionEventCursors} activity_cursor
    where activity_cursor.session_id = ${sessionId})`;
}
