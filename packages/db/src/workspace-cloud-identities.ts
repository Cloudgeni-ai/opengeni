import { cloudIdentityNameKey } from "@opengeni/contracts";
import { and, asc, desc, eq, ne, sql, type AnyColumn } from "drizzle-orm";
import { type Database, withRlsContext } from "./database";
import { workspaceCloudIdentities } from "./schema";
import type { WorkspaceIntegrationScope } from "./workspace-integrations";

export type WorkspaceCloudIdentityRow = typeof workspaceCloudIdentities.$inferSelect;
export type WorkspaceCloudIdentityCloud = WorkspaceCloudIdentityRow["cloud"];

/**
 * The identity is its cloud's default and other identities of that cloud
 * remain: another one must become the default before it can be removed.
 * Nothing was removed.
 */
export class WorkspaceCloudIdentityDefaultInUseError extends Error {
  constructor() {
    super("Make another identity of this cloud the default before removing this one.");
    this.name = "WorkspaceCloudIdentityDefaultInUseError";
  }
}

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

/** Each cloud's own name: what an identity saved without a name shows as. */
export const WORKSPACE_CLOUD_NAMES = { aws: "AWS", azure: "Azure", gcp: "Google Cloud" } as const;

/**
 * Another identity of the cloud already shows as this name (its own, or the
 * cloud's when it has none), so the two could not be told apart where they
 * are chosen. Nothing was written.
 */
export class WorkspaceCloudIdentityNameTakenError extends Error {
  constructor(readonly shownName: string) {
    super(`Another identity of this cloud is already called ${shownName}.`);
    this.name = "WorkspaceCloudIdentityNameTakenError";
  }
}

/**
 * Throws `WorkspaceCloudIdentityNameTakenError` when one of `others` (the
 * cloud's other identities, read under its write lock) shows as the same
 * name as `name`, ignoring case and outer or repeated spaces.
 */
export function requireCloudIdentityNameFree(
  cloud: keyof typeof WORKSPACE_CLOUD_NAMES,
  name: string | null | undefined,
  others: readonly { name: string | null }[],
): void {
  const shown = (value: string | null | undefined) => value?.trim() || WORKSPACE_CLOUD_NAMES[cloud];
  const wanted = shown(name);
  const key = cloudIdentityNameKey(wanted);
  if (others.some((other) => cloudIdentityNameKey(shown(other.name)) === key)) {
    throw new WorkspaceCloudIdentityNameTakenError(wanted);
  }
}

/**
 * Serialize the writes to one cloud's identities in a workspace, so the
 * default checks (first identity, removing the default) never interleave.
 */
