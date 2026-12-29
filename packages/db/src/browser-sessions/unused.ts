import { and, desc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext } from "../database";
import { completeBrowserSessionEnd, prepareBrowserSessionEnd } from "./end";
import { type BrowserSessionRow, loadBrowserSessionRow, lockBrowserSession } from "./rows";

/** Who ends an unused browser. Its completed end is the record that this
 * clean-up, and nobody else, removed the browser. */
const UNUSED_BROWSER_CLEANUP_ACTOR = "system:unused-browser-cleanup";

export type UnusedAgentBrowser = {
  accountId: string;
  workspaceId: string;
  browserSessionId: string;
};

/** False while the runtime's EXECUTE is withheld
 * (DEFERRED_RUNTIME_PRIVATE_ROUTINES) or the routine does not exist yet. */
export async function unusedAgentBrowserCleanupAvailable(db: Database): Promise<boolean> {
  const [grant] = await rawRows<{ granted: boolean | null }>(
    db,
    sql`select has_function_privilege(to_regprocedure(
      'opengeni_private.unused_agent_browsers_v1(bigint, integer, uuid)')::oid, 'EXECUTE')
      as granted`,
  );
  return grant?.granted === true;
}

/** Browsers of every workspace that may be removed now, least recently used
 * first. The rules are in the SQL routine (migration 2174). */
export async function listUnusedAgentBrowsers(
  db: Database,
  input: { idleSeconds: number; limit: number },
): Promise<UnusedAgentBrowser[]> {
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    browser_session_id: string;
  }>(
    db,
    sql`select account_id, workspace_id, browser_session_id
      from opengeni_private.unused_agent_browsers_v1(
        ${Math.floor(input.idleSeconds)}, ${input.limit})`,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    browserSessionId: row.browser_session_id,
  }));
}

/**
 * End one unused browser if every rule still holds while its row is locked:
 * using a browser takes the same lock, so a use either comes first and keeps
 * it, or finds it ended. Returns whether it ended.
 *
 * The machine is not asked. It removes the files of its ended browsers itself,
 * and stops one still running, when it next checks.
 */
export async function endUnusedAgentBrowser(
  db: Database,
  browser: UnusedAgentBrowser,
  input: { idleSeconds: number },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: browser.accountId, workspaceId: browser.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockBrowserSession(tx, browser.workspaceId, browser.browserSessionId);
        const eligible = await rawRows<{ browser_session_id: string }>(
          tx,
          sql`select browser_session_id from opengeni_private.unused_agent_browsers_v1(
            ${Math.floor(input.idleSeconds)}, 1, ${browser.browserSessionId}::uuid)`,
        );
        if (eligible.length !== 1) return false;
        const row = await loadBrowserSessionRow(tx, browser.workspaceId, browser.browserSessionId);
        if (!row) return false;
        const operation = { ...browser, operationId: crypto.randomUUID() };
        await prepareBrowserSessionEnd(tx, {
          ...operation,
          actorSubjectId: UNUSED_BROWSER_CLEANUP_ACTOR,
          expectedLifecycle: row.lifecycle,
          expectedControllerGeneration: row.controllerGeneration,
        });
        await completeBrowserSessionEnd(tx, {
          ...operation,
          expectedControllerGeneration: row.controllerGeneration,
        });
        return true;
      }),
  );
}

/** What to tell whoever asks for this ended browser when the clean-up removed
 * it, else null. */
export async function unusedBrowserRemovalMessage(
  db: Database,
  row: BrowserSessionRow,
): Promise<string | null> {
  if (row.lifecycle !== "ended") return null;
  const [removal] = await db
    .select({ settledAt: schema.interactionOperations.settledAt })
    .from(schema.interactionOperations)
    .where(
      and(
        eq(schema.interactionOperations.workspaceId, row.workspaceId),
        eq(schema.interactionOperations.resourceKind, "browser_session"),
        eq(schema.interactionOperations.resourceId, row.id),
        eq(schema.interactionOperations.kind, "end"),
        eq(schema.interactionOperations.state, "completed"),
        eq(schema.interactionOperations.actorSubjectId, UNUSED_BROWSER_CLEANUP_ACTOR),
      ),
    )
    .orderBy(desc(schema.interactionOperations.createdAt))
    .limit(1);
  if (!removal?.settledAt) return null;
  const day = (at: Date) => at.toISOString().slice(0, 10);
  return (
    `BrowserSession is not active: it was last used on ${day(row.lastUsedAt)} and was removed on ` +
    `${day(removal.settledAt)}, with its tabs and sign-ins, because it had gone unused. ` +
    "Open a new browser instead."
  );
}

export async function getUnusedBrowserRemovalMessage(
  db: Database,
  input: UnusedAgentBrowser,
): Promise<string | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const row = await loadBrowserSessionRow(scopedDb, input.workspaceId, input.browserSessionId);
      return row ? await unusedBrowserRemovalMessage(scopedDb, row) : null;
    },
  );
}
