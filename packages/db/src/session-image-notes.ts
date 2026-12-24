import { sql } from "drizzle-orm";
import { rawRows, withRlsContext, type Database } from "./database";
import type { sessionHistoryItems } from "./schema";
import { lockTurnAttemptWriteFenceTx } from "./session-attempt-fence";

export type HistoryImageNote = NonNullable<typeof sessionHistoryItems.$inferSelect.imageNote>;

/**
 * Send the images of these active history rows as a note from now on, so a
 * request that grew too large fits again. Every later request of the chat
 * reads the same rows, and a note is never taken back, so the history changes
 * once here and only grows after it. Returns how many rows are newly noted: a
 * caller that repeats until this is 0 always stops. Null when the attempt no
 * longer owns the turn; nothing is written then.
 */
export async function noteHistoryImages(
  db: Database,
  scope: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    executionGeneration: number;
    attemptId: string;
  },
  note: HistoryImageNote,
  rowIds: readonly string[],
): Promise<number | null> {
  return withRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scoped) =>
      scoped.transaction(async (tx) => {
        const fence = await lockTurnAttemptWriteFenceTx(tx, { ...scope, rowProjection: "event" });
        if (!fence.allowed) return null;
        if (rowIds.length === 0) return 0;
        const changed = await rawRows<{ id: string }>(
          tx,
          sql`
            update session_history_items h
            set image_note = ${note}
            from jsonb_array_elements_text(${JSON.stringify(rowIds)}::jsonb) noted(id)
            where h.workspace_id = ${scope.workspaceId}::uuid
              and h.session_id = ${scope.sessionId}::uuid
              and h.id = noted.id::uuid
              and h.active
              and h.image_note is null
            returning h.id`,
        );
        return changed.length;
      }),
  );
}

/**
 * Give a fork the image notes of the history it copied. The fork routine
 * copies rows at their position without this column, and the fork must send
 * what its source sent. Runs in the fork's transaction.
 */
export async function copyHistoryImageNotes(
  tx: Database,
  input: { accountId: string; workspaceId: string; fromSessionId: string; toSessionId: string },
): Promise<void> {
  if (input.fromSessionId === input.toSessionId) return;
  await tx.execute(sql`
    update session_history_items copied
    set image_note = source.image_note
    from session_history_items source
    where source.account_id = ${input.accountId}::uuid
      and source.workspace_id = ${input.workspaceId}::uuid
      and source.session_id = ${input.fromSessionId}::uuid
      and source.image_note is not null
      and copied.account_id = source.account_id
      and copied.workspace_id = source.workspace_id
      and copied.session_id = ${input.toSessionId}::uuid
      and copied.position = source.position
      and copied.image_note is null`);
}
