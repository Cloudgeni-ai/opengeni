import { sql } from "drizzle-orm";
import {
  chatFiles,
  chatIsLive,
  type DueRow,
  dueBatches,
  inChat,
  type RowPlace,
  StoredFileMismatchError,
} from "./chat-files";
import { type Database, rawRows } from "./database";
import { nestedErrorRecords } from "./persistence-errors";
import type { SessionArchiveScope } from "./session-archive";

/**
 * Old model history of live chats in object storage (migration 2303,
 * docs/session-storage-lifecycle.md, "Old model history"), by the steps in
 * chat-files.ts. Only large items that the model is no longer sent move. The
 * row stays, names its file in `item_file_id` and keeps what identifies the
 * item. A fork that needs a moved item asks for it back
 * (`sessionForkNeedsFiles`, `putSessionHistoryBack`).
 */

/** Smaller items stay: their rows would hardly shrink. */
const LARGE_ITEM_STORED_BYTES = 2_000;

/** An item's exact text, with the version of the encoding it is stored in. */
export type StoredHistoryItem = { id: string; codec: number | null; item: string };

/** Only the ID finds the rows, as for the answers of code calls. */
const samePage = (scope: SessionArchiveScope, page: readonly StoredHistoryItem[]) => sql`
  json_to_recordset(${JSON.stringify(page)}::json) as stored(id uuid, codec integer, item text)
  where h.id = stored.id and (h.workspace_id = ${scope.workspaceId}::uuid
    and h.session_id = ${scope.sessionId}::uuid and not h.active and h.item_file_id is null
    and h.item_codec_version is not distinct from stored.codec
    and h.item_ordered::text = stored.item) is true`;

/**
 * What stays of a moved item: the fields that readers of old rows look at, and
 * those that the row's `tool_call_id` is derived from (migration 1979).
 */
const REST_OF_ITEM = sql`jsonb_strip_nulls(jsonb_build_object(
  'type', kept.item -> 'type', 'id', kept.item -> 'id', 'role', kept.item -> 'role',
  'name', kept.item -> 'name', 'status', kept.item -> 'status',
  'callId', kept.item -> 'callId', 'call_id', kept.item -> 'call_id',
  'providerData', case when jsonb_typeof(kept.item -> 'providerData') = 'object'
    and kept.item -> 'providerData' ?| array['callId', 'call_id']
    then jsonb_build_object('callId', kept.item #> '{providerData,callId}',
      'call_id', kept.item #> '{providerData,call_id}') end))::json`;

export const sessionHistoryFiles = chatFiles<StoredHistoryItem>({
  files: "session_history_files",
  progress: "session_history_storage",
  work: "list_session_history_file_work_v1",
  first: "first_position",
  last: "last_position",
  rows: "items",
  chars: "item_chars",
  prefix: "session-history",
  rests: true,
  textOf: (item) => item.item,
  countSame: async (tx, scope, page) => {
    const [found] = await rawRows<{ same: number }>(
      tx,
      sql`select count(*)::integer as same from session_history_items h, ${samePage(scope, page)}`,
    );
    return Number(found?.same ?? 0);
  },
  takeOut: async (tx, scope, fileId, page) => {
    const [taken] = await rawRows<{ moved: number }>(
      tx,
      sql`with same as materialized (
          select h.id, h.tool_call_id, h.item_ordered::jsonb as item
          from session_history_items h, ${samePage(scope, page)}
        ), moved as (
          update session_history_items h
          set item_file_id = ${fileId}::uuid, item_ordered = ${REST_OF_ITEM}
          from same kept
          where h.workspace_id = ${scope.workspaceId}::uuid
            and h.session_id = ${scope.sessionId}::uuid and h.id = kept.id
          returning h.tool_call_id is not distinct from kept.tool_call_id as recognized
        )
        select count(*) filter (where recognized)::integer as moved from moved`,
    );
    return Number(taken?.moved ?? 0);
  },
});

