import { sql } from "drizzle-orm";
import { rawRows, withRlsContext, type Database } from "./database";

type Scope = { accountId: string; workspaceId: string };

/**
 * Rolling deploys only. The release before collection and database audiences
 * (migration 1896, docs/app-server-code.md, "Data from shared accounts") keeps
 * shared-account data from guests by rows in `site_tool_data_sources`. While
 * its API pods still serve reads, a shared sync or server code that stores
 * shared-account data also records its target here (a collection, or "sql"
 * for the app's database), so those pods hold it to members who may use
 * vault secrets (stricter than members, never looser). Migration 1896's
 * trigger turns every such row into the members audience, so a row the
 * previous release writes is enforced by this release too. Remove this, the
 * trigger and the tables once no release before audiences runs.
 */
export async function markSharedDataForPreviousRelease(
  db: Database,
  scope: Scope,
  siteId: string,
  target: { collection: string } | "sql",
): Promise<void> {
  const stored = target === "sql" ? "sql" : `collection:${target.collection}`;
  await withRlsContext(db, scope, async (tx) => {
    await rawRows(
      tx,
      sql`insert into site_tool_data_sources
          (account_id, workspace_id, site_id, target, connector, route, shared)
        values (${scope.accountId}, ${scope.workspaceId}, ${siteId}, ${stored},
          'vault', 'vault', false)
        on conflict (workspace_id, site_id, target, connector, route) do nothing
        returning site_id`,
    );
  });
}
