/**
 * Put a live chat's moved technical events, or with --command-output its moved
 * command output, back in `session_events` (docs/session-storage-lifecycle.md,
 * "Old technical events" and "Old command output").
 *
 *   bun run operator:restore-technical-events --session <id> [--file <id>]
 *     [--command-output] [--apply]
 *
 * Without --apply it only downloads the chat's files, reads them through and
 * reports what it would insert. It goes on after a file that fails, and then
 * exits with 1. The API image ships it: run it from /app with
 * the deployment's object storage settings and
 * OPENGENI_MIGRATIONS_DATABASE_URL set to the database owner, who must be a
 * superuser.
 *
 * Each file is one transaction. The rows get every column they had, and then
 * each is compared with its text in the file: one difference and nothing of
 * that file is changed. They are history, not new events, so no trigger may
 * see them: an insert would otherwise get a new sequence at the end of the
 * chat and be exported to the host again. That also turns off the foreign
 * keys, so what the rows refer to is checked here.
 *
 * The file stays, as one that was only compared. A later `move` therefore
 * takes the rows out again: set OPENGENI_TECHNICAL_EVENT_STORAGE, or
 * OPENGENI_COMMAND_OUTPUT_STORAGE, to `compare` or `off` first if they are to stay.
 */
import { parseArgs } from "node:util";
import postgres, { type Sql } from "postgres";
import { assertDatabaseUrl, dbSearchPath, getSettings } from "@opengeni/config";
import { readSessionEventFile, sessionEventPages } from "@opengeni/core";
import {
  createObjectStorage,
  downloadWorkspaceArchiveSpool,
  type ObjectStorage,
} from "@opengeni/storage";

type StoredFile = {
  id: string;
  accountId: string;
  workspaceId: string;
  objectKey: string;
  events: number;
  bytes: number;
  sha256: string;
  first: number;
  last: number;
};

export type RestoredFile = {
  file: string;
  events: number;
  firstSequence: number;
  lastSequence: number;
  restored: boolean;
  /** Nothing of this file was changed. */
  error?: string;
};

