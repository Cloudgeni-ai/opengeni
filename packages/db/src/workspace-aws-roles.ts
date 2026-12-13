import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import { type Database, withRlsContext } from "./database";
import { workspaceAwsRoles } from "./schema";
import {
  requireCloudIdentityNameFree,
  updatedAtIs,
  withBoundedRead,
  WorkspaceCloudIdentityChangedError,
  WorkspaceCloudIdentityDefaultInUseError,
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
 * The workspace's default AWS role, or the one with `identityId` (null when
 * it is gone). With `timeoutMs`, PostgreSQL ends each statement at that
 * bound, tenancy-lock wait included, so a read its caller gave up on
 * releases its connection. Pass the root database handle with it: the bound
 * applies to the transaction it opens.
 */
export async function getWorkspaceAwsRole(
  db: Database,
  scope: WorkspaceIntegrationScope,
  options: { timeoutMs?: number; identityId?: string | null } = {},
): Promise<WorkspaceAwsRoleRow | null> {
  const identityId = options.identityId ?? null;
  const read = (handle: Database) =>
    withRlsContext(handle, scope, async (scopedDb) => {
      const [row] = await scopedDb
        .select()
        .from(workspaceAwsRoles)
        .where(
          and(
            eq(workspaceAwsRoles.accountId, scope.accountId),
            eq(workspaceAwsRoles.workspaceId, scope.workspaceId),
            identityId
              ? eq(workspaceAwsRoles.id, identityId)
              : eq(workspaceAwsRoles.isDefault, true),
          ),
        )
        .limit(1);
      return row ?? null;
    });
  return withBoundedRead(db, options.timeoutMs, read);
}

/** Every AWS role of the workspace: the default first, then the rest oldest first. */
export async function listWorkspaceAwsRoles(
  db: Database,
  scope: WorkspaceIntegrationScope,
  options: { timeoutMs?: number } = {},
): Promise<WorkspaceAwsRoleRow[]> {
  return withBoundedRead(db, options.timeoutMs, (handle) =>
    withRlsContext(handle, scope, (scopedDb) =>
      scopedDb
        .select()
        .from(workspaceAwsRoles)
        .where(
          and(
            eq(workspaceAwsRoles.accountId, scope.accountId),
            eq(workspaceAwsRoles.workspaceId, scope.workspaceId),
          ),
        )
        .orderBy(
          desc(workspaceAwsRoles.isDefault),
          asc(workspaceAwsRoles.createdAt),
          asc(workspaceAwsRoles.id),
        ),
    ),
  );
}

