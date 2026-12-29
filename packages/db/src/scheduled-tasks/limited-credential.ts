import { sql } from "drizzle-orm";
import { rawRows, withRlsContext, type Database } from "../database";

type TaskScope = { accountId: string; workspaceId: string; taskId: string };

/**
 * Once a credential limited to selected workspaces changes what a schedule
 * does, its runs keep that limit. A later edit doesn't lift it, because it may
 * leave the earlier change in place.
 */
export async function markScheduledTaskLimited(db: Database, input: TaskScope): Promise<void> {
  await withRlsContext(db, input, async (tx) => {
    await tx.execute(sql`UPDATE scheduled_tasks SET limited_credential = true
      WHERE account_id=${input.accountId}::uuid AND workspace_id=${input.workspaceId}::uuid
        AND id=${input.taskId}::uuid AND limited_credential IS DISTINCT FROM true`);
  });
}

/** Whether a limited credential changed what this schedule does. */
export async function readScheduledTaskLimited(db: Database, input: TaskScope): Promise<boolean> {
  return await withRlsContext(db, input, async (tx) => {
    const [task] = await rawRows<{ limited: boolean | null }>(
      tx,
      sql`SELECT limited_credential AS limited FROM scheduled_tasks
        WHERE account_id=${input.accountId}::uuid AND workspace_id=${input.workspaceId}::uuid
          AND id=${input.taskId}::uuid`,
    );
    return task?.limited === true;
  });
}
