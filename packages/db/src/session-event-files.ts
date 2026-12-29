import { sql } from "drizzle-orm";
import {
  chatFiles,
  chatIsLive,
  type DueRow,
  dueBatches,
  inChat,
  type RowPlace,
} from "./chat-files";
import { type Database, rawRows } from "./database";
import type { SessionArchiveScope } from "./session-archive";

/**
 * Old technical events of live chats in object storage (migration 2302,
 * docs/session-storage-lifecycle.md, "Old technical events"), by the steps in
 * chat-files.ts. A moved event's row is deleted: readers already step over such
 * gaps, since an archived chat loses the same events.
 */

/**
 * Read only while their turn runs. Deltas only once the whole message is
 * stored, and no request that failed or whose turn the model never answered:
 * the timeline shows those.
 */
const TECHNICAL_EVENT_TYPES = [
  "agent.model.request",
  "turn.startup.phase.started",
  "turn.startup.phase.completed",
  "agent.message.delta",
] as const;

/** An event's whole row, as the exact text PostgreSQL gives for it. */
export type StoredSessionEvent = { sequence: number; row: string };

/** The rows of session_events that are exactly the page's. */
export const sameEventPage = (
  scope: SessionArchiveScope,
  page: readonly StoredSessionEvent[],
) => sql`
  json_to_recordset(${JSON.stringify(page)}::json) as stored(sequence integer, "row" text)
  where e.workspace_id = ${scope.workspaceId}::uuid and e.session_id = ${scope.sessionId}::uuid
    and e.sequence = stored.sequence and row_to_json(e)::text = stored."row"`;

export const sessionEventFiles = chatFiles<StoredSessionEvent>({
  files: "session_event_files",
  progress: "session_event_storage",
  work: "list_session_event_file_work_v1",
  first: "first_sequence",
  last: "last_sequence",
  rows: "events",
  chars: "event_chars",
  prefix: "session-events",
  textOf: (event) => event.row,
  countSame: async (tx, scope, page) => {
    const [found] = await rawRows<{ same: number }>(
      tx,
      sql`select count(*)::integer as same from session_events e, ${sameEventPage(scope, page)}`,
    );
    return Number(found?.same ?? 0);
  },
  takeOut: async (tx, scope, _fileId, page) => {
    const [deleted] = await rawRows<{ moved: number }>(
      tx,
      sql`with gone as (delete from session_events e using ${sameEventPage(scope, page)} returning 1)
        select count(*)::integer as moved from gone`,
    );
    return Number(deleted?.moved ?? 0);
  },
});

/**
 * The technical events among the next `scan` events after `after`, in order.
 * The walk stops before the first event that is younger than `before`, and
 * before a technical event whose turn has not ended for good. `through` is how
 * far it came, `ended` whether it stopped there rather than at its limits.
 * A delta whose message was never completed is the only copy of its text, and
 * the requests of a turn that the model never answered say why. They are passed
 * over and stay, as does every request that failed or timed out.
 */
