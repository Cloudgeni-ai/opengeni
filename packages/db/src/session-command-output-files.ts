import { SANDBOX_TERMINAL_HISTORY_ROWS } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { chatFiles, chatIsLive, type DueRow, inChat, type RowPlace } from "./chat-files";
import { type Database, rawRows } from "./database";
import type { SessionArchiveScope } from "./session-archive";
import { sameEventPage, type StoredSessionEvent } from "./session-event-files";

/**
 * Old command output of live chats in object storage (migration 2319,
 * docs/session-storage-lifecycle.md, "Old command output"), by the steps in
 * chat-files.ts. A moved row is deleted: event lists step over it, and
 * `command_read` reads it from its file (session-background-commands/stored-output.ts).
 */

/** What a command read shows of one row; a larger one stays in the database. */
const LARGEST_READABLE_PAYLOAD = 262_144;

export const sessionCommandOutputFiles = chatFiles<StoredSessionEvent>({
  files: "session_command_output_files",
  progress: "session_command_output_storage",
  work: "list_session_command_output_file_work_v1",
  first: "first_sequence",
  last: "last_sequence",
  rows: "events",
  chars: "event_chars",
  prefix: "session-command-output",
  textOf: (event) => event.row,
  countSame: async (tx, scope, page) => {
    const [found] = await rawRows<{ same: number }>(
      tx,
      sql`select count(*)::integer as same from session_events e, ${sameEventPage(scope, page)}`,
    );
    return Number(found?.same ?? 0);
  },
  // The file's commands are written down with the rows' departure, so a reader
  // sees either the rows or where they went.
  takeOut: async (tx, scope, fileId, page) => {
    const [deleted] = await rawRows<{ moved: number }>(
      tx,
      sql`with gone as (
          delete from session_events e using ${sameEventPage(scope, page)}
          returning e.sequence, (e.payload ->> 'commandId')::uuid as command_id
        ), spans as (
          insert into session_command_output_spans as span (command_id, file_id, account_id,
            workspace_id, session_id, first_sequence, last_sequence, events)
          select command_id, ${fileId}::uuid, ${scope.accountId}::uuid, ${scope.workspaceId}::uuid,
            ${scope.sessionId}::uuid, min(sequence), max(sequence), count(*)
          from gone group by command_id
          on conflict (command_id, file_id) do update set
            first_sequence = least(span.first_sequence, excluded.first_sequence),
            last_sequence = greatest(span.last_sequence, excluded.last_sequence),
            events = span.events + excluded.events
        )
        select count(*)::integer as moved from gone`,
    );
    return Number(deleted?.moved ?? 0);
  },
});

/**
 * The command output among the chat's next `scan` rows of it after `after`, in
 * order. The walk stops before the first row that is younger than `before`,
 * whose command has not ended, or that is one of the chat's newest. The
 * terminal reads the newest SANDBOX_TERMINAL_HISTORY_ROWS rows, of command
 * output and its own together, and whether there are more. So that many rows of
 * command output and one more stay, and it gets the same page as before.
 * `through` is how far the walk came, `ended` whether it stopped there rather
 * than at its limits. Rows that no command read can find are passed over and stay.
 * Sizes are added up first, which unpacks nothing; only the rows that fit are read.
 */
export async function listSessionCommandOutputToStore(
  db: Database,
  scope: SessionArchiveScope,
  input: { after: RowPlace; before: Date; scan: number; storedBytes: number },
): Promise<{ due: DueRow[]; through: RowPlace; ended: boolean }> {
  // The type stays a literal, so that the index with only these rows can be used.
  const output = sql`e.workspace_id = ${scope.workspaceId}::uuid
    and e.session_id = ${scope.sessionId}::uuid and e.type = 'sandbox.command.output.delta'`;
  return await inChat(db, scope, async (tx) => {
    const [walk] = await rawRows<{
      due: DueRow[] | null;
      last: number | null;
      complete: boolean;
      stop: number | null;
    }>(
      tx,
      sql`with newest as materialized (
          select e.sequence from session_events e where ${output}
          order by e.sequence desc offset ${SANDBOX_TERMINAL_HISTORY_ROWS} limit 1
        ), walk as materialized (
          select w.sequence, w.size, sum(w.size) over (order by w.sequence) - w.size as before_it
          from (
            select e.sequence, pg_column_size(e.payload)::bigint as size from session_events e
            where ${output} and e.sequence > ${Number(input.after)}
              and e.sequence < (select sequence from newest) and ${chatIsLive(scope)}
            order by e.sequence limit ${input.scan}
          ) w
        ), scanned as materialized (
          select e.sequence, w.size, e.created_at, e.turn_id, e.client_event_id,
            e.payload ->> 'commandId' as command_id, octet_length(e.payload::text) as length
          from walk w join session_events e on e.sequence = w.sequence
          where ${output} and w.before_it < ${input.storedBytes}
        ), commands as materialized (
          select c.id::text as id, c.state in ('exited', 'lost') as ended
          from session_background_commands c
          where c.workspace_id = ${scope.workspaceId}::uuid
            and c.session_id = ${scope.sessionId}::uuid
        ), stop as (
          select min(e.sequence) as sequence from scanned e
          left join commands c on c.id = e.command_id
          where e.created_at >= ${input.before.toISOString()}::timestamptz or not c.ended
        ), due as (
          select e.sequence, e.size from scanned e join commands c on c.id = e.command_id
          where e.sequence < coalesce((select sequence from stop), 2147483647)
            and e.turn_id is null and e.length <= ${LARGEST_READABLE_PAYLOAD}
            and starts_with(e.client_event_id, 'command-output:' || e.command_id || ':')
        )
        select (select sequence from stop) as stop,
          (select max(sequence) from scanned) as last,
          (select count(*) from walk) < ${input.scan}
            and (select count(*) from walk) = (select count(*) from scanned) as complete,
          (select json_agg(json_build_object('place', sequence, 'storedBytes', size)
            order by sequence) from due) as due`,
    );
    const due = walk?.due ?? [];
    if (walk?.stop != null) return { due, through: Number(walk.stop) - 1, ended: true };
    return { due, through: Number(walk?.last ?? input.after), ended: walk?.complete ?? true };
  });
}
