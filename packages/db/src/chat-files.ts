import { type SQL, sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "./database";
import type { SessionArchiveScope } from "./session-archive";

/**
 * Rows of a live chat that move to files in object storage once they are old
 * (docs/session-storage-lifecycle.md). Technical events (migration 2302) and
 * model history (2303) use the same steps: the worker walks a chat's rows in
 * order, writes the ones that are due to a file, reads the file back and
 * compares every row (`link`). Only a later step, which reads the file from
 * storage and compares once more in the same transaction, changes the rows
 * (`move`). The files belong to the chat, not to its archive: archiving and
 * restoring leave them where they are.
 */

/** Where a row stands in its chat, as PostgreSQL writes the number. */
export type RowPlace = number | string;

/** The rows walked for one file; `rows` is how many of them it holds. */
export type RowRange = { after: RowPlace; through: RowPlace; rows: number };
export type DueRow = { place: RowPlace; storedBytes: number };

export type ChatFile = {
  id: string;
  objectKey: string;
  rows: number;
  /** Of the rows' content. */
  chars: number;
  bytes: number;
  sha256: string;
  movedAt: Date | null;
  /** When its content was last put back in the rows. */
  putBackAt: Date | null;
};

/** The file and the rows don't hold the same, so nothing was changed. */
export class StoredFileMismatchError extends Error {
  readonly code = "stored_file_mismatch";

  constructor(readonly rows: number) {
    super(`${rows} stored row(s) differ from the database`);
    this.name = "StoredFileMismatchError";
  }
}

/** A row's text names its times in the connection's time zone, so every read uses the same. */
export async function inChat<T>(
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

/**
 * For a transaction that compares pages of a file with their rows. Only the rows'
 * keys are quick to find, but whether reading a whole chat or workspace looks
 * cheaper depends on which one it is. A plan PostgreSQL made for a small workspace
 * and kept read a large one whole for every page, so each page gets its own.
 */
export async function planEachPage(tx: Database): Promise<void> {
  await tx.execute(sql`set local plan_cache_mode = force_custom_plan`);
}

const own = (scope: SessionArchiveScope) =>
  sql`workspace_id = ${scope.workspaceId}::uuid and session_id = ${scope.sessionId}::uuid`;

/** Not deleted, being archived or restored; nor archived, unless `archivedToo`. */
export const chatIsLive = (scope: SessionArchiveScope, archivedToo = false) => sql`exists (
  select 1 from sessions s where s.workspace_id = ${scope.workspaceId}::uuid
    and s.id = ${scope.sessionId}::uuid and (s.content_archive_state is null
      or (${archivedToo} and s.content_archive_state = 'archived')))`;

const STORED_BYTES_PER_READ = 256 * 1024;

/** The places of due rows, as many together as one read takes into memory. */
export function* dueBatches(due: readonly DueRow[]): Generator<RowPlace[]> {
  let places: RowPlace[] = [];
  let stored = 0;
  for (const { place, storedBytes } of due) {
    if (
      places.length === 1_000 ||
      (places.length > 0 && stored + storedBytes > STORED_BYTES_PER_READ)
    ) {
      yield places;
      places = [];
      stored = 0;
    }
    places.push(place);
    stored += storedBytes;
  }
  if (places.length > 0) yield places;
}

type ChatFilesKind<Row> = {
  /** Its files, and how far each chat has been written to them. */
  files: string;
  progress: string;
  /** The SECURITY DEFINER list of chats with work. */
  work: string;
  /** Column names in `files`. */
  first: string;
  last: string;
  rows: string;
  chars: string;
  /** Of its object keys. */
  prefix: string;
  textOf: (row: Row) => string;
  /** How many rows in the database are exactly the page's. */
  countSame: (tx: Database, scope: SessionArchiveScope, page: readonly Row[]) => Promise<number>;
  /** Take the content of exactly those rows out of the database; how many it was. */
  takeOut: (
    tx: Database,
    scope: SessionArchiveScope,
    fileId: string,
    page: readonly Row[],
  ) => Promise<number>;
  /**
   * Put the content of those rows back; how many had left with this file. Its
   * files have `put_back_at`: rows put back stay as long as new ones.
   */
  putIn?: (
    tx: Database,
    scope: SessionArchiveScope,
    fileId: string,
    page: readonly Row[],
  ) => Promise<number>;
  /** An archived chat keeps these rows, so they move there too. */
  archivedToo?: boolean;
};

export function chatFiles<Row>(kind: ChatFilesKind<Row>) {
  const files = sql.identifier(kind.files);
  const progress = sql.identifier(kind.progress);
  const first = sql.identifier(kind.first);
  const last = sql.identifier(kind.last);
  const rowCount = sql.identifier(kind.rows);
  const chars = sql.identifier(kind.chars);
  const work = sql.raw(`opengeni_private.${kind.work}`);
  const isLive = (scope: SessionArchiveScope) => chatIsLive(scope, kind.archivedToo);
  const signature = `opengeni_private.${kind.work}(timestamptz, boolean, uuid[], integer)`;

  // A secret scrub lists the files under the same lock, after it has changed
  // the rows. So it sees a file being linked, or that is compared with the
  // changed rows.
  const lockProgress = async (tx: Database, scope: SessionArchiveScope, strength: SQL) =>
    void (await tx.execute(sql`select 1 from ${progress} where ${own(scope)} for ${strength}`));

  async function setThrough(
    tx: Database,
    scope: SessionArchiveScope,
    range: Pick<RowRange, "after" | "through">,
  ): Promise<boolean> {
    const rows = await rawRows(
      tx,
      sql`update ${progress} set stored_through = ${String(range.through)}::numeric
        where ${own(scope)} and stored_through = ${String(range.after)}::numeric
        returning session_id`,
    );
    return rows.length === 1;
  }

  return {
    /** A published key is never overwritten; a secret scrub writes under a new one. */
    objectKey: (scope: SessionArchiveScope, objectId: string): string =>
      `${kind.prefix}/${scope.workspaceId}/${scope.sessionId}/${objectId}.jsonl.zst`,

    /** False until the runtime may call the list (its migration withholds it). */
    async workAvailable(db: Database): Promise<boolean> {
      const [routine] = await rawRows<{ granted: boolean | null }>(
        db,
        sql`select has_function_privilege(to_regprocedure(${signature})::oid, 'EXECUTE') as granted`,
      );
      return routine?.granted === true;
    },

    /**
     * Chats that are due a look (none when `before` is null), compared files to
     * move, or files that were never finished. Chats in `skip` are left out.
     */
    async listWork(
      db: Database,
      input: { before: Date | null; move: boolean; skip: Iterable<string>; limit: number },
    ): Promise<SessionArchiveScope[]> {
      return await rawRows<SessionArchiveScope>(
        db,
        sql`select account_id as "accountId", workspace_id as "workspaceId",
            session_id as "sessionId"
          from ${work}(${input.before?.toISOString() ?? null}::timestamptz, ${input.move},
            ${`{${[...input.skip].join(",")}}`}::uuid[], ${input.limit})`,
      );
    },

    /** How far the chat has been stored. */
    async storedThrough(db: Database, scope: SessionArchiveScope): Promise<RowPlace> {
      return await inChat(db, scope, async (tx) => {
        await tx.execute(sql`insert into ${progress} (session_id, account_id, workspace_id)
          values (${scope.sessionId}::uuid, ${scope.accountId}::uuid, ${scope.workspaceId}::uuid)
          on conflict (session_id) do nothing`);
        const [row] = await rawRows<{ through: string }>(
          tx,
          sql`select stored_through::text as through from ${progress} where ${own(scope)}`,
        );
        return row?.through ?? "0";
      });
    },

    /** Pass over rows that all stay. */
    async passOver(
      db: Database,
      scope: SessionArchiveScope,
      range: Pick<RowRange, "after" | "through">,
    ): Promise<boolean> {
      return await inChat(db, scope, async (tx) => await setThrough(tx, scope, range));
    },

    /** Nothing more to store in this chat for now. */
    async postpone(db: Database, scope: SessionArchiveScope, checkAfter: Date): Promise<void> {
      await inChat(db, scope, async (tx) => {
        await tx.execute(sql`update ${progress}
          set check_after = ${checkAfter.toISOString()}::timestamptz where ${own(scope)}`);
      });
    },

    /** Name the object before it is written, so one that is never linked is deleted too. */
    async begin(
      db: Database,
      scope: SessionArchiveScope,
      input: { id: string; first: RowPlace; last: RowPlace },
    ): Promise<{ objectKey: string }> {
      const objectKey = this.objectKey(scope, input.id);
      await inChat(db, scope, async (tx) => {
        await tx.execute(sql`insert into ${files}
          (id, account_id, workspace_id, session_id, object_key, ${first}, ${last})
          values (${input.id}::uuid, ${scope.accountId}::uuid, ${scope.workspaceId}::uuid,
            ${scope.sessionId}::uuid, ${objectKey}, ${String(input.first)}::numeric,
            ${String(input.last)}::numeric)`);
      });
      return { objectKey };
    },

    /**
     * Record a written file, after comparing what storage gave back with every
     * row, and that the chat is stored through `range.through`. One difference
     * and nothing is recorded.
     */
    async link(
      db: Database,
      scope: SessionArchiveScope,
      file: { id: string; bytes: number; sha256: string },
      range: RowRange,
      pages: AsyncIterable<readonly Row[]>,
    ): Promise<{ rows: number; chars: number }> {
      return await inChat(db, scope, async (tx) => {
        await planEachPage(tx);
        await lockProgress(tx, scope, sql`update`);
        const found = { rows: 0, chars: 0 };
        let same = 0;
        for await (const page of pages) {
          found.rows += page.length;
          for (const row of page) found.chars += kind.textOf(row).length;
          same += await kind.countSame(tx, scope, page);
        }
        const different = Math.max(found.rows, range.rows) - same;
        if (different !== 0) throw new StoredFileMismatchError(different);
        if (!(await setThrough(tx, scope, range))) {
          throw new Error("another pass stored the same rows");
        }
        const linked = await rawRows(
          tx,
          sql`update ${files} set bytes = ${file.bytes}, sha256 = ${file.sha256},
              ${rowCount} = ${found.rows}, ${chars} = ${found.chars}, compared_at = clock_timestamp()
            where ${own(scope)} and id = ${file.id}::uuid and compared_at is null
              and ${isLive(scope)}
            returning id`,
        );
        if (linked.length !== 1) throw new Error("stored file was removed while it was written");
        return found;
      });
    },

    /** A chat's compared files, oldest rows first. Waits for one that is being linked. */
    async list(db: Database, scope: SessionArchiveScope): Promise<ChatFile[]> {
      const rows = await inChat(db, scope, async (tx) => {
        // On its own: a statement doesn't see what was committed while it waited.
        await lockProgress(tx, scope, sql`share`);
        return await rawRows<
          Omit<ChatFile, "movedAt" | "putBackAt"> &
            Record<"movedAt" | "putBackAt", Date | string | null>
        >(
          tx,
          sql`select id::text as id, object_key as "objectKey", ${rowCount} as rows,
              ${chars}::float8 as chars, bytes::float8 as bytes, sha256, moved_at as "movedAt",
              ${kind.putIn ? sql`put_back_at` : sql`null`} as "putBackAt"
            from ${files} where ${own(scope)} and compared_at is not null
            order by ${first}, id`,
        );
      });
      return rows.map((row) => ({
        ...row,
        movedAt: row.movedAt ? new Date(row.movedAt) : null,
        putBackAt: row.putBackAt ? new Date(row.putBackAt) : null,
      }));
    },

    /** False once a chat was deleted or its archive began: its rows go then, and that is no difference. */
    async chatIsLive(db: Database, scope: SessionArchiveScope): Promise<boolean> {
      const [chat] = await inChat(db, scope, (tx) =>
        rawRows<{ live: boolean }>(tx, sql`select ${isLive(scope)} as live`),
      );
      return chat?.live === true;
    },

    /**
     * Take a compared file's rows out of the database. `pages` is the file as
     * storage gives it now; every row is compared with it once more by the
     * statement that changes it. One difference and no row is changed.
     */
    async move(
      db: Database,
      scope: SessionArchiveScope,
      file: Pick<ChatFile, "id" | "objectKey" | "rows">,
      pages: AsyncIterable<readonly Row[]>,
    ): Promise<number> {
      return await inChat(db, scope, async (tx) => {
        // A secret scrub that replaced the object in the meantime wins.
        const current = await rawRows(
          tx,
          sql`select id from ${files} where ${own(scope)} and id = ${file.id}::uuid
            and object_key = ${file.objectKey} and compared_at is not null and moved_at is null
            and ${isLive(scope)} for update`,
        );
        if (current.length === 0) return 0;
        await planEachPage(tx);
        let rows = 0;
        let moved = 0;
        for await (const page of pages) {
          rows += page.length;
          moved += await kind.takeOut(tx, scope, file.id, page);
        }
        const different = Math.max(rows, file.rows) - moved;
        if (different !== 0) throw new StoredFileMismatchError(different);
        await tx.execute(sql`update ${files} set moved_at = clock_timestamp()
          where ${own(scope)} and id = ${file.id}::uuid`);
        return moved;
      });
    },

    /**
     * Put a moved file's content back in its rows, in one transaction. The file
     * stays: a later pass compares it with the rows and moves them out again.
     * False when it was already done, or the file is gone or was scrubbed in
     * the meantime.
     */
    async putBack(
      db: Database,
      scope: SessionArchiveScope,
      file: Pick<ChatFile, "id" | "objectKey" | "rows">,
      pages: AsyncIterable<readonly Row[]>,
    ): Promise<boolean> {
      const { putIn } = kind;
      if (!putIn) throw new Error(`rows in ${kind.files} are never put back`);
      return await inChat(db, scope, async (tx) => {
        // Holds up a secret scrub that is about to list the files, and tells one
        // that has already changed the rows (`putBackSince`).
        await tx.execute(sql`insert into ${progress}
            (session_id, account_id, workspace_id, put_back_at)
          values (${scope.sessionId}::uuid, ${scope.accountId}::uuid, ${scope.workspaceId}::uuid,
            clock_timestamp())
          on conflict (session_id) do update set put_back_at = excluded.put_back_at`);
        const current = await rawRows(
          tx,
          sql`select id from ${files} where ${own(scope)} and id = ${file.id}::uuid
            and object_key = ${file.objectKey} and moved_at is not null for update`,
        );
        if (current.length === 0) return false;
        let rows = 0;
        let restored = 0;
        for await (const page of pages) {
          rows += page.length;
          restored += await putIn(tx, scope, file.id, page);
        }
        const different = Math.max(rows, file.rows) - restored;
        if (different !== 0) throw new StoredFileMismatchError(different);
        await tx.execute(sql`update ${files}
          set moved_at = null, put_back_at = clock_timestamp()
          where ${own(scope)} and id = ${file.id}::uuid`);
        return true;
      });
    },

    /** Whether rows were put back since then. Ask after listing the files. */
    async putBackSince(db: Database, scope: SessionArchiveScope, since: string): Promise<boolean> {
      const rows = await inChat(db, scope, (tx) =>
        rawRows(
          tx,
          sql`select 1 from ${progress}
            where ${own(scope)} and put_back_at >= ${since}::timestamptz`,
        ),
      );
      return rows.length > 0;
    },

    /**
     * Forget a file that was never linked. True when nothing refers to its
     * object any more, also because the chat was deleted.
     */
    async discard(db: Database, scope: SessionArchiveScope, fileId: string): Promise<boolean> {
      return await inChat(db, scope, async (tx) => {
        await tx.execute(sql`delete from ${files}
          where ${own(scope)} and id = ${fileId}::uuid and compared_at is null`);
        const left = await rawRows(
          tx,
          sql`select id from ${files} where ${own(scope)} and id = ${fileId}::uuid`,
        );
        return left.length === 0;
      });
    },

    /**
     * Forget every file from this one on whose rows are still there, and store
     * those again later. The walk passes over the rows of later files that have
     * moved.
     */
    async storeAgain(db: Database, scope: SessionArchiveScope, fileId: string): Promise<void> {
      await inChat(db, scope, async (tx) => {
        await lockProgress(tx, scope, sql`update`);
        const [start] = await rawRows<{ place: string }>(
          tx,
          sql`select ${first}::text as place from ${files}
            where ${own(scope)} and id = ${fileId}::uuid and moved_at is null`,
        );
        if (!start) return;
        await tx.execute(sql`delete from ${files} where ${own(scope)} and moved_at is null
          and ${first} >= ${start.place}::numeric`);
        // Back to the end of the files before it; -1 is before every row.
        await tx.execute(sql`update ${progress} set check_after = clock_timestamp(),
            stored_through = least(stored_through, coalesce(
              (select max(${last}) from ${files} where ${own(scope)} and compared_at is not null
                and ${first} < ${start.place}::numeric), -1))
          where ${own(scope)}`);
      });
    },

    /** Remove files whose writer never finished. Their rows are untouched. */
    async removeUnfinished(
      db: Database,
      scope: SessionArchiveScope,
      unfinishedSeconds: number,
    ): Promise<number> {
      return await inChat(db, scope, async (tx) => {
        const removed = await rawRows(
          tx,
          sql`delete from ${files} where ${own(scope)} and compared_at is null
            and created_at < clock_timestamp() - make_interval(secs => ${unfinishedSeconds})
            returning id`,
        );
        return removed.length;
      });
    },

    /** Point a file's row at its scrubbed object. False when it changed in the meantime. */
    async replaceObject(
      db: Database,
      scope: SessionArchiveScope,
      file: Pick<ChatFile, "id" | "objectKey">,
      next: { objectKey: string; bytes: number; sha256: string },
    ): Promise<boolean> {
      return await inChat(db, scope, async (tx) => {
        const rows = await rawRows(
          tx,
          sql`update ${files} set object_key = ${next.objectKey}, bytes = ${next.bytes},
              sha256 = ${next.sha256}
            where ${own(scope)} and id = ${file.id}::uuid and object_key = ${file.objectKey}
            returning id`,
        );
        return rows.length === 1;
      });
    },
  };
}

/** The database's clock, as exact text. */
export async function databaseTime(db: Database): Promise<string> {
  const [now] = await rawRows<{ now: string }>(db, sql`select clock_timestamp()::text as now`);
  return now!.now;
}
