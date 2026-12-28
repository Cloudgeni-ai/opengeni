import type { chatFiles, Database, SessionArchiveScope } from "@opengeni/db";
import { downloadWorkspaceArchiveSpool, type ObjectStorage } from "@opengeni/storage";

export type StoredChatRowsDeps = { db: Database; objectStorage?: ObjectStorage | null | undefined };

/**
 * Put the content of these files back in the rows it came from, for a reader
 * that needs it (docs/session-storage-lifecycle.md). `unavailable` is what the
 * reader gets when object storage can't give a file back.
 */
export async function putStoredChatRowsBack<Row>(
  deps: StoredChatRowsDeps,
  chat: SessionArchiveScope,
  needed: ReadonlySet<string>,
  kind: {
    files: Pick<ReturnType<typeof chatFiles<Row>>, "list" | "putBack">;
    pages: (path: string) => AsyncIterable<Row[]>;
  },
  unavailable: (cause?: unknown) => Error,
): Promise<{ calls: number; chars: number }> {
  const done = { calls: 0, chars: 0 };
  for (const file of await kind.files.list(deps.db, chat)) {
    if (!needed.has(file.id) || !file.movedAt) continue;
    if (!deps.objectStorage) throw unavailable();
    const spool = await downloadWorkspaceArchiveSpool(deps.objectStorage, file.objectKey, {
      bytes: file.bytes,
      sha256: file.sha256,
    }).catch((cause: unknown) => {
      throw unavailable(cause);
    });
    try {
      if (await kind.files.putBack(deps.db, chat, file, kind.pages(spool.path))) {
        done.calls += file.rows;
        done.chars += file.chars;
      }
    } finally {
      await spool.dispose();
    }
  }
  return done;
}
