import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { planEachPage } from "./chat-files";
import { type Database, rawRows, withRlsContext } from "./database";
import * as schema from "./schema";
import type { SessionArchiveScope } from "./session-archive";

/**
 * Answers of finished code calls in object storage (migrations 2297 and 2298,
 * docs/session-storage-lifecycle.md, "Answers of finished code calls").
 *
 * An answer is read only while its turn runs. Some time after the turn has
 * ended, the worker writes a chat's answers to a file, reads the file back and
 * compares every answer with its row (`linkCodemodeAnswerFile`). Only a later
 * step, which reads the file from storage and compares once more in the same
 * transaction, takes the answers out of the rows (`moveCodemodeAnswerFile`).
 * The rest of each row stays.
 */

const files = schema.sessionCodemodeAnswerFiles;
const calls = schema.sessionAttemptCodemodeCalls;

const LIST_WORK =
  "opengeni_private.list_codemode_answer_work_v1(timestamptz, boolean, uuid[], integer)";

/** An answer as the exact text PostgreSQL gives for it, and the codec it was written with. */
export type CodemodeAnswer = { id: string; codec: number | null; answer: string };

/** An answer to write, and how much PostgreSQL holds for it. */
export type CodemodeAnswerSize = { id: string; storedBytes: number };

const STORED_BYTES_PER_READ = 256 * 1024;

export type CodemodeAnswerFile = {
  id: string;
  objectKey: string;
  bytes: number;
  sha256: string;
  answers: number;
  movedAt: Date | null;
  expiresAt: Date;
};

/** The file and the rows don't hold the same answers, so nothing was changed. */
export class CodemodeAnswerMismatchError extends Error {
  readonly code = "codemode_answer_mismatch";

  constructor(readonly answers: number) {
    super(`${answers} stored code call answer(s) differ from their rows`);
    this.name = "CodemodeAnswerMismatchError";
  }
}

const context = (scope: SessionArchiveScope) => ({
  accountId: scope.accountId,
  workspaceId: scope.workspaceId,
});

const uuidArray = (ids: Iterable<string>) => sql`${`{${[...ids].join(",")}}`}::uuid[]`;

/** False until the runtime may call the list (2298 withholds it). */
export async function codemodeAnswerWorkAvailable(db: Database): Promise<boolean> {
  const [routine] = await rawRows<{ granted: boolean | null }>(
    db,
    sql`select has_function_privilege(to_regprocedure(${LIST_WORK})::oid, 'EXECUTE') as granted`,
  );
  return routine?.granted === true;
}

/**
 * Chats with answers to write (none when `endedBefore` is null), compared files
 * to move, or files that are past their time or were never finished. Chats in
 * `skip` are left out, so one that fails can't fill the list.
 */
export async function listCodemodeAnswerWork(
  db: Database,
  input: { endedBefore: Date | null; move: boolean; skip: Iterable<string>; limit: number },
): Promise<SessionArchiveScope[]> {
  return await rawRows<SessionArchiveScope>(
    db,
    sql`select account_id as "accountId", workspace_id as "workspaceId", session_id as "sessionId"
      from opengeni_private.list_codemode_answer_work_v1(
        ${input.endedBefore?.toISOString() ?? null}::timestamptz, ${input.move},
        ${uuidArray(input.skip)}, ${input.limit})`,
  );
}

/** A turn that waits for an approval, an answer or capacity has not ended. */
const turnEnded = (turnId: ReturnType<typeof sql>) => sql`exists (
  select 1 from session_turns t where t.id = ${turnId}
    and t.status in ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit'))`;