/**
 * The large old items among the next `scan` rows after `after`, in order. The
 * walk stops before the first item that the model is still sent, that is
 * younger than `before`, or whose turn has not ended for good before then. A
 * failed turn may be retried, so its items stay; so do developer messages,
 * which show what the chat was last told, and rows without a turn, which a fork
 * copied. A chat whose live history starts with a provider's own compaction may
 * need everything since the last /clear again, so nothing in it is due.
 */
export async function listSessionHistoryToStore(
  db: Database,
  scope: SessionArchiveScope,
  input: { after: RowPlace; before: Date; scan: number; storedBytes: number },
): Promise<{ due: DueRow[]; through: RowPlace; ended: boolean }> {
  const before = sql`${input.before.toISOString()}::timestamptz`;
  return await inChat(db, scope, async (tx) => {
    const [walk] = await rawRows<{
      due: DueRow[] | null;
      last: string | null;
      scanned: number;
      stop: boolean;
      cut: boolean;
    }>(
      tx,
      sql`with scanned as materialized (
          select h.id, h.position, h.active, h.turn_id, h.created_at, h.item_file_id,
            pg_column_size(h.item_ordered)::bigint as size
          from session_history_items h
          where h.workspace_id = ${scope.workspaceId}::uuid and h.session_id = ${scope.sessionId}::uuid
            and h.position > ${String(input.after)}::numeric and ${chatIsLive(scope)}
            and not exists (select 1 from session_history_items a
              where a.workspace_id = ${scope.workspaceId}::uuid
                and a.session_id = ${scope.sessionId}::uuid and a.active
                and a.item_ordered ->> 'type' = 'compaction')
          order by h.position limit ${input.scan}
        ), turns as materialized (
          select t.id, t.status from session_turns t
          where t.id in (select turn_id from scanned)
            and t.status in ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit')
            and t.finished_at < ${before}
        ), stop as (
          select min(h.position) as position from scanned h
          where h.active or h.created_at >= ${before}
            or (h.turn_id is not null and h.turn_id not in (select id from turns))
        ), large as (
          select h.id, h.position, h.size,
            sum(h.size) over (order by h.position) - h.size as before_it
          from scanned h
          where h.size > ${LARGE_ITEM_STORED_BYTES} and h.item_file_id is null
            and h.position < coalesce((select position from stop), 'Infinity'::numeric)
            and h.turn_id in (select id from turns where status <> 'failed')
        ), taken as materialized (
          select id, position, size from large where before_it < ${input.storedBytes}
        ), cut as (
          select (select count(*) from taken) < (select count(*) from large) as here
        )
        select (select here from cut) as cut,
          (select position from stop) is not null as stop,
          (select count(*)::integer from scanned) as scanned,
          (case when (select here from cut) then (select max(position) from taken)
            else (select max(position) from scanned
              where position < coalesce((select position from stop), 'Infinity'::numeric))
            end)::text as last,
          (select json_agg(json_build_object('place', taken.position::text,
              'storedBytes', taken.size) order by taken.position)
            from taken join session_history_items h
              on h.workspace_id = ${scope.workspaceId}::uuid
              and h.session_id = ${scope.sessionId}::uuid and h.id = taken.id
            where (h.item_ordered ->> 'role') is distinct from 'developer') as due`,
    );
    return {
      due: walk?.due ?? [],
      through: walk?.last ?? input.after,
      ended: !walk?.cut && (walk?.stop === true || Number(walk?.scanned ?? 0) < input.scan),
    };
  });
}

/** The items listed, a few at a time, so that they are never all in memory. */
export async function* readSessionHistoryToStore(
  db: Database,
  scope: SessionArchiveScope,
  due: readonly DueRow[],
): AsyncGenerator<StoredHistoryItem> {
  for (const batch of dueBatches(due)) {
    yield* await inChat(db, scope, async (tx) =>
      rawRows<StoredHistoryItem>(
        tx,
        sql`select h.id::text as id, h.item_codec_version as codec, h.item_ordered::text as item
          from session_history_items h
          where h.workspace_id = ${scope.workspaceId}::uuid and h.session_id = ${scope.sessionId}::uuid
            and h.position = any(${`{${batch.join(",")}}`}::numeric[])
          order by h.position`,
      ),
    );
  }
}

