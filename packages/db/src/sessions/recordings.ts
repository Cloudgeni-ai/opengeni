import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";

// ============================================================================
// Session recordings — the durable index for the "agent films itself proving
// the fix" loop. One row per recording; insert at start, update at
// finalize (available with the storage_key) or failure. Read-side feeds the
// list route + the signed-URL replay route (storage_key is the source of truth).
// ============================================================================

/**
 * Hard-delete a recording row. Used to DISCARD an on-turn recording that captured
 * NO computer-use activity (a plain text turn): the row was inserted at
 * `beginRecording` (state "recording") but the turn never drove the desktop, so it
 * is removed entirely rather than surfaced as a phantom recording or a failure. No
 * other table FK-references session_recordings, so the delete is self-contained.
 */
export async function deleteRecording(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    recordingId: string;
  },
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .delete(schema.sessionRecordings)
        .where(
          and(
            eq(schema.sessionRecordings.workspaceId, input.workspaceId),
            eq(schema.sessionRecordings.id, input.recordingId),
          ),
        );
    },
  );
}
