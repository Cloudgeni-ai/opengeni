import type { ReadStoredCommandOutput } from "@opengeni/db/session-background-commands";
import { downloadWorkspaceArchiveSpool, type ObjectStorage } from "@opengeni/storage";
import { HTTPException } from "hono/http-exception";
import { readSessionEventFile } from "./session-event-file";

const unavailable = (commandId: string, cause?: unknown) =>
  new HTTPException(503, {
    message: `The older output of command ${commandId} can't be read right now. It isn't lost; try the same read again in a few minutes.`,
    cause,
  });

/**
 * Reads one command's rows from a file with old command output
 * (docs/session-storage-lifecycle.md, "Old command output"). When storage
 * can't give the file, the whole read fails: it is never answered as if the
 * command had printed less.
 */
export function storedCommandOutputReader(
  storage: ObjectStorage | null | undefined,
): ReadStoredCommandOutput {
  return async (file, commandId) => {
    if (!storage) throw unavailable(commandId);
    const spool = await downloadWorkspaceArchiveSpool(storage, file.objectKey, {
      bytes: file.bytes,
      sha256: file.sha256,
    }).catch((cause: unknown) => {
      throw unavailable(commandId, cause);
    });
    try {
      const rows: Awaited<ReturnType<ReadStoredCommandOutput>> = [];
      for await (const { sequence, row } of readSessionEventFile(spool.path)) {
        // Most rows are other commands', and needn't be parsed.
        if (!row.includes(commandId)) continue;
        const event = JSON.parse(row) as {
          payload: { commandId?: unknown };
          payload_codec_version: number | null;
        };
        if (event.payload.commandId !== commandId) continue;
        rows.push({
          sequence,
          payload: event.payload,
          payloadCodecVersion: event.payload_codec_version,
        });
      }
      if (rows.length !== file.rows) throw unavailable(commandId);
      return rows;
    } finally {
      await spool.dispose();
    }
  };
}
