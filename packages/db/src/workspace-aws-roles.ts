import { and, eq, sql } from "drizzle-orm";
import { type Database, withRlsContext } from "./database";
import { workspaceAwsRoles } from "./schema";
import {
  updatedAtIs,
  withBoundedRead,
  WorkspaceCloudIdentityChangedError,
} from "./workspace-cloud-identities";
import type { WorkspaceIntegrationScope } from "./workspace-integrations";

export type WorkspaceAwsRoleRow = typeof workspaceAwsRoles.$inferSelect;

/** The role's federation changed since the caller read it; nothing was written. */
export class WorkspaceAwsRoleFederationChangedError extends Error {
  constructor(readonly expected: "external_id" | "web_identity") {
    super(`The workspace's AWS role no longer uses ${expected}.`);
    this.name = "WorkspaceAwsRoleFederationChangedError";
  }
}

/**
 * The workspace's AWS role. With `timeoutMs`, PostgreSQL ends each statement
 * at that bound, tenancy-lock wait included, so a read its caller gave up on
 * releases its connection. Pass the root database handle with it: the bound
 * applies to the transaction it opens.
 */
export async function getWorkspaceAwsRole(
  db: Database,
  scope: WorkspaceIntegrationScope,
  options: { timeoutMs?: number } = {},
): Promise<WorkspaceAwsRoleRow | null> {
  const read = (handle: Database) =>
    withRlsContext(handle, scope, async (scopedDb) => {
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
  return withBoundedRead(db, options.timeoutMs, read);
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
    /** Omitted keeps the row's lifetime (the default for a new row). */
    durationSeconds?: number | null | undefined;
    /** Omitted keeps the row's state (enabled for a new row), in the same write. */
    enabled?: boolean | undefined;
    /** Omitted keeps the row's federation (`external_id` for a new row). */
    federation?: "external_id" | "web_identity";
    /**
     * Update an existing row only while it still has this federation, in the
     * same statement; otherwise throw `WorkspaceAwsRoleFederationChangedError`.
     */
    onlyIfFederation?: "external_id" | "web_identity";
    /**
     * Update only the saved role whose `updatedAt` is still this, never
     * create one; null creates one only if none is saved. Otherwise throw
     * `WorkspaceCloudIdentityChangedError`.
     */
    expectedUpdatedAt?: Date | null | undefined;
    createdBySubjectId: string | null;
  },
): Promise<{ row: WorkspaceAwsRoleRow; created: boolean }> {
  return withRlsContext(db, input, async (scopedDb) => {
    const values = {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      roleArn: input.roleArn,
      externalId: input.externalId,
      region: input.region,
      durationSeconds: input.durationSeconds ?? null,
      enabled: input.enabled ?? true,
      ...(input.federation ? { federation: input.federation } : {}),
      createdBySubjectId: input.createdBySubjectId,
    };
    if (input.expectedUpdatedAt === null) {
      const [created] = await scopedDb
        .insert(workspaceAwsRoles)
        .values(values)
        .onConflictDoNothing({ target: workspaceAwsRoles.workspaceId })
        .returning();
      if (!created) throw new WorkspaceCloudIdentityChangedError();
      return { row: created, created: true };
    }
    if (input.expectedUpdatedAt) {
      const [updated] = await scopedDb
        .update(workspaceAwsRoles)
        .set({
          roleArn: input.roleArn,
          region: input.region,
          ...(input.durationSeconds !== undefined
            ? { durationSeconds: input.durationSeconds }
            : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.federation ? { federation: input.federation } : {}),
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(workspaceAwsRoles.accountId, input.accountId),
            eq(workspaceAwsRoles.workspaceId, input.workspaceId),
            updatedAtIs(workspaceAwsRoles.updatedAt, input.expectedUpdatedAt),
            ...(input.onlyIfFederation
              ? [eq(workspaceAwsRoles.federation, input.onlyIfFederation)]
              : []),
          ),
        )
        .returning();
      if (!updated) throw new WorkspaceCloudIdentityChangedError();
      return { row: updated, created: false };
    }
    const [row] = await scopedDb
      .insert(workspaceAwsRoles)
      .values(values)
      .onConflictDoUpdate({
        target: workspaceAwsRoles.workspaceId,
        set: {
          roleArn: input.roleArn,
          region: input.region,
          ...(input.durationSeconds !== undefined
            ? { durationSeconds: input.durationSeconds }
            : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.federation ? { federation: input.federation } : {}),
          updatedAt: sql`now()`,
        },
        ...(input.onlyIfFederation
          ? { setWhere: eq(workspaceAwsRoles.federation, input.onlyIfFederation) }
          : {}),
      })
      .returning();
    if (!row) throw new WorkspaceAwsRoleFederationChangedError(input.onlyIfFederation!);
    return { row: row!, created: row!.externalId === input.externalId };
  });
}

export async function deleteWorkspaceAwsRole(
  db: Database,
  scope: WorkspaceIntegrationScope,
  /** Delete only this saved version; otherwise throw `WorkspaceCloudIdentityChangedError`. */
  expectedUpdatedAt?: Date,
): Promise<boolean> {
  return withRlsContext(db, scope, async (scopedDb) => {
    const deleted = await scopedDb
      .delete(workspaceAwsRoles)
      .where(
        and(
          eq(workspaceAwsRoles.accountId, scope.accountId),
          eq(workspaceAwsRoles.workspaceId, scope.workspaceId),
          expectedUpdatedAt
            ? updatedAtIs(workspaceAwsRoles.updatedAt, expectedUpdatedAt)
            : undefined,
        ),
      )
      .returning({ id: workspaceAwsRoles.id });
    if (expectedUpdatedAt && deleted.length === 0) throw new WorkspaceCloudIdentityChangedError();
    return deleted.length > 0;
  });
}
