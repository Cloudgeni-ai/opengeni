import { and, eq, sql, type AnyColumn } from "drizzle-orm";
import { type Database, withRlsContext } from "./database";
import { workspaceCloudIdentities } from "./schema";
import type { WorkspaceIntegrationScope } from "./workspace-integrations";

export type WorkspaceCloudIdentityRow = typeof workspaceCloudIdentities.$inferSelect;
export type WorkspaceCloudIdentityCloud = WorkspaceCloudIdentityRow["cloud"];

/**
 * The saved identity is not the one the caller read (changed or removed
 * since); nothing was written.
 */
export class WorkspaceCloudIdentityChangedError extends Error {
  constructor() {
    super("The workspace's cloud identity changed since it was read.");
    this.name = "WorkspaceCloudIdentityChangedError";
  }
}

/** `updated_at` as the API shows it (ISO, milliseconds) equals `expected`. */
export function updatedAtIs(column: AnyColumn, expected: Date) {
  return sql`date_trunc('milliseconds', ${column}) = ${expected.toISOString()}::timestamptz`;
}

/**
 * Runs `read` with each statement bounded by `timeoutMs`, tenancy-lock wait
 * included, so a read its caller gave up on releases its connection. Pass the
 * root database handle: the bound applies to the transaction it opens.
 */
export async function withBoundedRead<T>(
  db: Database,
  timeoutMs: number | undefined,
  read: (handle: Database) => Promise<T>,
): Promise<T> {
  if (timeoutMs === undefined) return read(db);
  return db.transaction(async (tx) => {
    const bounded = tx as unknown as Database;
    await bounded.execute(
      sql`select pg_catalog.set_config('statement_timeout', ${`${Math.max(1, Math.floor(timeoutMs))}ms`}, true)`,
    );
    return read(bounded);
  });
}

/** One workspace's identity for one cloud, or every cloud when `cloud` is omitted. */
export async function listWorkspaceCloudIdentities(
  db: Database,
  scope: WorkspaceIntegrationScope,
  options: { cloud?: WorkspaceCloudIdentityCloud; timeoutMs?: number } = {},
): Promise<WorkspaceCloudIdentityRow[]> {
  return withBoundedRead(db, options.timeoutMs, (handle) =>
    withRlsContext(handle, scope, (scopedDb) =>
      scopedDb
        .select()
        .from(workspaceCloudIdentities)
        .where(
          and(
            eq(workspaceCloudIdentities.accountId, scope.accountId),
            eq(workspaceCloudIdentities.workspaceId, scope.workspaceId),
            ...(options.cloud ? [eq(workspaceCloudIdentities.cloud, options.cloud)] : []),
          ),
        ),
    ),
  );
}

export async function getWorkspaceCloudIdentity(
  db: Database,
  scope: WorkspaceIntegrationScope,
  cloud: WorkspaceCloudIdentityCloud,
  options: { timeoutMs?: number } = {},
): Promise<WorkspaceCloudIdentityRow | null> {
  const [row] = await listWorkspaceCloudIdentities(db, scope, { ...options, cloud });
  return row ?? null;
}

export async function upsertWorkspaceCloudIdentity(
  db: Database,
  input: WorkspaceIntegrationScope & {
    cloud: WorkspaceCloudIdentityCloud;
    settings: Record<string, unknown>;
    /** Omitted keeps the row's state (enabled for a new row), in the same write. */
    enabled?: boolean | undefined;
    /**
     * Update only the saved identity whose `updatedAt` is still this, never
     * create one; null creates one only if none is saved. Otherwise throw
     * `WorkspaceCloudIdentityChangedError`.
     */
    expectedUpdatedAt?: Date | null | undefined;
    createdBySubjectId: string | null;
  },
): Promise<WorkspaceCloudIdentityRow> {
  return withRlsContext(db, input, async (scopedDb) => {
    const values = {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      cloud: input.cloud,
      settings: input.settings,
      enabled: input.enabled ?? true,
      createdBySubjectId: input.createdBySubjectId,
    };
    if (input.expectedUpdatedAt === null) {
      const [created] = await scopedDb
        .insert(workspaceCloudIdentities)
        .values(values)
        .onConflictDoNothing({
          target: [workspaceCloudIdentities.workspaceId, workspaceCloudIdentities.cloud],
        })
        .returning();
      if (!created) throw new WorkspaceCloudIdentityChangedError();
      return created;
    }
    if (input.expectedUpdatedAt) {
      const [updated] = await scopedDb
        .update(workspaceCloudIdentities)
        .set({
          settings: input.settings,
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(workspaceCloudIdentities.accountId, input.accountId),
            eq(workspaceCloudIdentities.workspaceId, input.workspaceId),
            eq(workspaceCloudIdentities.cloud, input.cloud),
            updatedAtIs(workspaceCloudIdentities.updatedAt, input.expectedUpdatedAt),
          ),
        )
        .returning();
      if (!updated) throw new WorkspaceCloudIdentityChangedError();
      return updated;
    }
    const [row] = await scopedDb
      .insert(workspaceCloudIdentities)
      .values(values)
      .onConflictDoUpdate({
        target: [workspaceCloudIdentities.workspaceId, workspaceCloudIdentities.cloud],
        set: {
          settings: input.settings,
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          updatedAt: sql`now()`,
        },
      })
      .returning();
    return row!;
  });
}

export async function deleteWorkspaceCloudIdentity(
  db: Database,
  scope: WorkspaceIntegrationScope,
  cloud: WorkspaceCloudIdentityCloud,
  /** Delete only this saved version; otherwise throw `WorkspaceCloudIdentityChangedError`. */
  expectedUpdatedAt?: Date,
): Promise<boolean> {
  return withRlsContext(db, scope, async (scopedDb) => {
    const deleted = await scopedDb
      .delete(workspaceCloudIdentities)
      .where(
        and(
          eq(workspaceCloudIdentities.accountId, scope.accountId),
          eq(workspaceCloudIdentities.workspaceId, scope.workspaceId),
          eq(workspaceCloudIdentities.cloud, cloud),
          expectedUpdatedAt
            ? updatedAtIs(workspaceCloudIdentities.updatedAt, expectedUpdatedAt)
            : undefined,
        ),
      )
      .returning({ id: workspaceCloudIdentities.id });
    if (expectedUpdatedAt && deleted.length === 0) throw new WorkspaceCloudIdentityChangedError();
    return deleted.length > 0;
  });
}
