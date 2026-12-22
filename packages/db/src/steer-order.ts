import { sql, type SQL } from "drizzle-orm";
import * as schema from "./schema";

/**
 * When the `session_turns` row's direction was given, on the session's own
 * event sequence: when it was last Steered, otherwise when its message was
 * accepted. Neither queue position nor creation time says this: an older
 * queued message can be Steered last.
 *
 * Read from the facts the accepting or steering transaction itself records,
 * `turn.queued` and `session.control.steer_requested`, which never change.
 * `trigger_event_id` does (a resumed question replaces it), so it only stands
 * in for a turn without a `turn.queued` event. Null when unknown.
 *
 * The outer columns are written out: drizzle drops the table name in a
 * single-table select, and a bare `id` would then mean the event's.
 */
export function steerGivenSequenceSql(): SQL<string | number | null> {
  return sql<string | number | null>`(
    select coalesce(max(steered.sequence), accepted.sequence)
    from (select coalesce(
      (select min(queued.sequence) from session_events queued
        where queued.workspace_id = session_turns.workspace_id
          and queued.turn_id = session_turns.id
          and queued.type = 'turn.queued'),
      (select trigger.sequence from session_events trigger
        where trigger.workspace_id = session_turns.workspace_id
          and trigger.session_id = session_turns.session_id
          and trigger.id = session_turns.trigger_event_id)) as sequence) accepted
    left join session_events steered
      on steered.workspace_id = session_turns.workspace_id
      and steered.session_id = session_turns.session_id
      and steered.type = 'session.control.steer_requested'
      and steered.sequence > accepted.sequence
      and steered.payload ->> 'targetTurnId' = session_turns.id::text
    group by accepted.sequence)`;
}

/** Oldest direction first. Rows keep their queue order when any time is unknown. */
export function inSteerGivenOrder<T extends { given: number | null }>(rows: T[]): T[] {
  if (rows.some((row) => row.given === null)) return rows;
  return [...rows].sort((left, right) => left.given! - right.given!);
}

/**
 * Set on a queued Steer whose claim was refused (its sender lost access, a
 * grant is missing): `refused` while it is still next, `held` once a newer
 * Steer was claimed past it. A held one stays queued and visible but never
 * starts by itself; sending it now makes it the newest direction again.
 */
export const CLAIM_REFUSAL_METADATA_KEY = "claimRefusal";

const claimRefusalSql = (): SQL =>
  sql`coalesce(${schema.sessionTurns.metadata} ->> ${sql.raw(`'${CLAIM_REFUSAL_METADATA_KEY}'`)}, '')`;

export const steerClaimRefusedSql = (): SQL => sql`(${claimRefusalSql()} <> '')`;
export const steerHeldAfterRefusalSql = (): SQL => sql`(${claimRefusalSql()} = 'held')`;

export function steerHeldAfterRefusal(metadata: unknown): boolean {
  return (metadata as Record<string, unknown> | null)?.[CLAIM_REFUSAL_METADATA_KEY] === "held";
}
