import type { ManagedAccount, Workspace } from "@opengeni/contracts";
import { and, desc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import { joinedWorkspaceIsNotPersonal } from "../personal-workspace-membership";
import {
  mapAccount,
  mapWorkspace,
  mapWorkspaceProjections,
  readWorkspaceControlProjection,
  readWorkspaceKindProjection,
  workspaceControlProjection,
  workspaceKindProjection,
} from "./rows";

export async function getWorkspace(db: Database, workspaceId: string): Promise<Workspace | null> {
  const [row] = await db
    .select()
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId))
    .limit(1);
  if (!row) return null;
  // Bootstrap metadata is not RLS-protected. It does not by itself establish
  // that the complete workspace is readable in the caller's database scope.
  return await withWorkspaceRls(db, row.id, async (scopedDb) => {
    const control = await readWorkspaceControlProjection(scopedDb, row.id);
    if (!control) return null;
    return mapWorkspace(row, control, await readWorkspaceKindProjection(scopedDb, row));
  });
}

/**
 * Only a workspace's settings, as {@link getWorkspace} maps them: one read
 * instead of its three, for callers that need nothing else. Null when the
 * workspace is absent or not visible.
 */
export async function getWorkspaceSettings(
  db: Database,
  workspaceId: string,
): Promise<Record<string, unknown> | null> {
  const [row] = await db
    .select({ settings: schema.workspaces.settings })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId))
    .limit(1);
  return row ? ((row.settings ?? {}) as Record<string, unknown>) : null;
}

export async function getManagedAccount(
  db: Database,
  accountId: string,
): Promise<ManagedAccount | null> {
  const [row] = await db
    .select()
    .from(schema.managedAccounts)
    .where(eq(schema.managedAccounts.id, accountId))
    .limit(1);
  return row ? mapAccount(row) : null;
}

export async function requireWorkspace(db: Database, workspaceId: string): Promise<Workspace> {
  const workspace = await getWorkspace(db, workspaceId);
  if (!workspace) {
    throw new Error(`Workspace not found: ${workspaceId}`);
  }
  return workspace;
}

export async function listWorkspacesForSubject(
  db: Database,
  subjectId: string,
  limit = 100,
): Promise<Workspace[]> {
  const rows = await db
    .select({ workspace: schema.workspaces })
    .from(schema.workspaceMemberships)
    .innerJoin(schema.workspaces, eq(schema.workspaceMemberships.workspaceId, schema.workspaces.id))
    .where(
      and(eq(schema.workspaceMemberships.subjectId, subjectId), joinedWorkspaceIsNotPersonal()),
    )
    .orderBy(desc(schema.workspaces.createdAt))
    .limit(limit);
  return await mapWorkspaceProjections(db, rows, async (row) =>
    mapWorkspace(
      row.workspace,
      await workspaceControlProjection(db, row.workspace.id),
      await workspaceKindProjection(db, row.workspace),
    ),
  );
}

/**
 * Complete organization-workspace inventory for an account-scoped caller.
 * Personal workspaces are excluded by the canonical organization-membership
 * pointer through one narrowly granted set-based database capability; the
 * public projection is therefore safely emitted as the current wire value
 * `kind: "shared"`.
 */
export async function listSharedWorkspacesForAccount(
  db: Database,
  accountId: string,
): Promise<Workspace[]> {
  const rows = await withRlsContext(db, { accountId, workspaceId: null }, async (scopedDb) => {
    return await scopedDb
      .select()
      .from(schema.workspaces)
      .where(
        and(
          eq(schema.workspaces.accountId, accountId),
          sql`${schema.workspaces.id} in (
            select workspace_id from list_organization_workspace_ids(${accountId}::uuid)
          )`,
        ),
      )
      .orderBy(desc(schema.workspaces.createdAt));
  });
  return await mapWorkspaceProjections(db, rows, async (row) =>
    mapWorkspace(row, await workspaceControlProjection(db, row.id), "shared"),
  );
}

export async function countWorkspacesForAccount(db: Database, accountId: string): Promise<number> {
  const [{ count } = { count: 0 }] = await db
    .select({
      count: sql<number>`count(*)::int`,
    })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.accountId, accountId));
  return Number(count);
}