async function lockCloudIdentities(
  tx: Database,
  workspaceId: string,
  cloud: WorkspaceCloudIdentityCloud,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`workspace_cloud_identities:${workspaceId}:${cloud}`}, 0))`,
  );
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

/**
 * A workspace's identities for one cloud, or every cloud when `cloud` is
 * omitted: each cloud's default first, then the rest oldest first.
 */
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
        )
        .orderBy(
          desc(workspaceCloudIdentities.isDefault),
          asc(workspaceCloudIdentities.createdAt),
          asc(workspaceCloudIdentities.id),
        ),
    ),
  );
}

/**
 * One identity of `cloud`: the one with `identityId` when given (null when it
 * is gone or belongs to another cloud), otherwise the cloud's default.
 */
export async function getWorkspaceCloudIdentity(
  db: Database,
  scope: WorkspaceIntegrationScope,
  cloud: WorkspaceCloudIdentityCloud,
  options: { timeoutMs?: number; identityId?: string | null } = {},
): Promise<WorkspaceCloudIdentityRow | null> {
  const identityId = options.identityId ?? null;
  const [row] = await withBoundedRead(db, options.timeoutMs, (handle) =>
    withRlsContext(handle, scope, (scopedDb) =>
      scopedDb
        .select()
        .from(workspaceCloudIdentities)
        .where(
          and(
            eq(workspaceCloudIdentities.accountId, scope.accountId),
            eq(workspaceCloudIdentities.workspaceId, scope.workspaceId),
            eq(workspaceCloudIdentities.cloud, cloud),
            identityId
              ? eq(workspaceCloudIdentities.id, identityId)
              : eq(workspaceCloudIdentities.isDefault, true),
          ),
        )
        .limit(1),
    ),
  );
  return row ?? null;
}

/**
 * Create or update the cloud's default identity: what `PUT
 * /cloud-identities/{cloud}` has always done with the workspace's single
 * identity of that cloud.
 */
export async function upsertWorkspaceCloudIdentity(
  db: Database,
  input: WorkspaceIntegrationScope & {
    cloud: WorkspaceCloudIdentityCloud;
    settings: Record<string, unknown>;
    /** Omitted keeps the row's state (enabled for a new row), in the same write. */
    enabled?: boolean | undefined;
    /** Omitted keeps the row's name (none for a new row). */
    name?: string | null | undefined;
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
    await lockCloudIdentities(scopedDb, input.workspaceId, input.cloud);
    if (input.name !== undefined) {
      // The cloud's default is the identity written here; the others keep
      // their names.
      const others = await scopedDb
        .select({ name: workspaceCloudIdentities.name })
        .from(workspaceCloudIdentities)
        .where(
          and(
            eq(workspaceCloudIdentities.accountId, input.accountId),
            eq(workspaceCloudIdentities.workspaceId, input.workspaceId),
            eq(workspaceCloudIdentities.cloud, input.cloud),
            eq(workspaceCloudIdentities.isDefault, false),
          ),
        );
      requireCloudIdentityNameFree(input.cloud, input.name, others);
    }
    const values = {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      cloud: input.cloud,
      settings: input.settings,
      enabled: input.enabled ?? true,
      name: input.name ?? null,
      isDefault: true,
      createdBySubjectId: input.createdBySubjectId,
    };
    const changes = {
      settings: input.settings,
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      updatedAt: sql`now()`,
    };
    if (input.expectedUpdatedAt === null) {
      // Any unique conflict means the cloud already has its default (or, while
      // the one-row-per-cloud index remains, any identity).
      const [created] = await scopedDb
        .insert(workspaceCloudIdentities)
        .values(values)
        .onConflictDoNothing()
        .returning();
      if (!created) throw new WorkspaceCloudIdentityChangedError();
      return created;
    }
    if (input.expectedUpdatedAt) {
      const [updated] = await scopedDb
        .update(workspaceCloudIdentities)
        .set(changes)
        .where(
          and(
            eq(workspaceCloudIdentities.accountId, input.accountId),
            eq(workspaceCloudIdentities.workspaceId, input.workspaceId),
            eq(workspaceCloudIdentities.cloud, input.cloud),
            eq(workspaceCloudIdentities.isDefault, true),
            updatedAtIs(workspaceCloudIdentities.updatedAt, input.expectedUpdatedAt),
          ),
        )
        .returning();
      if (!updated) throw new WorkspaceCloudIdentityChangedError();
      return updated;
    }
    // The default-only index is the arbiter (with the one-row-per-cloud index
    // too, while it remains: both name the same row).
    const [row] = await scopedDb
      .insert(workspaceCloudIdentities)
      .values(values)
      .onConflictDoUpdate({
        target: [workspaceCloudIdentities.workspaceId, workspaceCloudIdentities.cloud],
        targetWhere: sql`is_default`,
        set: changes,
      })
      .returning();
    return row!;
  });
}

/**
 * Add another identity of `cloud`. The cloud's first identity is always its
 * default; `makeDefault` makes a later one the default in the same write.
 */
export async function createWorkspaceCloudIdentity(
  db: Database,
  input: WorkspaceIntegrationScope & {
    cloud: WorkspaceCloudIdentityCloud;
    name?: string | null | undefined;
    settings: Record<string, unknown>;
    enabled?: boolean | undefined;
    makeDefault?: boolean | undefined;
    /** Add it only as the cloud's first identity; otherwise throw `WorkspaceCloudIdentityChangedError`. */
    onlyIfFirst?: boolean | undefined;
    createdBySubjectId: string | null;
  },
): Promise<WorkspaceCloudIdentityRow> {
  return withRlsContext(db, input, async (scopedDb) => {
    await lockCloudIdentities(scopedDb, input.workspaceId, input.cloud);
    const sameCloud = and(
      eq(workspaceCloudIdentities.accountId, input.accountId),
      eq(workspaceCloudIdentities.workspaceId, input.workspaceId),
      eq(workspaceCloudIdentities.cloud, input.cloud),
    );
    const others = await scopedDb
      .select({ name: workspaceCloudIdentities.name })
      .from(workspaceCloudIdentities)
      .where(sameCloud);
    if (input.onlyIfFirst && others.length > 0) throw new WorkspaceCloudIdentityChangedError();
    requireCloudIdentityNameFree(input.cloud, input.name, others);
    let isDefault = true;
    if (input.makeDefault) {
      await scopedDb
        .update(workspaceCloudIdentities)
        .set({ isDefault: false, updatedAt: sql`now()` })
        .where(and(sameCloud, eq(workspaceCloudIdentities.isDefault, true)));
    } else {
      const [existing] = await scopedDb
        .select({ id: workspaceCloudIdentities.id })
        .from(workspaceCloudIdentities)
        .where(sameCloud)
        .limit(1);
      isDefault = !existing;
    }
    const [created] = await scopedDb
      .insert(workspaceCloudIdentities)
      .values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        cloud: input.cloud,
        name: input.name ?? null,
        settings: input.settings,
        enabled: input.enabled ?? true,
        isDefault,
        createdBySubjectId: input.createdBySubjectId,
      })
      .returning();
    return created!;
  });
}

/**
 * Change one identity of `cloud`: what is given, at the version the caller
 * read. `makeDefault` makes it the cloud's default (the previous default
 * stays, as an ordinary identity), in the same write.
 */
export async function updateWorkspaceCloudIdentity(
  db: Database,
  input: WorkspaceIntegrationScope & {
    cloud: WorkspaceCloudIdentityCloud;
    identityId: string;
    /**
     * The fields to change, merged into the saved settings in the same
     * write, so concurrent changes of other fields are kept.
     */
    settingsPatch?: Record<string, unknown> | undefined;
    name?: string | null | undefined;
    enabled?: boolean | undefined;
    makeDefault?: boolean | undefined;
    /** Otherwise throw `WorkspaceCloudIdentityChangedError`. */
    expectedUpdatedAt?: Date | undefined;
  },
): Promise<WorkspaceCloudIdentityRow> {
  return withRlsContext(db, input, async (scopedDb) => {
    await lockCloudIdentities(scopedDb, input.workspaceId, input.cloud);
    const sameCloud = and(
      eq(workspaceCloudIdentities.accountId, input.accountId),
      eq(workspaceCloudIdentities.workspaceId, input.workspaceId),
      eq(workspaceCloudIdentities.cloud, input.cloud),
    );
    const target = and(
      sameCloud,
      eq(workspaceCloudIdentities.id, input.identityId),
      input.expectedUpdatedAt
        ? updatedAtIs(workspaceCloudIdentities.updatedAt, input.expectedUpdatedAt)
        : undefined,
    );
    if (input.name !== undefined) {
      requireCloudIdentityNameFree(
        input.cloud,
        input.name,
        await scopedDb
          .select({ name: workspaceCloudIdentities.name })
          .from(workspaceCloudIdentities)
          .where(and(sameCloud, ne(workspaceCloudIdentities.id, input.identityId))),
      );
    }
    if (input.makeDefault) {
      // Only once the target is known to be the version read: a stale write
      // changes nothing.
      const [current] = await scopedDb
        .select({ id: workspaceCloudIdentities.id })
        .from(workspaceCloudIdentities)
        .where(target)
        .for("update");
      if (!current) throw new WorkspaceCloudIdentityChangedError();
      await scopedDb
        .update(workspaceCloudIdentities)
        .set({ isDefault: false, updatedAt: sql`now()` })
        .where(
          and(
            sameCloud,
            eq(workspaceCloudIdentities.isDefault, true),
            ne(workspaceCloudIdentities.id, input.identityId),
          ),
        );
    }
    const [updated] = await scopedDb
      .update(workspaceCloudIdentities)
      .set({
        ...(input.settingsPatch !== undefined
          ? {
              settings: sql`${workspaceCloudIdentities.settings} || ${JSON.stringify(input.settingsPatch)}::jsonb`,
            }
          : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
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
 * Remove the cloud's default identity, or the one with `identityId`. A
 * default with other identities of its cloud left is refused
 * (`WorkspaceCloudIdentityDefaultInUseError`).
 */
export async function deleteWorkspaceCloudIdentity(
  db: Database,
  scope: WorkspaceIntegrationScope,
  cloud: WorkspaceCloudIdentityCloud,
  /** Delete only this saved version; otherwise throw `WorkspaceCloudIdentityChangedError`. */
  expectedUpdatedAt?: Date,
  options: { identityId?: string } = {},
): Promise<boolean> {
  return withRlsContext(db, scope, async (scopedDb) => {
    await lockCloudIdentities(scopedDb, scope.workspaceId, cloud);
    const sameCloud = and(
      eq(workspaceCloudIdentities.accountId, scope.accountId),
      eq(workspaceCloudIdentities.workspaceId, scope.workspaceId),
      eq(workspaceCloudIdentities.cloud, cloud),
    );
    const [current] = await scopedDb
      .select({ id: workspaceCloudIdentities.id, isDefault: workspaceCloudIdentities.isDefault })
      .from(workspaceCloudIdentities)
      .where(
        and(
          sameCloud,
          options.identityId
            ? eq(workspaceCloudIdentities.id, options.identityId)
            : eq(workspaceCloudIdentities.isDefault, true),
          expectedUpdatedAt
            ? updatedAtIs(workspaceCloudIdentities.updatedAt, expectedUpdatedAt)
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
        .select({ id: workspaceCloudIdentities.id })
        .from(workspaceCloudIdentities)
        .where(and(sameCloud, ne(workspaceCloudIdentities.id, current.id)))
        .limit(1);
      if (other) throw new WorkspaceCloudIdentityDefaultInUseError();
    }
    const deleted = await scopedDb
      .delete(workspaceCloudIdentities)
      .where(and(sameCloud, eq(workspaceCloudIdentities.id, current.id)))
      .returning({ id: workspaceCloudIdentities.id });
    return deleted.length > 0;
  });
}
