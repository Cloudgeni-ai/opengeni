import { and, eq, inArray, sql } from "drizzle-orm";
import { rawRows, withRlsContext, type Database } from "./database";
import * as schema from "./schema";

/**
 * A control-worker absence proof, never a user-facing existence oracle.
 * Workspaces are unfiltered routing metadata. Sessions are FORCE-RLS: only a
 * verified tenant scope with no actor visibility restriction can prove absence.
 * A wrong account or a human/agent-scoped read stays unavailable. Database errors
 * propagate; a failed read is never deletion evidence.
 */
export async function isSessionDefinitivelyDeleted(
  db: Database,
  workspaceId: string,
  sessionId: string,
  expectedAccountId?: string,
): Promise<boolean> {
  const [workspace] = await db
    .select({ accountId: schema.workspaces.accountId })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId))
    .limit(1);
  if (!workspace) return true;
  if (expectedAccountId && expectedAccountId !== workspace.accountId) return false;
  return withRlsContext(db, { accountId: workspace.accountId, workspaceId }, async (scoped) => {
    const [scope] = await rawRows<{ subject: string | null }>(
      scoped,
      sql`select nullif(current_setting('opengeni.subject_id', true), '') as subject`,
    );
    if (!scope || scope.subject !== null) return false;
    const [session] = await scoped
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    return !session;
  });
}

/**
 * The same absence proof for many sessions at once: one workspace read for
 * all of them, then one scoped read per workspace. Returns the session ids
 * proven deleted. A row whose expected account differs from its workspace's
 * is never proven deleted; database errors propagate.
 */
export async function definitivelyDeletedSessions(
  db: Database,
  rows: ReadonlyArray<{ workspaceId: string; sessionId: string; accountId?: string | null }>,
): Promise<Set<string>> {
  const deleted = new Set<string>();
  if (rows.length === 0) return deleted;
  const byWorkspace = new Map<string, typeof rows>();
  for (const row of rows) {
    byWorkspace.set(row.workspaceId, [...(byWorkspace.get(row.workspaceId) ?? []), row]);
  }
  const workspaces = await db
    .select({ id: schema.workspaces.id, accountId: schema.workspaces.accountId })
    .from(schema.workspaces)
    .where(inArray(schema.workspaces.id, [...byWorkspace.keys()]));
  const accountOf = new Map(workspaces.map((workspace) => [workspace.id, workspace.accountId]));
  for (const [workspaceId, group] of byWorkspace) {
    const accountId = accountOf.get(workspaceId);
    if (accountId === undefined) {
      for (const row of group) deleted.add(row.sessionId);
      continue;
    }
    const candidates = group.filter((row) => !row.accountId || row.accountId === accountId);
    if (candidates.length === 0) continue;
    const present = await withRlsContext(db, { accountId, workspaceId }, async (scoped) => {
      const [scope] = await rawRows<{ subject: string | null }>(
        scoped,
        sql`select nullif(current_setting('opengeni.subject_id', true), '') as subject`,
      );
      if (!scope || scope.subject !== null) return null;
      const found = await scoped
        .select({ id: schema.sessions.id })
        .from(schema.sessions)
        .where(
          and(
            eq(schema.sessions.workspaceId, workspaceId),
            inArray(
              schema.sessions.id,
              candidates.map((row) => row.sessionId),
            ),
          ),
        );
      return new Set(found.map((session) => session.id));
    });
    if (present === null) continue;
    for (const row of candidates) if (!present.has(row.sessionId)) deleted.add(row.sessionId);
  }
  return deleted;
}
