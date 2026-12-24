import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";

/**
 * Live session authority epoch, for stamping viewer-facing claims (stream
 * tokens, viewer holders). Identity/epoch only; NULL when the session is not
 * visible in this workspace.
 */
export async function getSessionAuthorityEpoch(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<number | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await rawRows<{ epoch: number }>(
        scopedDb,
        sql`select authority_epoch::int as epoch from sessions
          where account_id = ${input.accountId}
            and workspace_id = ${input.workspaceId}
            and id = ${input.sessionId}`,
      );
      return row?.epoch ?? null;
    },
  );
}
