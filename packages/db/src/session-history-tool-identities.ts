import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";
import {
  fromPostgresLosslessJson,
  isPostgresSafeString,
  toPostgresLosslessJson,
} from "./lossless-json";
import { historyCallId, historyItemType } from "./session-tool-call-settlement";

/**
 * The values `session_history_items.tool_call_id` can hold for one call ID.
 * The column copies the stored JSONB string, which is the codec's encoding for
 * a versioned row and the plain string for a legacy row. They differ only for
 * strings the codec encodes (NUL, lone surrogates, its own prefix); a plain
 * string PostgreSQL cannot bind is never stored verbatim, so it is not asked for.
 */
function storedToolCallIdCandidates(callIds: readonly string[]): string[] {
  const candidates = new Set<string>();
  for (const callId of callIds) {
    if (isPostgresSafeString(callId)) candidates.add(callId);
    const encoded = toPostgresLosslessJson(callId);
    if (typeof encoded === "string") candidates.add(encoded);
  }
  return [...candidates];
}

/**
 * Receipt proof metadata only: the call/result identity of every row of one
 * turn whose derived `tool_call_id` (migration 1979) names one of `callIds`,
 * newest first. Canonical model history is never projected here, and the read
 * follows the index on that column, so its cost follows the calls asked about,
 * not the length of the turn. The database column only selects candidates; the
 * identity and type are decoded and checked here with the full-history
 * reader's precedence.
 */
export async function readSessionHistoryToolIdentities(
  tx: Pick<Database, "execute">,
  scope: { workspaceId: string; sessionId: string; turnId: string },
  callIds: readonly string[],
): Promise<Array<{ position: number; callId: string | null; type: string | null }>> {
  const candidates = storedToolCallIdCandidates(callIds);
  if (candidates.length === 0) return [];
  const rows = await rawRows<{
    position: string;
    item: Record<string, unknown>;
    itemCodecVersion: number | null;
  }>(
    tx,
    sql`
    select history.position, history.item_codec_version as "itemCodecVersion",
      jsonb_build_object(
        'type', identity.type, 'callId', identity."callId", 'call_id', identity.call_id,
        'id', identity.id, 'providerData', jsonb_build_object(
          'callId', identity."providerData"->'callId',
          'call_id', identity."providerData"->'call_id'
        )
      ) as item
    from session_history_items history
    cross join lateral (select history.item_ordered::jsonb as item offset 0) decoded
    cross join lateral jsonb_to_record(
      case when jsonb_typeof(decoded.item) in ('object', 'null') then decoded.item else '{}'::jsonb end
    ) as identity(type jsonb, "callId" jsonb, call_id jsonb, id jsonb, "providerData" jsonb)
    where history.workspace_id = ${scope.workspaceId}::uuid
      and history.session_id = ${scope.sessionId}::uuid
      and history.turn_id = ${scope.turnId}::uuid
      and history.tool_call_id = any(${sql.param(candidates)}::text[])
    order by history.position desc
  `,
  );
  // The synchronized JSONB mirror has the same field values as item_ordered.
  // Decode only these fields with the original row's codec, then use the same
  // identity precedence/type checks as the full-history reader. jsonb_to_record
  // extracts them in one pass rather than detoasting a large output per field.
  return rows.map((row) => {
    const item = fromPostgresLosslessJson(row.item, row.itemCodecVersion);
    return {
      position: Number(row.position),
      callId: historyCallId(item),
      type: historyItemType(item),
    };
  });
}
