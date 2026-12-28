import { type Database, rawRows, withRlsContext } from "./database";
import { sql } from "drizzle-orm";
import type { SessionArchiveScope } from "./session-archive";

/**
 * Old technical events of live chats in object storage (migration 2302,
 * docs/session-storage-lifecycle.md, "Old technical events").
 *
 * The worker walks a chat's events in order, writes the technical ones to
 * files, reads each file back and compares every event with its row
 * (`linkSessionEventFile`). Only a later step, which reads the file from
 * storage and compares once more in the same transaction, deletes the rows
 * (`moveSessionEventFile`). Readers already step over such gaps, since an
 * archived chat loses the same events. The files belong to the chat, not to its
 * archive: archiving and restoring leave them where they are.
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

const LIST_WORK =
  "opengeni_private.list_session_event_file_work_v1(timestamptz, boolean, uuid[], integer)";

const STORED_BYTES_PER_READ = 256 * 1024;

/** An event's whole row, as the exact text PostgreSQL gives for it. */
export type StoredSessionEvent = { sequence: number; row: string };
export type SessionEventSize = { sequence: number; storedBytes: number };

export type SessionEventFile = {
  id: string;
  objectKey: string;
  firstSequence: number;
  events: number;
  bytes: number;
  sha256: string;
  movedAt: Date | null;
};

/** The file and the rows don't hold the same events, so nothing was changed. */
export class SessionEventFileMismatchError extends Error {
  readonly code = "session_event_file_mismatch";

  constructor(readonly events: number) {
    super(`${events} stored event(s) differ from their rows`);
    this.name = "SessionEventFileMismatchError";
  }
}

/** A row's text names its times in the connection's time zone, so every read uses the same. */
async function inChat<T>(
  db: Database,
  scope: SessionArchiveScope,
  body: (tx: Database) => Promise<T>,
): Promise<T> {
  return await withRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (tx) => {
      await tx.execute(sql`select set_config('TimeZone', 'UTC', true)`);
      return await body(tx);
    },
  );
}

const own = (scope: SessionArchiveScope) =>
  sql`workspace_id = ${scope.workspaceId}::uuid and session_id = ${scope.sessionId}::uuid`;

const chatIsLive = (scope: SessionArchiveScope) => sql`exists (
  select 1 from sessions s where s.workspace_id = ${scope.workspaceId}::uuid
    and s.id = ${scope.sessionId}::uuid and s.content_archive_state is null)`;

/** False until the runtime may call the list (2302 withholds it). */
export async function sessionEventFileWorkAvailable(db: Database): Promise<boolean> {
  const [routine] = await rawRows<{ granted: boolean | null }>(
    db,
    sql`select has_function_privilege(to_regprocedure(${LIST_WORK})::oid, 'EXECUTE') as granted`,
  );
  return routine?.granted === true;
}

/**
 * Chats that are due a look (none when `before` is null), compared files to
 * move, or files that were never finished. Chats in `skip` are left out.
 */
export async function listSessionEventFileWork(
  db: Database,
  input: { before: Date | null; move: boolean; skip: Iterable<string>; limit: number },
): Promise<SessionArchiveScope[]> {
  return await rawRows<SessionArchiveScope>(
    db,
    sql`select account_id as "accountId", workspace_id as "workspaceId", session_id as "sessionId"
      from opengeni_private.list_session_event_file_work_v1(
        ${input.before?.toISOString() ?? null}::timestamptz, ${input.move},
        ${`{${[...input.skip].join(",")}}`}::uuid[], ${input.limit})`,
  );
}

