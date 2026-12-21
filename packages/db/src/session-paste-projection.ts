import { sql } from "drizzle-orm";
import { rawRows, withRlsContext, type Database } from "./database";
import { lockTurnAttemptWriteFenceTx } from "./session-attempt-fence";
import type { sessionHistoryItems } from "./schema";

export type PasteProjection = NonNullable<
  typeof sessionHistoryItems.$inferSelect.pastedTextProjection
>;

/** Freeze only new occurrences, never canonical content, bytes or authorization.
 * A stale attempt cannot pin a choice or send its competing render. */
export async function pinHistoryPasteProjections(
  db: Database,
  scope: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    executionGeneration: number;
    attemptId: string;
  },
  additions: ReadonlyMap<string, PasteProjection>,
): Promise<boolean> {
  if (!additions.size) return true;
  return withRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scoped) =>
      scoped.transaction(async (tx) => {
        const fence = await lockTurnAttemptWriteFenceTx(tx, { ...scope, rowProjection: "event" });
        if (!fence.allowed) return false;
        const changed = await rawRows<{ id: string }>(
          tx,
          sql`
            update session_history_items h
            set pasted_text_projection = coalesce(h.pasted_text_projection, '{}'::jsonb) || p.value
            from jsonb_each(${JSON.stringify(Object.fromEntries(additions))}::jsonb) p
            where h.workspace_id = ${scope.workspaceId}::uuid
              and h.session_id = ${scope.sessionId}::uuid
              and h.id = p.key::uuid and h.active
              and not exists (
                select from jsonb_each(p.value) v
                where h.pasted_text_projection ? v.key
                  and h.pasted_text_projection -> v.key <> v.value
              )
            returning h.id`,
        );
        // Roll back the whole batch rather than use a partial projection.
        if (changed.length !== additions.size) throw new Error("History paste projection changed");
        return true;
      }),
  );
}
