import type { ManagedAccount, Workspace } from "@opengeni/contracts";
import { eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  isTransactionHandle,
  rawRows,
  withRlsContext,
  withWorkspaceRls,
} from "../database";

export function mapAccount(row: typeof schema.managedAccounts.$inferSelect): ManagedAccount {
  return {
    id: row.id,
    name: row.name,
    externalSource: row.externalSource,
    externalId: row.externalId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Each workspace projection opens its own RLS scope. On a pool handle those are
 * independent transactions and may run concurrently. On a transaction handle
 * they are savepoints on one backend that share its transaction-local tenant
 * settings, so they must run one at a time: concurrent savepoints overwrite each
 * other's scope, and the first failure ends the caller's transaction while the
 * rest still issue SAVEPOINT on the released backend.
 */
export async function mapWorkspaceProjections<Row>(
  db: Database,
  rows: readonly Row[],
  project: (row: Row) => Promise<Workspace>,
): Promise<Workspace[]> {
  if (!isTransactionHandle(db)) return await Promise.all(rows.map(project));
  const workspaces: Workspace[] = [];
  for (const row of rows) workspaces.push(await project(row));
  return workspaces;
}

export async function workspaceControlProjection(
  db: Database,
  workspaceId: string,
): Promise<Workspace["inferenceControl"]> {
  const control = await findWorkspaceControlProjection(db, workspaceId);
  if (!control) throw new Error(`Workspace ${workspaceId} has no inference control`);
  return control;
}

async function findWorkspaceControlProjection(
  db: Database,
  workspaceId: string,
): Promise<Workspace["inferenceControl"] | null> {
  return await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    readWorkspaceControlProjection(scopedDb, workspaceId),
  );
}

/** The caller owns the workspace scope and its tenancy fence. */
export async function readWorkspaceControlProjection(
  db: Database,
  workspaceId: string,
): Promise<Workspace["inferenceControl"] | null> {
  const [control] = await db
    .select()
    .from(schema.workspaceInferenceControls)
    .where(eq(schema.workspaceInferenceControls.workspaceId, workspaceId))
    .limit(1);
  if (!control) return null;
  return {
    timer: control.timerId
      ? {
          id: control.timerId,
          action: control.timerAction as "pause" | "resume",
          dueAt: control.timerDueAt!.toISOString(),
          pauseForSeconds: control.timerPauseForSeconds,
        }
      : null,
    serverTime: new Date().toISOString(),
    state: control.workspaceState as "active" | "paused",
    revision: Number(control.revision),
    reason: control.reason,
    changedBy: control.changedBy,
    changedAt: control.changedAt?.toISOString() ?? null,
  };
}

export async function workspaceKindProjection(
  db: Database,
  row: Pick<typeof schema.workspaces.$inferSelect, "id" | "accountId">,
): Promise<Workspace["kind"]> {
  return await withRlsContext(db, { accountId: row.accountId, workspaceId: row.id }, (scopedDb) =>
    readWorkspaceKindProjection(scopedDb, row),
  );
}

/** The caller owns the workspace scope and its tenancy fence. */
export async function readWorkspaceKindProjection(
  db: Database,
  row: Pick<typeof schema.workspaces.$inferSelect, "id" | "accountId">,
): Promise<Workspace["kind"]> {
  const [kind] = await rawRows<{ kind: string }>(
    db,
    sql`select get_workspace_kind(${row.accountId}::uuid, ${row.id}::uuid) as kind`,
  );
  if (kind?.kind !== "personal" && kind?.kind !== "shared") {
    throw new Error(`Workspace ${row.id} has no canonical kind`);
  }
  return kind.kind;
}

export function mapWorkspace(
  row: typeof schema.workspaces.$inferSelect,
  inferenceControl: Workspace["inferenceControl"],
  kind: Workspace["kind"],
): Workspace {
  return {
    id: row.id,
    accountId: row.accountId,
    kind,
    name: row.name,
    slug: row.slug,
    externalSource: row.externalSource,
    externalId: row.externalId,
    agentInstructions: row.agentInstructions ?? null,
    settings: (row.settings ?? {}) as Record<string, unknown>,
    inferenceControl,
    defaultRigId: row.defaultRigId ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
