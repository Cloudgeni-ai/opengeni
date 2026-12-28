import { and, eq, sql } from "drizzle-orm";
import { setDecisionCardsArchivedInTransaction } from "../decision-cards/write";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  withRlsContext,
  withSessionActivityRlsContext,
  withWorkspaceSessionActivityRls,
} from "../database";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { SESSION_ARCHIVE_PURGE_TABLES, type SessionArchivePurgeTable } from "./export";
import type {
  SessionArchiveManifest,
  SessionArchiveObject,
  SessionArchiveScope,
} from "./lifecycle";

/**
 * The purged tables a restore puts back, in an order that satisfies their
 * foreign keys (the reverse of the purge order). Purged timeline events
 * (streamed fragments, request telemetry, startup timings, update
 * bookkeeping) are not put back: events can only be appended in sequence,
 * and nothing a chat needs to continue reads them.
 */
export const SESSION_ARCHIVE_RESTORE_TABLES = [...SESSION_ARCHIVE_PURGE_TABLES]
  .reverse()
  .filter(
    (table): table is Exclude<SessionArchivePurgeTable, "session_events"> =>
      table !== "session_events",
  );

export type SessionArchiveRestoreTable = (typeof SESSION_ARCHIVE_RESTORE_TABLES)[number];

/** A stored chat waiting to be restored: where its bundle is and what it must hash to. */
export type PendingSessionContentRestore = {
  bundle: SessionArchiveObject;
  sha256: string;
};

/** The stored bundle of a chat whose restore was requested, or null when there is none to do. */
export async function readPendingSessionContentRestore(
  db: Database,
  scope: SessionArchiveScope,
): Promise<PendingSessionContentRestore | null> {
  const [row] = await withRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scoped) =>
      await scoped
        .select({
          state: schema.sessions.contentArchiveState,
          manifest: schema.sessions.contentArchive,
          requestedAt: schema.sessions.contentRestoreRequestedAt,
        })
        .from(schema.sessions)
        .where(
          and(
            eq(schema.sessions.workspaceId, scope.workspaceId),
            eq(schema.sessions.id, scope.sessionId),
          ),
        )
        .limit(1),
  );
  if (!row || row.state !== "archived" || row.requestedAt === null) return null;
  const manifest = row.manifest as Partial<SessionArchiveManifest> | null;
  const bundle = manifest?.bundle;
  if (
    !bundle ||
    typeof bundle.key !== "string" ||
    typeof bundle.sha256 !== "string" ||
    typeof bundle.bytes !== "number" ||
    typeof manifest?.sha256 !== "string"
  ) {
    throw new Error("session archive manifest has no bundle to restore from");
  }
  return {
    bundle: { key: bundle.key, bytes: bundle.bytes, sha256: bundle.sha256 },
    sha256: manifest.sha256,
  };
}

/** Rows per insert statement, and the JSON text one statement carries at most. */
const RESTORE_BATCH_ROWS = 500;

const RESTORE_BATCH_CHARS = 8 * 1024 * 1024;

export type RestoreArchivedSessionContentResult =
  | { status: "restored"; rows: Record<SessionArchiveRestoreTable, number> }
  /** Nothing to restore: not stored, or no restore requested (done already). */
  | { status: "not_pending" }
  /** The stored manifest changed (a secret scrub swapped it); read it again. */
  | { status: "manifest_changed" };

/**
 * Put a stored chat's content back from its verified bundle and make it live
 * again, in one transaction: either every purged row is back and the chat is
 * live, or nothing changed. `rows(table)` yields the bundle's exact row JSON
 * for one table; rows still in the database are kept as they are. The chat's
 * stored objects are queued with a database recovery window, and a later
 * Archive stores it again under new keys.
 */
export async function restoreArchivedSessionContent(
  db: Database,
  scope: SessionArchiveScope,
  input: {
    /** The manifest digest the bundle was verified against. */
    sha256: string;
    rows: (table: SessionArchiveRestoreTable) => AsyncIterable<string>;
  },
): Promise<RestoreArchivedSessionContentResult> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scoped) =>
      await scoped.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockSessionEventWriteRows(tx, {
          rowProjection: "event",
          workspaceId: scope.workspaceId,
          controlLock: "share",
          sessionIds: [scope.sessionId],
        });
        const [row] = await tx
          .select({
            state: schema.sessions.contentArchiveState,
            manifest: schema.sessions.contentArchive,
            requestedAt: schema.sessions.contentRestoreRequestedAt,
          })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, scope.workspaceId),
              eq(schema.sessions.id, scope.sessionId),
            ),
          )
          .for("update")
          .limit(1);
        if (!row || row.state !== "archived" || row.requestedAt === null) {
          return { status: "not_pending" as const };
        }
        if ((row.manifest as { sha256?: unknown } | null)?.sha256 !== input.sha256) {
          return { status: "manifest_changed" as const };
        }
        // Marks this transaction as the restore of this one chat: the session
        // guard lets exactly this write leave the archived state.
        await tx.execute(
          sql`select set_config('opengeni.session_content_restore', ${scope.sessionId}, true)`,
        );
        await tx
          .update(schema.sessions)
          .set({
            contentArchiveState: null,
            contentArchiveStartedAt: null,
            contentArchivedAt: null,
            contentArchive: null,
            contentArchivePurgedAt: null,
            archivedAt: null,
            archiveRequestedBy: null,
            // From now on it marks the restore, which counts as activity.
            contentRestoreRequestedAt: sql`now()`,
          })
          .where(
            and(
              eq(schema.sessions.workspaceId, scope.workspaceId),
              eq(schema.sessions.id, scope.sessionId),
            ),
          );
        await tx.execute(sql`select set_config('opengeni.session_content_restore', '', true)`);
        const counts = {} as Record<SessionArchiveRestoreTable, number>;
        for (const table of SESSION_ARCHIVE_RESTORE_TABLES) {
          counts[table] = await restoreTableRows(tx, scope, table, input.rows(table));
        }
        await copyRestoredUpdateAuthority(tx, scope);
        await setDecisionCardsArchivedInTransaction(tx, {
          workspaceId: scope.workspaceId,
          sessionIds: [scope.sessionId],
          archived: false,
        });
        return { status: "restored" as const, rows: counts };
      }),
  );
}