/** The next answers of a chat to write, oldest first, about `storedBytes` as PostgreSQL holds them. */
export async function listCodemodeAnswersToStore(
  db: Database,
  scope: SessionArchiveScope,
  input: { endedBefore: Date; limit: number; storedBytes: number },
): Promise<CodemodeAnswerSize[]> {
  const before = sql`${input.endedBefore.toISOString()}::timestamptz`;
  return await withRlsContext(db, context(scope), async (scoped) =>
    rawRows<CodemodeAnswerSize>(
      scoped,
      sql`with due as materialized (
          select c.operation_id, c.completed_at, pg_column_size(c.result)::bigint as size
          from session_attempt_codemode_calls c
          join session_turns t on t.id = c.turn_id
          join sessions s on s.id = c.session_id and s.content_archive_state is null
          where c.workspace_id = ${scope.workspaceId}::uuid and c.session_id = ${scope.sessionId}::uuid
            and c.state = 'completed' and c.result is not null and c.result_file_id is null
            and c.completed_at < ${before} and t.finished_at < ${before} and ${turnEnded(sql`c.turn_id`)}
          order by c.completed_at, c.operation_id
          limit ${input.limit}
        ), counted as (
          select operation_id, completed_at, size,
            sum(size) over (order by completed_at, operation_id) - size as before_it
          from due
        )
        select operation_id::text as id, size::integer as "storedBytes" from counted
        where before_it < ${input.storedBytes} order by completed_at, operation_id`,
    ),
  );
}

/**
 * The answers listed, a few at a time, until `textChars` have been read. What
 * PostgreSQL holds compressed can be hundreds of times larger as text, so they
 * are never all in memory.
 */
export async function* readCodemodeAnswersToStore(
  db: Database,
  scope: SessionArchiveScope,
  due: readonly CodemodeAnswerSize[],
  input: { textChars: number },
): AsyncGenerator<CodemodeAnswer> {
  let chars = 0;
  for (let next = 0; next < due.length && chars < input.textChars;) {
    const ids: string[] = [];
    let stored = 0;
    do {
      ids.push(due[next]!.id);
      stored += due[next]!.storedBytes;
      next += 1;
    } while (next < due.length && stored + due[next]!.storedBytes <= STORED_BYTES_PER_READ);
    const answers = await withRlsContext(db, context(scope), async (scoped) =>
      rawRows<CodemodeAnswer>(
        scoped,
        sql`select c.operation_id::text as id, c.outcome_codec_version as codec, c.result::text as answer
          from session_attempt_codemode_calls c
          where c.workspace_id = ${scope.workspaceId}::uuid and c.session_id = ${scope.sessionId}::uuid
            and c.operation_id = any(${uuidArray(ids)}) and c.result is not null
            and c.result_file_id is null
          order by c.completed_at, c.operation_id`,
      ),
    );
    for (const answer of answers) {
      if (chars >= input.textChars) return;
      chars += answer.answer.length;
      yield answer;
    }
  }
}

/** False once a chat was deleted or its archive began: its rows go then, and that is no difference. */
export async function codemodeAnswerChatIsLive(
  db: Database,
  scope: SessionArchiveScope,
): Promise<boolean> {
  return await withRlsContext(db, context(scope), async (scoped) => {
    const [session] = await scoped
      .select({ state: schema.sessions.contentArchiveState })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, scope.workspaceId),
          eq(schema.sessions.id, scope.sessionId),
        ),
      );
    return session?.state === null;
  });
}

/** Name the object before it is written, so one that is never linked is deleted too. */
export async function beginCodemodeAnswerFile(
  db: Database,
  scope: SessionArchiveScope,
  input: { id: string; expiresAt: Date },
): Promise<{ objectKey: string }> {
  const objectKey = codemodeAnswerObjectKey(scope, input.id);
  await withRlsContext(db, context(scope), async (scoped) => {
    await scoped.insert(files).values({ ...scope, ...input, objectKey });
  });
  return { objectKey };
}

/** A published key is never overwritten; a secret scrub writes under a new one. */
export function codemodeAnswerObjectKey(scope: SessionArchiveScope, objectId: string): string {
  return `code-call-answers/${scope.workspaceId}/${scope.sessionId}/${objectId}.jsonl.zst`;
}

/**
 * Apply `set` to every row whose answer is exactly the file's. Returns how many.
 * Only the ID is a condition of its own, so that is how the rows are found. With
 * the text beside it, PostgreSQL could join on both, and then read every answer in
 * the chat for each page.
 */