/** The database's clock, as exact text. */
export async function databaseTime(db: Database): Promise<string> {
  const [now] = await rawRows<{ now: string }>(db, sql`select clock_timestamp()::text as now`);
  return now!.now;
}

/** Whether a fork had moved items put back since then. Ask after listing the files. */
export async function sessionHistoryPutBackSince(
  db: Database,
  scope: SessionArchiveScope,
  since: string,
): Promise<boolean> {
  return await inChat(db, scope, async (tx) => {
    const rows = await rawRows(
      tx,
      sql`select 1 from session_history_storage
        where workspace_id = ${scope.workspaceId}::uuid and session_id = ${scope.sessionId}::uuid
          and put_back_at >= ${since}::timestamptz`,
    );
    return rows.length > 0;
  });
}

/** The files whose items a refused fork needs back in the database, or null. */
export function sessionForkNeedsFiles(error: unknown): Set<string> | null {
  for (const current of nestedErrorRecords(error)) {
    if (current.code !== "OGF04") continue;
    const detail = current.detail ?? current.detailMessage;
    if (typeof detail === "string") return new Set(detail.split(","));
  }
  return null;
}

/**
 * Put a moved file's items back in their rows, in one transaction. The file
 * stays: once the items have been back as long as new ones wait, a pass compares
 * it with the rows and moves them out again.
 * False when it was already done, or the file is gone or was scrubbed in the
 * meantime.
 */
export async function putSessionHistoryBack(
  db: Database,
  scope: SessionArchiveScope,
  file: { id: string; objectKey: string; rows: number },
  pages: AsyncIterable<readonly StoredHistoryItem[]>,
): Promise<boolean> {
  return await inChat(db, scope, async (tx) => {
    // Holds up a secret scrub that is about to list the files, and tells one
    // that has already changed the rows (`sessionHistoryPutBackSince`).
    await tx.execute(sql`insert into session_history_storage
        (session_id, account_id, workspace_id, put_back_at)
      values (${scope.sessionId}::uuid, ${scope.accountId}::uuid, ${scope.workspaceId}::uuid,
        clock_timestamp())
      on conflict (session_id) do update set put_back_at = excluded.put_back_at`);
    const current = await rawRows(
      tx,
      sql`select id from session_history_files
        where workspace_id = ${scope.workspaceId}::uuid and session_id = ${scope.sessionId}::uuid
          and id = ${file.id}::uuid and object_key = ${file.objectKey} and moved_at is not null
        for update`,
    );
    if (current.length === 0) return false;
    let rows = 0;
    let restored = 0;
    for await (const page of pages) {
      rows += page.length;
      const [back] = await rawRows<{ restored: number }>(
        tx,
        sql`with back as (
            update session_history_items h
            set item_ordered = stored.item::json, item_codec_version = stored.codec,
              item_file_id = null
            from json_to_recordset(${JSON.stringify(page)}::json)
              as stored(id uuid, codec integer, item text)
            where h.workspace_id = ${scope.workspaceId}::uuid
              and h.session_id = ${scope.sessionId}::uuid and h.id = stored.id
              and h.item_file_id = ${file.id}::uuid
            returning 1
          ) select count(*)::integer as restored from back`,
      );
      restored += Number(back?.restored ?? 0);
    }
    const different = Math.max(rows, file.rows) - restored;
    if (different !== 0) throw new StoredFileMismatchError(different);
    await tx.execute(sql`update session_history_files
      set moved_at = null, put_back_at = clock_timestamp()
      where workspace_id = ${scope.workspaceId}::uuid and id = ${file.id}::uuid`);
    return true;
  });
}
