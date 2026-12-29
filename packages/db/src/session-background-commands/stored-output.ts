import { sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";
import type { SessionCommandIdentity } from "./identity";
import { type CommandOutputRow, type CommandOutputRows } from "./output-rows";

/**
 * Old command output that has moved to files in object storage
 * (docs/session-storage-lifecycle.md, "Old command output"), read together with
 * what is still in the database: the same rows, so the same text and cursors.
 */

/** One file with rows of the command. */
export type StoredCommandOutput = {
  objectKey: string;
  bytes: number;
  sha256: string;
  /** Of the command's own rows in it. */
  first: number;
  last: number;
  rows: number;
};

/** All of the command's rows in the file, oldest first. Throws when storage can't give them. */
export type ReadStoredCommandOutput = (
  file: StoredCommandOutput,
  commandId: string,
) => Promise<CommandOutputRow[]>;

/** A read stops with this to have a file fetched outside its transaction. */
export class StoredCommandOutputNeeded extends Error {
  constructor(
    readonly file: StoredCommandOutput,
    /** What the read comes to next, if it goes on that far. */
    readonly next: readonly StoredCommandOutput[],
  ) {
    super("command output is in object storage");
    this.name = "StoredCommandOutputNeeded";
  }
}

/** The command's moved files with rows from this sequence on, oldest first. */
export async function listStoredCommandOutput(
  tx: Database,
  input: SessionCommandIdentity,
  fromSequence: number,
): Promise<StoredCommandOutput[]> {
  return await rawRows<StoredCommandOutput>(
    tx,
    sql`select f.object_key as "objectKey", f.bytes::float8 as bytes, f.sha256,
        s.first_sequence as first, s.last_sequence as last, s.events as rows
      from session_command_output_spans s
      join session_command_output_files f on f.id = s.file_id
      where s.command_id = ${input.commandId}::uuid and s.workspace_id = ${input.workspaceId}::uuid
        and s.session_id = ${input.sessionId}::uuid and s.last_sequence >= ${fromSequence}
      order by s.first_sequence`,
  );
}

/** The database's rows and those of the files, as if none had moved. */
export function withStoredCommandOutput(
  database: CommandOutputRows,
  files: readonly StoredCommandOutput[],
  loaded: ReadonlyMap<string, readonly CommandOutputRow[]>,
): CommandOutputRows {
  if (files.length === 0) return database;
  const rowsOf = (file: StoredCommandOutput, order: readonly StoredCommandOutput[] = []) => {
    const rows = loaded.get(file.objectKey);
    if (rows) return rows;
    throw new StoredCommandOutputNeeded(
      file,
      order.slice(order.indexOf(file) + 1).filter((next) => !loaded.has(next.objectKey)),
    );
  };
  const newestFirst = [...files].sort((a, b) => b.last - a.last);
  return {
    async page(fromSequence, limit) {
      let rows = await database.page(fromSequence, limit);
      for (const file of files) {
        // This file and the later ones begin after everything that is asked for.
        if (rows.length > limit && rows[limit]!.sequence < file.first) break;
        rows = [...rowsOf(file, files).filter((row) => row.sequence >= fromSequence), ...rows]
          .sort((a, b) => a.sequence - b.sequence)
          .slice(0, limit + 1);
      }
      return rows;
    },
    async tail(fromSequence, limit) {
      let rows = await database.tail(fromSequence, limit);
      for (const file of newestFirst) {
        // This file and the later ones end before everything that is asked for. Files
        // can overlap, so this order isn't the one above turned round.
        if (rows.length > limit && rows[limit]!.sequence > file.last) break;
        rows = [...rowsOf(file, newestFirst).filter((row) => row.sequence >= fromSequence), ...rows]
          .sort((a, b) => b.sequence - a.sequence)
          .slice(0, limit + 1);
      }
      return rows;
    },
    async between(after, before, limit) {
      let count = await database.between(after, before, limit);
      for (const file of files) {
        if (file.last <= after || file.first >= before) continue;
        count +=
          file.first > after && file.last < before
            ? file.rows
            : rowsOf(file).filter((row) => row.sequence > after && row.sequence < before).length;
      }
      return limit === undefined ? count : Math.min(count, limit);
    },
  };
}
