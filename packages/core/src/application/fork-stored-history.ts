import { type SessionArchiveScope, sessionForkNeedsFiles, sessionHistoryFiles } from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { readSessionHistoryFile, sessionHistoryPages } from "../domain/session-history-file";
import { putStoredChatRowsBack, type StoredChatRowsDeps } from "../domain/stored-chat-rows";

/** The selected message's turn, then the rest of its history, and one more if a pass moved some. */
const MAX_ROUNDS = 4;

const HISTORY = {
  files: sessionHistoryFiles,
  pages: (path: string) => sessionHistoryPages(readSessionHistoryFile(path)),
};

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
  deps: StoredChatRowsDeps,
  source: SessionArchiveScope,
  fork: () => Promise<T>,
): Promise<T> {
  for (let round = 1; ; round += 1) {
    try {
      return await fork();
    } catch (error) {
      const needed = sessionForkNeedsFiles(error);
      if (!needed) throw error;
      if (round === MAX_ROUNDS) throw unavailable(error);
      await putStoredChatRowsBack(deps, source, needed, HISTORY, unavailable);
    }
  }
}