/**
 * A restored inbox update is inserted again, so it carries accepted
 * subscription authority like a new one: the purge deleted its compatibility
 * record with it (the record cascades), and the deferred check refuses the
 * commit until the record is copied again from the update's source, as when
 * the update was first accepted (the same copy
 * copySubscriptionAuthorityCompatInTransaction makes). The record is derived
 * from the source as it is now, never read from the bundle, so it grants no
 * more than a newly accepted update would get. Only rows this transaction
 * inserted; rows still in the database kept theirs. One statement for every
 * restored update and provider, so a large chat costs no extra round trips.
 */
async function copyRestoredUpdateAuthority(
  tx: Database,
  scope: SessionArchiveScope,
): Promise<void> {
  await rawRows(
    tx,
    sql`select opengeni_private.copy_subscription_authority_compat(
          listed.provider, 'session_system_update', carrier.workspace_id, carrier.id, null::bigint
        ) as copied
      from session_system_updates carrier
      cross join unnest(opengeni_private.subscription_authority_compat_providers()) listed(provider)
      where carrier.workspace_id = ${scope.workspaceId}::uuid
        and carrier.session_id = ${scope.sessionId}::uuid
        and carrier.authority_inserted_at = pg_catalog.transaction_timestamp()`,
  );
}

/** Insert one table's bundle rows in bounded statements; returns how many were missing. */
async function restoreTableRows(
  tx: Database,
  scope: SessionArchiveScope,
  table: SessionArchiveRestoreTable,
  rows: AsyncIterable<string>,
): Promise<number> {
  let columns: RestorableColumns | null = null;
  let batch: string[] = [];
  let chars = 0;
  let inserted = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    columns ??= await restorableColumns(tx, table, batch[0]!);
    inserted += await insertRestoredRows(tx, scope, table, columns, batch);
    batch = [];
    chars = 0;
  };
  for await (const row of rows) {
    if (batch.length > 0 && chars + row.length > RESTORE_BATCH_CHARS) await flush();
    batch.push(row);
    chars += row.length;
    if (batch.length >= RESTORE_BATCH_ROWS) await flush();
  }
  await flush();
  return inserted;
}

/**
 * The columns to restore: the table's own writable columns that the bundle
 * carries. A column added after the bundle was written takes its default,
 * one dropped since is ignored, and generated columns are computed again.
 * The file a code call's answer was in is never restored: the bundle holds the
 * answer itself.
 * Also the table's primary key, which every bundle row must carry.
 */
async function restorableColumns(
  tx: Database,
  table: SessionArchiveRestoreTable,
  sampleRow: string,
): Promise<RestorableColumns> {
  const rows = await rawRows<{ name: string; key: boolean; carried: boolean }>(
    tx,
    sql`select a.attname as name, coalesce(a.attnum = any(pk.indkey), false) as key,
        a.attname in (select json_object_keys(${sampleRow}::json)) as carried
      from pg_catalog.pg_attribute a
      left join pg_catalog.pg_index pk on pk.indrelid = a.attrelid and pk.indisprimary
      where a.attrelid = to_regclass(${table})
        and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
      order by a.attnum`,
  );
  const names = rows
    .filter((row) => row.carried && row.name !== "result_file_id")
    .map((row) => row.name);
  if (!names.includes("workspace_id") || !names.includes("session_id")) {
    throw new Error(`session archive restore: ${table} rows carry no session scope`);
  }
  const key = rows.filter((row) => row.key).map((row) => row.name);
  if (key.length === 0 || rows.some((row) => row.key && !row.carried)) {
    throw new Error(`session archive restore: ${table} rows do not carry its primary key`);
  }
  return { names, key };
}

type RestorableColumns = { names: string[]; key: string[] };