/**
 * Create or replace the workspace's default AWS role (what `PUT /aws-role`
 * and `PUT /cloud-identities/aws` have always done with the workspace's
 * single role). `externalId` is used only when the row is created; an
 * existing row keeps its external ID, so a customer's trust policy never has
 * to change when the role settings do.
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
    /** Omitted keeps the row's name (none for a new row). */
    name?: string | null | undefined;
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
    await lockAwsRoles(scopedDb, input.workspaceId);
    if (input.name !== undefined) {
      // The default is the role written here; the others keep their names.
      const others = await scopedDb
        .select({ name: workspaceAwsRoles.name })
        .from(workspaceAwsRoles)
        .where(
          and(
            eq(workspaceAwsRoles.accountId, input.accountId),
            eq(workspaceAwsRoles.workspaceId, input.workspaceId),
            eq(workspaceAwsRoles.isDefault, false),
          ),
        );
      requireCloudIdentityNameFree("aws", input.name, others);
    }
    const values = {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      roleArn: input.roleArn,
      externalId: input.externalId,
      region: input.region,
      durationSeconds: input.durationSeconds ?? null,
      enabled: input.enabled ?? true,
      ...(input.federation ? { federation: input.federation } : {}),
      name: input.name ?? null,
      isDefault: true,
      createdBySubjectId: input.createdBySubjectId,
    };
    if (input.expectedUpdatedAt === null) {
      // Any unique conflict means the workspace already has its default role
      // (or, while the one-role index remains, any role).
      const [created] = await scopedDb
        .insert(workspaceAwsRoles)
        .values(values)
        .onConflictDoNothing()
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
          ...(input.name !== undefined ? { name: input.name } : {}),
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(workspaceAwsRoles.accountId, input.accountId),
            eq(workspaceAwsRoles.workspaceId, input.workspaceId),
            eq(workspaceAwsRoles.isDefault, true),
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
        // The default-only index is the arbiter (with the one-role index too,
        // while it remains: both name the same row).
        target: workspaceAwsRoles.workspaceId,
        targetWhere: sql`is_default`,
        set: {
          roleArn: input.roleArn,
          region: input.region,
          ...(input.durationSeconds !== undefined
            ? { durationSeconds: input.durationSeconds }
            : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.federation ? { federation: input.federation } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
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
  /**
   * The role to remove; the default when omitted. A default with other roles
   * left is refused (`WorkspaceCloudIdentityDefaultInUseError`).
   */
  options: { identityId?: string } = {},
): Promise<boolean> {
  return withRlsContext(db, scope, async (scopedDb) => {
    await lockAwsRoles(scopedDb, scope.workspaceId);
    const workspace = and(
      eq(workspaceAwsRoles.accountId, scope.accountId),
      eq(workspaceAwsRoles.workspaceId, scope.workspaceId),
    );
    const [current] = await scopedDb
      .select({ id: workspaceAwsRoles.id, isDefault: workspaceAwsRoles.isDefault })
      .from(workspaceAwsRoles)
      .where(
        and(
          workspace,
          options.identityId
            ? eq(workspaceAwsRoles.id, options.identityId)
            : eq(workspaceAwsRoles.isDefault, true),
          expectedUpdatedAt
            ? updatedAtIs(workspaceAwsRoles.updatedAt, expectedUpdatedAt)
            : undefined,
        ),
      )
      .for("update");
    if (!current) {
      if (expectedUpdatedAt) throw new WorkspaceCloudIdentityChangedError();
      return false;
    }
    if (current.isDefault) {
      const [other] = await scopedDb
        .select({ id: workspaceAwsRoles.id })
        .from(workspaceAwsRoles)
        .where(and(workspace, ne(workspaceAwsRoles.id, current.id)))
        .limit(1);
      if (other) throw new WorkspaceCloudIdentityDefaultInUseError();
    }
    const deleted = await scopedDb
      .delete(workspaceAwsRoles)
      .where(and(workspace, eq(workspaceAwsRoles.id, current.id)))
      .returning({ id: workspaceAwsRoles.id });
    return deleted.length > 0;
  });
}

/**
 * Add another AWS role. The workspace's first role is always its default;
 * `makeDefault` makes a later one the default in the same write.
 */
export async function createWorkspaceAwsRole(
  db: Database,
  input: WorkspaceIntegrationScope & {
    name?: string | null | undefined;
    roleArn: string;
    externalId: string;
    region: string | null;
    durationSeconds?: number | null | undefined;
    enabled?: boolean | undefined;
    federation: "external_id" | "web_identity";
    makeDefault?: boolean | undefined;
    /** Add it only as the workspace's first role; otherwise throw `WorkspaceCloudIdentityChangedError`. */
    onlyIfFirst?: boolean | undefined;
    createdBySubjectId: string | null;
  },
): Promise<WorkspaceAwsRoleRow> {
  return withRlsContext(db, input, async (scopedDb) => {
    await lockAwsRoles(scopedDb, input.workspaceId);
    const workspace = and(
      eq(workspaceAwsRoles.accountId, input.accountId),
      eq(workspaceAwsRoles.workspaceId, input.workspaceId),
    );
    const others = await scopedDb
      .select({ name: workspaceAwsRoles.name })
      .from(workspaceAwsRoles)
      .where(workspace);
    if (input.onlyIfFirst && others.length > 0) throw new WorkspaceCloudIdentityChangedError();
    requireCloudIdentityNameFree("aws", input.name, others);
    let isDefault = true;
    if (input.makeDefault) {
      await scopedDb
        .update(workspaceAwsRoles)
        .set({ isDefault: false, updatedAt: sql`now()` })
        .where(and(workspace, eq(workspaceAwsRoles.isDefault, true)));
    } else {
      const [existing] = await scopedDb
        .select({ id: workspaceAwsRoles.id })
        .from(workspaceAwsRoles)
        .where(workspace)
        .limit(1);
      isDefault = !existing;
    }
    const [created] = await scopedDb
      .insert(workspaceAwsRoles)
      .values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        name: input.name ?? null,
        roleArn: input.roleArn,
        externalId: input.externalId,
        region: input.region,
        durationSeconds: input.durationSeconds ?? null,
        enabled: input.enabled ?? true,
        federation: input.federation,
        isDefault,
        createdBySubjectId: input.createdBySubjectId,
      })
      .returning();
    return created!;
  });
}

