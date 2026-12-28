import { and, isNull, sql, type SQL } from "drizzle-orm";
import { rawRows, type Database } from "./database";
import { currentPrivateFilesUnreadable } from "./database/actor-context";
import * as schema from "./schema";

/**
 * The one rule for reading a file by its id. A file whose only read
 * authority is a chat (`files.read_through_session_id`, set when a recording
 * excerpt is cut) is never served by id: not by the file routes, download
 * URLs, lists, message attachments, Office copies, Knowledge sources,
 * publication, pins or Slack shares. Only that chat's retained-artifact routes
 * read it, after checking that the caller may read the chat. SQL routines use
 * the same predicate, `read_through_session_id IS NULL` (migrations 2057 and 2071).
 *
 * A release built before this rule knows neither, so the database enforces it
 * for them: the restrictive `files_read_through_session` policy (2073) hides
 * a marked file from every transaction that does not set
 * `opengeni.file_read_through_session_v1`, which this release's RLS scope
 * statement sets (database.ts). An earlier API or worker, during a rollout,
 * after a rollback or in a rolling self-hosted upgrade, never lists or
 * serves one.
 *
 * An agent whose private files belong to someone who lost access to the
 * workspace reads none of them by id either. It keeps that owner for the files
 * it still makes, so row-level security alone would show them all.
 */
export function fileReadableById(): SQL {
  return and(isNull(schema.files.readThroughSessionId), privateFileReadable())!;
}

/** The part of {@link fileReadableById} about private files, for generated images and videos. */
export function privateFileReadable(): SQL | undefined {
  return currentPrivateFilesUnreadable() ? isNull(schema.files.privateOwnerSubjectIds) : undefined;
}

/**
 * Refuse to keep a file read only through its chat until the database hides
 * such files from earlier releases (`files_read_through_session`, 2073), so
 * none ever exists that an earlier binary could read.
 */
export async function assertReadThroughFilesHiddenFromEarlierReleases(db: Database): Promise<void> {
  const [row] = await rawRows<{ hidden: boolean }>(
    db,
    sql`select exists (
      select 1 from pg_catalog.pg_policy p
      where p.polrelid = 'files'::regclass
        and p.polname = 'files_read_through_session'
        and not p.polpermissive
    ) as hidden`,
  );
  if (row?.hidden !== true) {
    throw new Error(
      "Recording excerpts are not kept until migration 2073_file_read_through_session_earlier_releases is applied",
    );
  }
}