/**
 * Insert the bundle rows that are not in the database. A row the purge kept
 * (scheduled-occurrence evidence and the history it delivered) is never
 * offered to the insert again: BEFORE INSERT triggers run before ON CONFLICT
 * is checked, so offering it would run the table's acceptance fences on a row
 * that was accepted long ago, and they refuse it (an occurrence's run is no
 * longer queued). Rows that were purged are inserted as new and pass every
 * fence like any other insert.
 */
async function insertRestoredRows(
  tx: Database,
  scope: SessionArchiveScope,
  table: SessionArchiveRestoreTable,
  columns: RestorableColumns,
  rows: string[],
): Promise<number> {
  const list = sql.join(
    columns.names.map((column) => sql.identifier(column)),
    sql`, `,
  );
  const own = sql`workspace_id = ${scope.workspaceId}::uuid and session_id = ${scope.sessionId}::uuid`;
  const kept = sql.join(
    columns.key.map(
      (column) => sql`kept.${sql.identifier(column)} = input.${sql.identifier(column)}`,
    ),
    sql` and `,
  );
  const [result] = await rawRows<{ total: number; own: number; inserted: number }>(
    tx,
    sql`with input as materialized (
        select ${list} from json_populate_recordset(null::${sql.identifier(table)}, ${`[${rows.join(",")}]`}::json)
      ), inserted as (
        insert into ${sql.identifier(table)} (${list})
        select ${list} from input where ${own}
          and not exists (select 1 from ${sql.identifier(table)} kept where ${kept})
        on conflict do nothing
        returning 1
      )
      select (select count(*) from input)::int as total,
        (select count(*) from input where ${own})::int as own,
        (select count(*) from inserted)::int as inserted`,
  );
  if (!result || result.total !== rows.length || result.own !== rows.length) {
    throw new Error(`session archive restore: ${table} bundle rows belong to another session`);
  }
  return result.inserted;
}

/**
 * A chat and its sub-chats (at any depth) with their archive state, for the
 * step after the undo window and for the archive pass. It follows parent
 * links from the given chat, so it also works for a sub-chat that was
 * archived on its own (for example under a chat that is stored already).
 */
export async function readSessionArchiveTree(
  db: Database,
  scope: { workspaceId: string; sessionId: string },
): Promise<
  Array<{
    id: string;
    archivedAt: Date | null;
    archiveRequestedBy: string | null;
    contentArchiveState: "archiving" | "archived" | null;
    /** Set on a stored chat waiting to be restored (and on a restored one). */
    contentRestoreRequestedAt: Date | null;
  }>
> {
  const rows = await withWorkspaceSessionActivityRls(db, scope.workspaceId, async (scoped) =>
    rawRows<{
      id: string;
      archived_at: Date | string | null;
      archive_requested_by: string | null;
      content_archive_state: "archiving" | "archived" | null;
      content_restore_requested_at: Date | string | null;
    }>(
      scoped as unknown as Database,
      sql`with recursive tree(id) as (
          select id from sessions
          where workspace_id = ${scope.workspaceId}::uuid and id = ${scope.sessionId}::uuid
          union
          select child.id from sessions child join tree on child.parent_session_id = tree.id
          where child.workspace_id = ${scope.workspaceId}::uuid
        )
        select session.id, session.archived_at, session.archive_requested_by,
          session.content_archive_state, session.content_restore_requested_at
        from sessions session join tree on tree.id = session.id
        where session.workspace_id = ${scope.workspaceId}::uuid`,
    ),
  );
  return rows.map((row) => ({
    id: row.id,
    archivedAt: row.archived_at === null ? null : new Date(row.archived_at),
    archiveRequestedBy: row.archive_requested_by,
    contentArchiveState: row.content_archive_state,
    contentRestoreRequestedAt:
      row.content_restore_requested_at === null ? null : new Date(row.content_restore_requested_at),
  }));
}

/**
 * Whether any of these not-yet-stored chats still holds input it would act on
 * in a later turn: an undelivered update, an unanswered question or an input
 * wait. An archived chat never runs again, so this input keeps it from being
 * stored until its work is cancelled, which settles all three.
 */
export async function archivedSessionsHavePendingInput(
  db: Database,
  scope: { workspaceId: string; sessionIds: string[] },
): Promise<boolean> {
  if (scope.sessionIds.length === 0) return false;
  const ids = sql.join(
    scope.sessionIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const [row] = await withWorkspaceSessionActivityRls(db, scope.workspaceId, async (scoped) =>
    rawRows<{ pending: boolean }>(
      scoped as unknown as Database,
      sql`select (
          exists (select 1 from sessions
            where workspace_id = ${scope.workspaceId}::uuid and id in (${ids})
              and input_wait_until is not null)
          or exists (select 1 from session_system_updates
            where workspace_id = ${scope.workspaceId}::uuid and session_id in (${ids})
              and state = 'pending')
          or exists (select 1 from session_human_input_requests
            where workspace_id = ${scope.workspaceId}::uuid and session_id in (${ids})
              and status = 'pending')
        ) as pending`,
    ),
  );
  return row?.pending === true;
}
