import { and, eq, sql } from "drizzle-orm";
import { type Database, withRlsContext } from "./database";
import { workspaceAwsRoles } from "./schema";
import type { WorkspaceIntegrationScope } from "./workspace-integrations";

export type WorkspaceAwsRoleRow = typeof workspaceAwsRoles.$inferSelect;

export async function getWorkspaceAwsRole(
  db: Database,
  scope: WorkspaceIntegrationScope,
): Promise<WorkspaceAwsRoleRow | null> {
  return withRlsContext(db, scope, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(workspaceAwsRoles)
      .where(
        and(
          eq(workspaceAwsRoles.accountId, scope.accountId),
          eq(workspaceAwsRoles.workspaceId, scope.workspaceId),
        ),
      )
      .limit(1);
    return row ?? null;
  });
}

/**
 * Create or replace the workspace's AWS role. `externalId` is used only when
 * the row is created; an existing row keeps its external ID, so a customer's
 * trust policy never has to change when the role settings do.
 */
export async function upsertWorkspaceAwsRole(
  db: Database,
  input: WorkspaceIntegrationScope & {
    roleArn: string;
    externalId: string;
    region: string | null;
    durationSeconds: number | null;
    enabled: boolean;
    createdBySubjectId: string | null;
  },
): Promise<{ row: WorkspaceAwsRoleRow; created: boolean }> {
  return withRlsContext(db, input, async (scopedDb) => {
    const [row] = await scopedDb
      .insert(workspaceAwsRoles)
      .values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        roleArn: input.roleArn,
        externalId: input.externalId,
        region: input.region,
        durationSeconds: input.durationSeconds,
        enabled: input.enabled,
        createdBySubjectId: input.createdBySubjectId,
      })
      .onConflictDoUpdate({
        target: workspaceAwsRoles.workspaceId,
        set: {
          roleArn: input.roleArn,
          region: input.region,
          durationSeconds: input.durationSeconds,
          enabled: input.enabled,
          updatedAt: sql`now()`,
        },
      })
      .returning();
    return { row: row!, created: row!.externalId === input.externalId };
  });
}

export async function deleteWorkspaceAwsRole(
  db: Database,
  scope: WorkspaceIntegrationScope,
): Promise<boolean> {
  return withRlsContext(db, scope, async (scopedDb) => {
    const deleted = await scopedDb
      .delete(workspaceAwsRoles)
      .where(
        and(
          eq(workspaceAwsRoles.accountId, scope.accountId),
          eq(workspaceAwsRoles.workspaceId, scope.workspaceId),
        ),
      )
      .returning({ id: workspaceAwsRoles.id });
    return deleted.length > 0;
  });
}