/**
 * Change one AWS role: what is given, at the version the caller read.
 * `makeDefault` makes it the default (the previous default stays, as an
 * ordinary role), in the same write. Its external ID never changes.
 */
export async function updateWorkspaceAwsRole(
  db: Database,
  input: WorkspaceIntegrationScope & {
    identityId: string;
    name?: string | null | undefined;
    roleArn?: string | undefined;
    region?: string | null | undefined;
    durationSeconds?: number | null | undefined;
    enabled?: boolean | undefined;
    federation?: "external_id" | "web_identity" | undefined;
    makeDefault?: boolean | undefined;
    /** Otherwise throw `WorkspaceCloudIdentityChangedError`. */
    expectedUpdatedAt?: Date | undefined;
    /**
     * Write only while the role still uses this federation; otherwise throw
     * `WorkspaceCloudIdentityChangedError`.
     */
    onlyIfFederation?: "external_id" | "web_identity" | undefined;
  },
): Promise<WorkspaceAwsRoleRow> {
  return withRlsContext(db, input, async (scopedDb) => {
    await lockAwsRoles(scopedDb, input.workspaceId);
    const workspace = and(
      eq(workspaceAwsRoles.accountId, input.accountId),
      eq(workspaceAwsRoles.workspaceId, input.workspaceId),
    );
    if (input.name !== undefined) {
      requireCloudIdentityNameFree(
        "aws",
        input.name,
        await scopedDb
          .select({ name: workspaceAwsRoles.name })
          .from(workspaceAwsRoles)
          .where(and(workspace, ne(workspaceAwsRoles.id, input.identityId))),
      );
    }
    const target = and(
      workspace,
      eq(workspaceAwsRoles.id, input.identityId),
      input.expectedUpdatedAt
        ? updatedAtIs(workspaceAwsRoles.updatedAt, input.expectedUpdatedAt)
        : undefined,
      input.onlyIfFederation ? eq(workspaceAwsRoles.federation, input.onlyIfFederation) : undefined,
    );
    if (input.makeDefault) {
      const [current] = await scopedDb
        .select({ id: workspaceAwsRoles.id })
        .from(workspaceAwsRoles)
        .where(target)
        .for("update");
      if (!current) throw new WorkspaceCloudIdentityChangedError();
      await scopedDb
        .update(workspaceAwsRoles)
        .set({ isDefault: false, updatedAt: sql`now()` })
        .where(
          and(
            workspace,
            eq(workspaceAwsRoles.isDefault, true),
            ne(workspaceAwsRoles.id, input.identityId),
          ),
        );
    }
    const [updated] = await scopedDb
      .update(workspaceAwsRoles)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.roleArn !== undefined ? { roleArn: input.roleArn } : {}),
        ...(input.region !== undefined ? { region: input.region } : {}),
        ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.federation !== undefined ? { federation: input.federation } : {}),
        ...(input.makeDefault ? { isDefault: true } : {}),
        updatedAt: sql`now()`,
      })
      .where(target)
      .returning();
    if (!updated) throw new WorkspaceCloudIdentityChangedError();
    return updated;
  });
}

/**
 * Serialize the writes to a workspace's AWS roles, so the default checks
 * (first role, removing the default) never interleave.
 */
async function lockAwsRoles(tx: Database, workspaceId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`workspace_aws_roles:${workspaceId}`}, 0))`,
  );
}
