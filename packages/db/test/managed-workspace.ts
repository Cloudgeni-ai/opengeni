import { sql } from "drizzle-orm";
import { rawRows, withAccountRls, type Database } from "../src/database";

export async function isManagedWorkspace(
  db: Database,
  accountId: string,
  workspaceId: string,
): Promise<boolean> {
  const [row] = await withAccountRls(db, accountId, (tx) =>
    rawRows<{ found: number }>(
      tx,
      sql`select 1 as found from organization_managed_workspaces
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`,
    ),
  );
  return !!row;
}