export async function listSessionEventsToStore(
  db: Database,
  scope: SessionArchiveScope,
  input: { after: RowPlace; before: Date; scan: number; storedBytes: number },
): Promise<{ due: DueRow[]; through: RowPlace; ended: boolean }> {
  const types = sql`${`{${TECHNICAL_EVENT_TYPES.join(",")}}`}::text[]`;
  return await inChat(db, scope, async (tx) => {
    const [walk] = await rawRows<{
      due: (DueRow & { beforeIt: number })[] | null;
      last: number | null;
      scanned: number;
      stop: number | null;
    }>(
      tx,
      sql`with scanned as materialized (
          select e.sequence, e.type, e.turn_id, e.created_at,
            -- Only for these types: other payloads can be large and are never unpacked.
            case e.type when 'agent.message.delta' then e.payload ->> 'messageId'
              when 'agent.model.request' then e.payload ->> 'phase' end as detail,
            pg_column_size(e.payload)::bigint as size
          from session_events e
          where e.workspace_id = ${scope.workspaceId}::uuid and e.session_id = ${scope.sessionId}::uuid
            and e.sequence > ${Number(input.after)} and ${chatIsLive(scope)}
          order by e.sequence limit ${input.scan}
        ), turns as materialized (
          select t.id from session_turns t
          where t.id in (select turn_id from scanned)
            and t.status in ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit')
        ), stop as (
          select min(e.sequence) as sequence from scanned e
          where e.created_at >= ${input.before.toISOString()}::timestamptz
            or (e.type = any(${types}) and e.turn_id is not null
              and e.turn_id not in (select id from turns))
        ), messages as materialized (
          select distinct c.turn_id, c.payload ->> 'messageId' as message_id
          from session_events c
          where c.workspace_id = ${scope.workspaceId}::uuid and c.session_id = ${scope.sessionId}::uuid
            and c.type = 'agent.message.completed'
            and c.turn_id in (select turn_id from scanned where type = 'agent.message.delta')
        ), answered as materialized (
          select t.turn_id from (
            select distinct turn_id from scanned where type = 'agent.model.request'
          ) t
          where exists (
            select 1 from session_events a
            where a.workspace_id = ${scope.workspaceId}::uuid and a.turn_id = t.turn_id
              and a.session_id = ${scope.sessionId}::uuid
              and (a.type in ('agent.message.completed', 'agent.toolCall.created')
                -- Not the call for the chat's title, nor a compaction.
                or (a.type = 'agent.model.usage'
                  and coalesce(a.payload ->> 'purpose', 'main') = 'main'))
          ) or exists (
            select 1 from session_events a
            where a.workspace_id = ${scope.workspaceId}::uuid and a.turn_id = t.turn_id
              and a.session_id = ${scope.sessionId}::uuid and a.type = 'agent.model.request'
              and a.payload ->> 'phase' in ('first_byte', 'first_event')
          )
        ), due as (
          select e.sequence, e.size,
            sum(e.size) over (order by e.sequence) - e.size as before_it
          from scanned e
          where e.type = any(${types}) and e.turn_id is not null
            and e.sequence < coalesce((select sequence from stop), 2147483647)
            and (e.type <> 'agent.message.delta' or (e.turn_id, e.detail) in
              (select turn_id, message_id from messages where message_id is not null))
            and (e.type <> 'agent.model.request' or (e.detail not in ('failed', 'timed_out')
              and e.turn_id in (select turn_id from answered)))
        )
        select (select sequence from stop) as stop,
          (select max(sequence) from scanned) as last,
          (select count(*)::integer from scanned) as scanned,
          (select json_agg(json_build_object('place', sequence, 'storedBytes', size,
              'beforeIt', before_it) order by sequence) from due) as due`,
    );
    const all = walk?.due ?? [];
    const due = all.filter((event) => Number(event.beforeIt) < input.storedBytes);
    if (due.length < all.length) {
      return { due, through: due.at(-1)!.place, ended: false };
    }
    if (walk?.stop != null) return { due, through: Number(walk.stop) - 1, ended: true };
    return {
      due,
      through: Number(walk?.last ?? input.after),
      ended: Number(walk?.scanned ?? 0) < input.scan,
    };
  });
}

/** The events listed, a few at a time, so that they are never all in memory. */
export async function* readSessionEventsToStore(
  db: Database,
  scope: SessionArchiveScope,
  due: readonly DueRow[],
): AsyncGenerator<StoredSessionEvent> {
  for (const batch of dueBatches(due)) {
    yield* await inChat(db, scope, async (tx) =>
      rawRows<StoredSessionEvent>(
        tx,
        sql`select e.sequence, row_to_json(e)::text as row from session_events e
          where e.workspace_id = ${scope.workspaceId}::uuid and e.session_id = ${scope.sessionId}::uuid
            and e.sequence = any(${`{${batch.join(",")}}`}::integer[])
          order by e.sequence`,
      ),
    );
  }
}
