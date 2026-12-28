import {
  type ChatFile,
  type Database,
  putSessionHistoryBack,
  type SessionArchiveScope,
  sessionForkNeedsFiles,
  sessionHistoryFiles,
} from "@opengeni/db";
import { downloadWorkspaceArchiveSpool, type ObjectStorage } from "@opengeni/storage";
import { HTTPException } from "hono/http-exception";
import { readSessionHistoryFile, sessionHistoryPages } from "../domain/session-history-file";

/** What was put back stays, so a file is only needed again if a pass moved it just then. */
const ROUNDS_PER_FILE = 3;

const unavailable = (cause?: unknown) =>
  new HTTPException(503, {
    message: "This chat's older history can't be read right now. Try again later.",
    cause,
  });

/**
 * Fork a chat whose old model history may be in object storage
 * (docs/session-storage-lifecycle.md, "Old model history"). The database names
 * the files that hold items the fork copies. They are put back in the source
 * chat first, and the fork runs again.
 */
export async function forkWithStoredHistory<T>(
  deps: { db: Database; objectStorage?: ObjectStorage | null | undefined },
  source: SessionArchiveScope,
  fork: () => Promise<T>,
): Promise<T> {
  const rounds = new Map<string, number>();
  for (;;) {
    try {
      return await fork();
    } catch (error) {
      const needed = sessionForkNeedsFiles(error);
      if (!needed) throw error;
      for (const id of needed) {
        const round = (rounds.get(id) ?? 0) + 1;
        if (round > ROUNDS_PER_FILE) throw unavailable(error);
        rounds.set(id, round);
      }
      for (const file of await sessionHistoryFiles.list(deps.db, source)) {
        if (needed.has(file.id)) await putBack(deps, source, file);
      }
    }
  }
}

async function putBack(
  deps: { db: Database; objectStorage?: ObjectStorage | null | undefined },
  source: SessionArchiveScope,
  file: ChatFile,
): Promise<void> {
  if (!deps.objectStorage) throw unavailable();
  const spool = await downloadWorkspaceArchiveSpool(deps.objectStorage, file.objectKey, {
    bytes: file.bytes,
    sha256: file.sha256,
  }).catch((cause: unknown) => {
    throw unavailable(cause);
  });
  try {
    await putSessionHistoryBack(
      deps.db,
      source,
      file,
      sessionHistoryPages(readSessionHistoryFile(spool.path)),
    );
  } finally {
    await spool.dispose();
  }
}
