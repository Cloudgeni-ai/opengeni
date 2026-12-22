import { sql, type SQL } from "drizzle-orm";
import * as schema from "./schema";

/**
 * Session event sequence at which a queued message was Steered, recorded on the
 * turn when that is later than its acceptance ("Send now" on a queued row).
 */
export const STEERED_SEQUENCE_METADATA_KEY = "steeredSequence";

/**
 * When the `session_turns` row's direction was given, on the session's own
 * event sequence: when a queued row was Steered, otherwise when its message
 * was accepted. Neither queue position nor creation time says this: an older
 * queued message can be Steered last. Null when unknown.
 */
export function steerGivenSequenceSql(): SQL<string | number | null> {
  const turns = schema.sessionTurns;
  const events = schema.sessionEvents;
  return sql<string | number | null>`coalesce(
    case when jsonb_typeof(${turns.metadata} -> ${sql.raw(`'${STEERED_SEQUENCE_METADATA_KEY}'`)}) = 'number'
      then (${turns.metadata} ->> ${sql.raw(`'${STEERED_SEQUENCE_METADATA_KEY}'`)})::bigint end,
    (select ${events.sequence} from ${events}
      where ${events.workspaceId} = ${turns.workspaceId}
        and ${events.sessionId} = ${turns.sessionId}
        and ${events.id} = ${turns.triggerEventId}))`;
}

/** Oldest direction first. Rows keep their queue order when any time is unknown. */
export function inSteerGivenOrder<T extends { given: string | number | null }>(rows: T[]): T[] {
  if (rows.some((row) => row.given === null)) return rows;
  return [...rows].sort((left, right) => Number(left.given) - Number(right.given));
}