async function updateMatchingRows(
  tx: Database,
  scope: SessionArchiveScope,
  page: readonly CodemodeAnswer[],
  set: ReturnType<typeof sql>,
  where: ReturnType<typeof sql>,
): Promise<number> {
  const rows = await rawRows<{ id: string }>(
    tx,
    sql`update session_attempt_codemode_calls c set ${set}
      from json_to_recordset(${JSON.stringify(page)}::json) as stored(id uuid, codec integer, answer text)
      where c.operation_id = stored.id and (c.workspace_id = ${scope.workspaceId}::uuid
        and c.session_id = ${scope.sessionId}::uuid and c.state = 'completed'
        and ${where} and c.outcome_codec_version is not distinct from stored.codec
        and c.result::text = stored.answer) is true and ${turnEnded(sql`c.turn_id`)}
      returning c.operation_id as id`,
  );
  return rows.length;
}

/**
 * Record a written file and its rows, after comparing what storage gave back
 * with every row. One difference and nothing is recorded.
 */
export async function linkCodemodeAnswerFile(
  db: Database,
  scope: SessionArchiveScope,
  file: { id: string; bytes: number; sha256: string },
  pages: AsyncIterable<readonly CodemodeAnswer[]>,
): Promise<{ answers: number; answerChars: number }> {
  return await withRlsContext(db, context(scope), async (tx) => {
    await planEachPage(tx);
    let answers = 0;
    let same = 0;
    let answerChars = 0;
    for await (const page of pages) {
      answers += page.length;
      for (const { answer } of page) answerChars += answer.length;
      same += await updateMatchingRows(
        tx,
        scope,
        page,
        sql`result_file_id = ${file.id}::uuid`,
        sql`c.result_file_id is null`,
      );
    }
    if (same !== answers || answers === 0) throw new CodemodeAnswerMismatchError(answers - same);
    const [stored] = await tx
      .update(files)
      .set({
        bytes: file.bytes,
        sha256: file.sha256,
        answers,
        answerChars,
        comparedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(files.id, file.id),
          eq(files.sessionId, scope.sessionId),
          sql`${files.comparedAt} is null`,
        ),
      )
      .returning({ id: files.id });
    if (!stored) throw new Error("code call answer file was removed while it was written");
    return { answers, answerChars };
  });
}

/** A chat's compared files, oldest first. */
export async function listCodemodeAnswerFiles(
  db: Database,
  scope: SessionArchiveScope,
): Promise<CodemodeAnswerFile[]> {
  return await withRlsContext(db, context(scope), async (scoped) => {
    const rows = await scoped
      .select()
      .from(files)
      .where(
        and(
          eq(files.workspaceId, scope.workspaceId),
          eq(files.sessionId, scope.sessionId),
          isNotNull(files.comparedAt),
        ),
      )
      .orderBy(asc(files.createdAt), asc(files.id));
    return rows.map((row) => ({
      id: row.id,
      objectKey: row.objectKey,
      bytes: row.bytes!,
      sha256: row.sha256!,
      answers: row.answers,
      movedAt: row.movedAt,
      expiresAt: row.expiresAt,
    }));
  });
}

/**
 * Take a compared file's answers out of their rows. `pages` is the file as
 * storage gives it now; every row is compared with it once more in the
 * transaction that empties it. One difference and no row is changed.
 */
export async function moveCodemodeAnswerFile(
  db: Database,
  scope: SessionArchiveScope,
  file: Pick<CodemodeAnswerFile, "id" | "objectKey" | "answers">,
  pages: AsyncIterable<readonly CodemodeAnswer[]>,
): Promise<number> {
  return await withRlsContext(db, context(scope), async (tx) => {
    // A secret scrub that replaced the object in the meantime wins.
    const [current] = await tx
      .select({ id: files.id })
      .from(files)
      .where(
        and(
          eq(files.id, file.id),
          eq(files.sessionId, scope.sessionId),
          eq(files.objectKey, file.objectKey),
          isNotNull(files.comparedAt),
          sql`${files.movedAt} is null`,
        ),
      )
      .for("update");
    if (!current) return 0;
    await planEachPage(tx);
    let answers = 0;
    let moved = 0;
    for await (const page of pages) {
      answers += page.length;
      moved += await updateMatchingRows(
        tx,
        scope,
        page,
        sql`result = null`,
        sql`c.result_file_id = ${file.id}::uuid`,
      );
    }
    const left = await tx
      .select({ id: calls.operationId })
      .from(calls)
      .where(
        and(
          eq(calls.sessionId, scope.sessionId),
          eq(calls.resultFileId, file.id),
          isNotNull(calls.result),
        ),
      );
    // A row that differs is both unmoved and left, so it counts once.
    const different = Math.max(answers - moved, file.answers - moved, left.length);
    if (different !== 0) throw new CodemodeAnswerMismatchError(different);
    await tx
      .update(files)
      .set({ movedAt: sql`clock_timestamp()` })
      .where(eq(files.id, file.id));
    return moved;
  });
}