/** Yields each of the chat's moved files when it is done with it. */
export async function* restoreTechnicalEvents(
  sql: Sql,
  storage: ObjectStorage,
  input: { sessionId: string; fileId?: string; commandOutput?: boolean; apply: boolean },
): AsyncGenerator<RestoredFile> {
  await checkRole(sql);
  const [chat] = await sql<{ archived: boolean }[]>`
    select content_archive_state is not null as archived from sessions
    where id = ${input.sessionId}::uuid`;
  if (!chat) throw new Error(`no chat ${input.sessionId}`);
  if (chat.archived) throw new Error(`chat ${input.sessionId} is archived`);
  const files = await sql<StoredFile[]>`
    select id::text as id, account_id::text as "accountId", workspace_id::text as "workspaceId",
      object_key as "objectKey", events, bytes::float8 as bytes, sha256,
      first_sequence as first, last_sequence as last
    from ${sql(filesTable(input))}
    where session_id = ${input.sessionId}::uuid and moved_at is not null
      ${input.fileId ? sql`and id = ${input.fileId}::uuid` : sql``}
    order by first_sequence, id`;
  if (input.fileId && files.length === 0) {
    throw new Error(`file ${input.fileId} isn't one of the chat's moved files`);
  }
  for (const file of files) {
    const about = {
      file: file.id,
      events: file.events,
      firstSequence: file.first,
      lastSequence: file.last,
    };
    try {
      yield { ...about, restored: await oneFile(sql, storage, input, file) };
    } catch (error) {
      yield {
        ...about,
        restored: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

const filesTable = (input: { commandOutput?: boolean }) =>
  input.commandOutput ? "session_command_output_files" : "session_event_files";

/** Another role would see no chats or files at all, as if there was nothing to do. */
async function checkRole(sql: Sql): Promise<void> {
  const allowed = await sql
    .begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      const [security] = await tx<{ active: boolean }[]>`
        select row_security_active('session_events') as active`;
      return !security!.active;
    })
    .catch((error: { code?: string }) => {
      if (error.code === "42501") return false;
      throw error;
    });
  if (!allowed) throw new Error("the database role must be a superuser");
}

async function oneFile(
  sql: Sql,
  storage: ObjectStorage,
  input: { sessionId: string; commandOutput?: boolean; apply: boolean },
  file: StoredFile,
): Promise<boolean> {
  const spool = await downloadWorkspaceArchiveSpool(storage, file.objectKey, {
    bytes: file.bytes,
    sha256: file.sha256,
  });
  try {
    return input.apply
      ? await restoreFile(sql, input, file, spool.path)
      : await readThrough(file, spool.path);
  } finally {
    await spool.dispose();
  }
}

async function readThrough(file: StoredFile, path: string): Promise<false> {
  let events = 0;
  for await (const _ of readSessionEventFile(path)) events += 1;
  if (events !== file.events) {
    throw new Error(`file ${file.id} holds ${events} events, not ${file.events}`);
  }
  return false;
}

/** False when the file was put back, replaced or deleted in the meantime. */
async function restoreFile(
  sql: Sql,
  input: { sessionId: string; commandOutput?: boolean },
  file: StoredFile,
  path: string,
): Promise<boolean> {
  const { sessionId } = input;
  const files = filesTable(input);
  return await sql.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    // The rows' text names its times in UTC.
    await tx`set local time zone 'UTC'`;
    await tx`set local plan_cache_mode = force_custom_plan`;
    // Held until the end, so that the chat isn't deleted or archived meanwhile.
    const chat = await tx`select 1 from sessions s
      join workspaces w on w.id = s.workspace_id and w.account_id = s.account_id
      where s.id = ${sessionId}::uuid and s.workspace_id = ${file.workspaceId}::uuid
        and s.account_id = ${file.accountId}::uuid and s.content_archive_state is null
      for share of s`;
    if (chat.length === 0) throw new Error("the chat is deleted or archived");
    const current = await tx`select 1 from ${tx(files)}
      where id = ${file.id}::uuid and object_key = ${file.objectKey} and moved_at is not null
      for update`;
    if (current.length === 0) return false;
    const existing = await tx<{ name: string; quoted: string }[]>`
      select attname as name, quote_ident(attname) as quoted from pg_attribute
      where attrelid = 'session_events'::regclass and attnum > 0 and not attisdropped
        and attgenerated = ''`;
    let events = 0;
    let same = 0;
    for await (const page of sessionEventPages(readSessionEventFile(path))) {
      events += page.length;
      const stored = JSON.stringify(page);
      // A column added since the event was moved gets its default.
      const has = new Set(Object.keys(JSON.parse(page[0]!.row)));
      const columns = tx.unsafe(
        existing.flatMap(({ name, quoted }) => (has.has(name) ? [quoted] : [])).join(", "),
      );
      await tx`insert into session_events (${columns})
        select ${columns} from json_to_recordset(${stored}::text::json) as stored("row" text)
          cross join lateral json_populate_record(null::session_events, stored."row"::json) e`;
      // Column by column, as exact text. A column that is gone since then only
      // counts as a difference if it held something.
      const [found] = await tx<{ same: number }[]>`
        select count(*)::integer as same
        from json_to_recordset(${stored}::text::json) as stored(sequence integer, "row" text)
        join session_events e on e.workspace_id = ${file.workspaceId}::uuid
          and e.session_id = ${sessionId}::uuid and e.sequence = stored.sequence
        where e.account_id = ${file.accountId}::uuid
          and not exists (
            select 1 from json_each(stored."row"::json) was
            left join json_each(row_to_json(e)) now on now.key = was.key
            where coalesce(now.value::text, 'null') <> was.value::text)
          and (e.turn_id is null or exists (select 1 from session_turns t
            where t.id = e.turn_id and t.session_id = e.session_id))
          and (e.turn_attempt_id is null or exists (select 1 from session_turn_attempts a
            where a.id = e.turn_attempt_id and a.workspace_id = e.workspace_id))
          and e.duplicate_of_event_id is null`;
      same += found!.same;
    }
    if (events !== file.events || same !== events) {
      throw new Error(
        `file ${file.id}: ${file.events} events expected, ${events} read, ${same} the same in the database`,
      );
    }
    if (input.commandOutput) {
      await tx`delete from session_command_output_spans where file_id = ${file.id}::uuid`;
    }
    await tx`update ${tx(files)} set moved_at = null where id = ${file.id}::uuid`;
    return true;
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      session: { type: "string" },
      file: { type: "string" },
      "command-output": { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
    },
  });
  if (!values.session) throw new Error("--session <id> is required");
  const url = process.env.OPENGENI_MIGRATIONS_DATABASE_URL?.trim();
  if (!url) throw new Error("OPENGENI_MIGRATIONS_DATABASE_URL (the database owner) is required");
  assertDatabaseUrl(url, "OPENGENI_MIGRATIONS_DATABASE_URL");
  const settings = getSettings();
  const storage = createObjectStorage(settings);
  if (!storage) throw new Error("Object storage isn't configured");
  const searchPath = dbSearchPath(settings);
  const sql = postgres(url, {
    max: 1,
    ...(searchPath ? { connection: { search_path: searchPath } } : {}),
  });
  try {
    const files: RestoredFile[] = [];
    for await (const file of restoreTechnicalEvents(sql, storage, {
      sessionId: values.session,
      ...(values.file ? { fileId: values.file } : {}),
      commandOutput: values["command-output"],
      apply: values.apply,
    })) {
      files.push(file);
      console.log(JSON.stringify(file));
    }
    const failed = files.filter((file) => file.error).length;
    console.log(
      JSON.stringify({
        event: values.apply ? "applied" : "dry_run",
        files: files.length,
        events: files.reduce((sum, file) => sum + file.events, 0),
        restoredFiles: files.filter((file) => file.restored).length,
        failedFiles: failed,
      }),
    );
    if (failed > 0) process.exitCode = 1;
  } finally {
    await sql.end();
  }
}

if (import.meta.main) await main();
