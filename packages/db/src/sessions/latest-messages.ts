import { and, desc, eq, sql } from "drizzle-orm";
import type { Database } from "../database";
import * as schema from "../schema";
import {
  sessionMcpProgressScalarIsEncodedSql,
  sessionTextStoragePrefixChars,
} from "../session-mcp-progress";
import { excludeUnclaimedHumanPromptEventFilter } from "../session-prompt-visibility";
import { anyOf } from "../sql-arrays";

/** The newest visible message of each listed session, as a bounded preview.
 * Sessions without one have no row. Call inside the caller's RLS boundary.
 *
 * Each message type is one backward probe of
 * session_events_workspace_session_type_sequence_idx, and the newer of the two
 * wins. Reading both types together would need every event of the session, or a
 * walk back over all events since its last message.
 *
 * The planner often expects only a few events per session, and then an index
 * without the type looks as cheap as that one. So that it keeps to it:
 * - The type is a joined column, compared as a range of one value, and leads
 *   the order. Only that index gives this order. With `=` a constant type drops
 *   out of the order, and it also makes the partial indexes over most event
 *   types usable, which look cheapest of all.
 * - The workspace is read from the session's row, not passed as a parameter
 *   whose value the statistics may not know.
 * - The prompt filter sits in its own `select`. Directly in the probe, its
 *   `not exists` may be answered by hashing the workspace's waiting prompts.
 */
export function latestSessionMessagesQuery(
  db: Database,
  workspaceId: string,
  sessionIds: readonly string[],
  maxChars: number,
) {
  const newestOfType = db
    .select({
      sequence: schema.sessionEvents.sequence,
      type: schema.sessionEvents.type,
      payload: schema.sessionEvents.payload,
      codecVersion: schema.sessionEvents.payloadCodecVersion,
    })
    .from(schema.sessionEvents)
    .where(
      and(
        sql`${schema.sessionEvents.workspaceId} = ${schema.sessions.workspaceId}`,
        sql`${schema.sessionEvents.sessionId} = ${schema.sessions.id}`,
        sql`${schema.sessionEvents.type} >= message_type.type`,
        sql`${schema.sessionEvents.type} <= message_type.type`,
        sql`(select ${excludeUnclaimedHumanPromptEventFilter(workspaceId)})`,
      ),
    )
    .orderBy(schema.sessionEvents.type, desc(schema.sessionEvents.sequence))
    .limit(1)
    .as("newest_of_type");
  const latest = db
    .select({
      type: newestOfType.type,
      payload: newestOfType.payload,
      codecVersion: newestOfType.codecVersion,
    })
    .from(sql`(values ('user.message'), ('agent.message.completed')) as message_type(type)`)
    .crossJoinLateral(newestOfType)
    .orderBy(desc(newestOfType.sequence))
    .limit(1)
    .as("latest_message");
  // Extract only the bounded textual preview in PostgreSQL. Selecting the JSON
  // payload would materialize the multi-MB event bodies compact discovery
  // exists to avoid. Read enough stored characters to decode the preview: a
  // string PostgreSQL cannot hold literally is stored encoded, and cutting it
  // would show base64.
  const text = sql`coalesce(
    ${latest.payload}->>'text',
    ${latest.payload}->>'message',
    ${latest.payload}->>'content'
  )`;
  return db
    .select({
      sessionId: schema.sessions.id,
      type: latest.type,
      codecVersion: latest.codecVersion,
      storedPrefix: sql<string | null>`left(${text}, case
        when ${latest.codecVersion} is null then ${maxChars}::integer
        else ${sessionTextStoragePrefixChars(maxChars)}::integer
      end)`,
      storedChars: sql<number | null>`char_length(${text})::integer`,
      encoded: sessionMcpProgressScalarIsEncodedSql(text, latest.codecVersion),
    })
    .from(schema.sessions)
    .crossJoinLateral(latest)
    .where(
      and(eq(schema.sessions.workspaceId, workspaceId), anyOf(schema.sessions.id, sessionIds)),
    );
}