/** How far the chat has been stored; starts at 0. */
export async function readSessionEventsStoredThrough(
  db: Database,
  scope: SessionArchiveScope,
): Promise<number> {
  return await inChat(db, scope, async (tx) => {
    await tx.execute(sql`insert into session_event_storage (session_id, account_id, workspace_id)
      values (${scope.sessionId}::uuid, ${scope.accountId}::uuid, ${scope.workspaceId}::uuid)
      on conflict (session_id) do nothing`);
    const [row] = await rawRows<{ through: number }>(
      tx,
      sql`select stored_through as through from session_event_storage where ${own(scope)}`,
    );
    return Number(row?.through ?? 0);
  });
}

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
  input: { after: number; before: Date; scan: number; storedBytes: number },
): Promise<{ due: SessionEventSize[]; through: number; ended: boolean }> {
  const types = sql`${`{${TECHNICAL_EVENT_TYPES.join(",")}}`}::text[]`;
  return await inChat(db, scope, async (tx) => {
    const [walk] = await rawRows<{
      due: SessionEventSize[] | null;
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
            and e.sequence > ${input.after} and ${chatIsLive(scope)}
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
          (select json_agg(json_build_object('sequence', sequence, 'storedBytes', size,
              'beforeIt', before_it) order by sequence) from due) as due`,
    );
    const all = (walk?.due ?? []) as (SessionEventSize & { beforeIt: number })[];
    const due = all.filter((event) => Number(event.beforeIt) < input.storedBytes);
    if (due.length < all.length) {
      return { due, through: due.at(-1)!.sequence, ended: false };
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
  due: readonly SessionEventSize[],
): AsyncGenerator<StoredSessionEvent> {
  for (let next = 0; next < due.length;) {
    const sequences: number[] = [];
    let stored = 0;
    do {
      sequences.push(due[next]!.sequence);
      stored += due[next]!.storedBytes;
      next += 1;
    } while (
      next < due.length &&
      sequences.length < 1_000 &&
      stored + due[next]!.storedBytes <= STORED_BYTES_PER_READ
    );
    yield* await inChat(db, scope, async (tx) =>
      rawRows<StoredSessionEvent>(
        tx,
        sql`select e.sequence, row_to_json(e)::text as row from session_events e
          where e.workspace_id = ${scope.workspaceId}::uuid and e.session_id = ${scope.sessionId}::uuid
            and e.sequence = any(${`{${sequences.join(",")}}`}::integer[])
          order by e.sequence`,
      ),
    );
  }
}

/** A published key is never overwritten; a secret scrub writes under a new one. */
export function sessionEventFileObjectKey(scope: SessionArchiveScope, objectId: string): string {
  return `session-events/${scope.workspaceId}/${scope.sessionId}/${objectId}.jsonl.zst`;
}

/** Name the object before it is written, so one that is never linked is deleted too. */
export async function beginSessionEventFile(
  db: Database,
  scope: SessionArchiveScope,
  input: { id: string; firstSequence: number; lastSequence: number },
): Promise<{ objectKey: string }> {
  const objectKey = sessionEventFileObjectKey(scope, input.id);
  await inChat(db, scope, async (tx) => {
    await tx.execute(sql`insert into session_event_files
      (id, account_id, workspace_id, session_id, object_key, first_sequence, last_sequence)
      values (${input.id}::uuid, ${scope.accountId}::uuid, ${scope.workspaceId}::uuid,
        ${scope.sessionId}::uuid, ${objectKey}, ${input.firstSequence}, ${input.lastSequence})`);
  });
  return { objectKey };
}

/** The rows of session_events that are exactly the page's. */
const samePage = (scope: SessionArchiveScope, page: readonly StoredSessionEvent[]) => sql`
  json_to_recordset(${JSON.stringify(page)}::json) as stored(sequence integer, "row" text)
  where e.workspace_id = ${scope.workspaceId}::uuid and e.session_id = ${scope.sessionId}::uuid
    and e.sequence = stored.sequence and row_to_json(e)::text = stored."row"`;

/**
 * Record a written file, after comparing what storage gave back with every row,
 * and that the chat is stored through `through`. One difference and nothing is
 * recorded.
 */
export async function linkSessionEventFile(
  db: Database,
  scope: SessionArchiveScope,
  file: { id: string; bytes: number; sha256: string },
  range: { after: number; through: number; events: number },
  pages: AsyncIterable<readonly StoredSessionEvent[]>,
): Promise<{ events: number; eventChars: number }> {
  return await inChat(db, scope, async (tx) => {
    // A secret scrub lists the files under the same lock, after it has changed
    // the rows. So it sees this file, or this compares with the changed rows.
    await tx.execute(sql`select 1 from session_event_storage where ${own(scope)} for update`);
    let events = 0;
    let same = 0;
    let eventChars = 0;
    for await (const page of pages) {
      events += page.length;
      for (const { row } of page) eventChars += row.length;
      const [found] = await rawRows<{ same: number }>(
        tx,
        sql`select count(*)::integer as same from session_events e, ${samePage(scope, page)}`,
      );
      same += Number(found?.same ?? 0);
    }
    const different = Math.max(events, range.events) - same;
    if (different !== 0) throw new SessionEventFileMismatchError(different);
    if (!(await setStoredThrough(tx, scope, range))) {
      throw new Error("another pass stored the same events");
    }
    const linked = await rawRows(
      tx,
      sql`update session_event_files set bytes = ${file.bytes}, sha256 = ${file.sha256},
          events = ${events}, event_chars = ${eventChars}, compared_at = clock_timestamp()
        where ${own(scope)} and id = ${file.id}::uuid and compared_at is null and ${chatIsLive(scope)}
        returning id`,
    );
    if (linked.length !== 1) throw new Error("session event file was removed while it was written");
    return { events, eventChars };
  });
}

async function setStoredThrough(
  tx: Database,
  scope: SessionArchiveScope,
  range: { after: number; through: number },
): Promise<boolean> {
  const rows = await rawRows(
    tx,
    sql`update session_event_storage set stored_through = ${range.through}
      where ${own(scope)} and stored_through = ${range.after} returning session_id`,
  );
  return rows.length === 1;
}

/** Pass over events that all stay. */
export async function passOverSessionEvents(
  db: Database,
  scope: SessionArchiveScope,
  range: { after: number; through: number },
): Promise<boolean> {
  return await inChat(db, scope, async (tx) => await setStoredThrough(tx, scope, range));
}

/** Nothing more to store in this chat for now. */
export async function postponeSessionEventStorage(
  db: Database,
  scope: SessionArchiveScope,
  checkAfter: Date,
): Promise<void> {
  await inChat(db, scope, async (tx) => {
    await tx.execute(sql`update session_event_storage
      set check_after = ${checkAfter.toISOString()}::timestamptz where ${own(scope)}`);
  });
}

/**
 * A chat's compared files, oldest events first. Waits for a file that is being
 * linked, so that one is listed too.
 */
export async function listSessionEventFiles(
  db: Database,
  scope: SessionArchiveScope,
): Promise<SessionEventFile[]> {
  const rows = await inChat(db, scope, async (tx) => {
    // On its own: a statement doesn't see what was committed while it waited.
    await tx.execute(sql`select 1 from session_event_storage where ${own(scope)} for share`);
    return await rawRows<Omit<SessionEventFile, "movedAt"> & { movedAt: Date | string | null }>(
      tx,
      sql`select id::text as id, object_key as "objectKey", first_sequence as "firstSequence",
          events, bytes::float8 as bytes, sha256, moved_at as "movedAt"
        from session_event_files where ${own(scope)} and compared_at is not null
        order by first_sequence, id`,
    );
  });
  return rows.map((row) => ({ ...row, movedAt: row.movedAt ? new Date(row.movedAt) : null }));
}

/**
 * Delete the rows of a compared file. `pages` is the file as storage gives it
 * now; every row is compared with it once more by the statement that deletes
 * it. One difference and no row goes.
 */
export async function moveSessionEventFile(
  db: Database,
  scope: SessionArchiveScope,
  file: Pick<SessionEventFile, "id" | "objectKey" | "events">,
  pages: AsyncIterable<readonly StoredSessionEvent[]>,
): Promise<number> {
  return await inChat(db, scope, async (tx) => {
    // A secret scrub that replaced the object in the meantime wins.
    const current = await rawRows(
      tx,
      sql`select id from session_event_files where ${own(scope)} and id = ${file.id}::uuid
        and object_key = ${file.objectKey} and compared_at is not null and moved_at is null
        and ${chatIsLive(scope)} for update`,
    );
    if (current.length === 0) return 0;
    let events = 0;
    let moved = 0;
    for await (const page of pages) {
      events += page.length;
      const [deleted] = await rawRows<{ moved: number }>(
        tx,
        sql`with gone as (delete from session_events e using ${samePage(scope, page)} returning 1)
          select count(*)::integer as moved from gone`,
      );
      moved += Number(deleted?.moved ?? 0);
    }
    const different = Math.max(events, file.events) - moved;
    if (different !== 0) throw new SessionEventFileMismatchError(different);
    await tx.execute(sql`update session_event_files set moved_at = clock_timestamp()
      where ${own(scope)} and id = ${file.id}::uuid`);
    return moved;
  });
}

/**
 * Forget a file that was never linked. True when nothing refers to its object
 * any more, also because the chat was deleted.
 */
export async function discardSessionEventFile(
  db: Database,
  scope: SessionArchiveScope,
  fileId: string,
): Promise<boolean> {
  return await inChat(db, scope, async (tx) => {
    await tx.execute(sql`delete from session_event_files
      where ${own(scope)} and id = ${fileId}::uuid and compared_at is null`);
    const left = await rawRows(
      tx,
      sql`select id from session_event_files where ${own(scope)} and id = ${fileId}::uuid`,
    );
    return left.length === 0;
  });
}

/**
 * Forget every file from this one on whose rows are still there, and store
 * those events again later. Files are moved in order, so no later one has moved.
 */
export async function storeSessionEventsAgain(
  db: Database,
  scope: SessionArchiveScope,
  file: Pick<SessionEventFile, "id" | "firstSequence">,
): Promise<void> {
  await inChat(db, scope, async (tx) => {
    const removed = await rawRows(
      tx,
      sql`delete from session_event_files f where ${own(scope)} and f.moved_at is null
        and f.first_sequence >= ${file.firstSequence}
        and not exists (select 1 from session_event_files later
          where later.session_id = f.session_id and later.moved_at is not null
            and later.first_sequence > ${file.firstSequence})
        returning f.id`,
    );
    if (removed.length === 0) return;
    await tx.execute(sql`update session_event_storage
      set stored_through = least(stored_through, ${file.firstSequence - 1}),
        check_after = clock_timestamp()
      where ${own(scope)}`);
  });
}

/** Remove files whose writer never finished. Their rows are untouched. */
export async function removeUnfinishedSessionEventFiles(
  db: Database,
  scope: SessionArchiveScope,
  unfinishedSeconds: number,
): Promise<number> {
  return await inChat(db, scope, async (tx) => {
    const removed = await rawRows(
      tx,
      sql`delete from session_event_files where ${own(scope)} and compared_at is null
        and created_at < clock_timestamp() - make_interval(secs => ${unfinishedSeconds})
        returning id`,
    );
    return removed.length;
  });
}

/** Point a file's row at its scrubbed object. False when it changed in the meantime. */
export async function replaceSessionEventObject(
  db: Database,
  scope: SessionArchiveScope,
  file: Pick<SessionEventFile, "id" | "objectKey">,
  next: { objectKey: string; bytes: number; sha256: string },
): Promise<boolean> {
  return await inChat(db, scope, async (tx) => {
    const rows = await rawRows(
      tx,
      sql`update session_event_files set object_key = ${next.objectKey}, bytes = ${next.bytes},
          sha256 = ${next.sha256}
        where ${own(scope)} and id = ${file.id}::uuid and object_key = ${file.objectKey}
        returning id`,
    );
    return rows.length === 1;
  });
}