/**
 * Forget a file whose rows still hold their answers, so they are written again
 * later. True when nothing refers to its object any more, also because the chat
 * was deleted. False when an answer is only in the file: it is then kept.
 */
export async function discardCodemodeAnswerFile(
  db: Database,
  scope: SessionArchiveScope,
  fileId: string,
): Promise<boolean> {
  return await withRlsContext(db, context(scope), async (tx) => {
    const [file] = await tx
      .select({ movedAt: files.movedAt })
      .from(files)
      .where(and(eq(files.id, fileId), eq(files.sessionId, scope.sessionId)))
      .for("update");
    if (!file) return true;
    if (file.movedAt) return false;
    await tx
      .update(calls)
      .set({ resultFileId: null })
      .where(
        and(
          eq(calls.sessionId, scope.sessionId),
          eq(calls.resultFileId, fileId),
          isNotNull(calls.result),
        ),
      );
    await tx.delete(files).where(eq(files.id, fileId));
    return true;
  });
}

/**
 * Remove a live chat's files whose time is over, and those whose writer never
 * finished. The rows say when their answer was deleted; an answer still in its
 * row stays there. An archive in progress reads the files, so it keeps them.
 */
export async function expireCodemodeAnswerFiles(
  db: Database,
  scope: SessionArchiveScope,
  input: { unfinishedSeconds: number },
): Promise<{ expired: number; unfinished: number }> {
  return await withRlsContext(db, context(scope), async (tx) => {
    // Shared: an archive can't begin until this ends, or this sees it.
    const [session] = await tx
      .select({ state: schema.sessions.contentArchiveState })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, scope.workspaceId),
          eq(schema.sessions.id, scope.sessionId),
        ),
      )
      .for("share");
    if (!session) return { expired: 0, unfinished: 0 };
    const own = sql`workspace_id = ${scope.workspaceId}::uuid and session_id = ${scope.sessionId}::uuid`;
    const unfinished = await rawRows(
      tx,
      sql`delete from session_codemode_answer_files where ${own} and compared_at is null
        and created_at < clock_timestamp() - make_interval(secs => ${input.unfinishedSeconds})
        returning id`,
    );
    if (session.state !== null) return { expired: 0, unfinished: unfinished.length };
    const due = await rawRows<{ id: string }>(
      tx,
      sql`select id::text as id from session_codemode_answer_files
        where ${own} and expires_at <= clock_timestamp() and compared_at is not null for update`,
    );
    if (due.length > 0) {
      const ids = uuidArray(due.map(({ id }) => id));
      await tx.execute(sql`update session_attempt_codemode_calls
        set result_expired_at = case when result is null then clock_timestamp() end,
          result_file_id = null
        where ${own} and result_file_id = any(${ids})`);
      await tx.execute(
        sql`delete from session_codemode_answer_files where ${own} and id = any(${ids})`,
      );
    }
    return { expired: due.length, unfinished: unfinished.length };
  });
}

/** Point a file's row at its scrubbed object. False when it changed in the meantime. */
export async function replaceCodemodeAnswerObject(
  db: Database,
  scope: SessionArchiveScope,
  file: Pick<CodemodeAnswerFile, "id" | "objectKey">,
  next: { objectKey: string; bytes: number; sha256: string },
): Promise<boolean> {
  return await withRlsContext(db, context(scope), async (scoped) => {
    const rows = await scoped
      .update(files)
      .set(next)
      .where(
        and(
          eq(files.id, file.id),
          eq(files.sessionId, scope.sessionId),
          eq(files.objectKey, file.objectKey),
        ),
      )
      .returning({ id: files.id });
    return rows.length === 1;
  });
}
