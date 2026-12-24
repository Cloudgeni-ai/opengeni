/** Setup writes and row reads for organizations, workspaces, machines and Sites, for tests that check what the product stored. */
import { type Workspace } from "@opengeni/contracts";
import { and, eq, isNull, sql } from "drizzle-orm";
import * as schema from "../../src/schema";
import { rawRows, setSubjectRlsContext, withRlsContext, type Database } from "../../src/database";
import { syncGitHubEventRoutes } from "../../src/event-triggers/sources";
import {
  recordSitePlatformUsageInTransaction,
  type SitePlatformScope,
  type SitePlatformUsageChange,
  type SitePlatformUsageRecord,
} from "../../src/site-platform";
import { getSiteSqlDatabase, type SiteSqlDatabase, type SiteSqlScope } from "../../src/site-sql";
import { type ProviderVaultItemMirror } from "../../src/vaults";
import { requireWorkspace } from "../../src/workspaces/workspaces";

export async function ensureOrganizationUserSetupIntent(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    invitationId: string;
    tokenDigest: string;
    expiresAt: string;
  },
): Promise<{ status: "pending" | "completed" }> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select ensure_organization_user_setup_intent(
          ${JSON.stringify(input)}::jsonb
        ) as result`,
      );
      const result = row?.result as { status?: unknown } | undefined;
      if (result?.status !== "pending" && result?.status !== "completed") {
        throw new Error("Organization user setup intent returned an invalid result");
      }
      return { status: result.status };
    },
  );
}

/**
 * Create one shared workspace through the direct managed-human organization
 * control plane. Organization authority is rechecked inside the lifecycle
 * function, the operation id is replay-safe, and no operational
 * workspace_memberships row is created for the actor.
 */
export async function createOrganizationSharedWorkspace(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    name: string;
    slug?: string | null;
    agentInstructions?: string | null;
    operationId: string;
  },
): Promise<Workspace> {
  return await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    return await withRlsContext(
      txDb,
      { accountId: input.organizationId, workspaceId: null },
      async (scopedDb) => {
        await setSubjectRlsContext(scopedDb, input.actorSubjectId);
        const [result] = await rawRows<{ result: { workspaceId?: unknown } }>(
          scopedDb,
          sql`select create_organization_shared_workspace(
            ${input.organizationId}::uuid,
            ${input.actorSubjectId},
            ${input.name},
            ${input.slug ?? null},
            ${input.agentInstructions ?? null},
            ${input.operationId}::uuid
          ) as result`,
        );
        const workspaceId = result?.result?.workspaceId;
        if (typeof workspaceId !== "string") {
          throw new Error("Organization shared-workspace creation returned no workspace id");
        }
        return await requireWorkspace(scopedDb, workspaceId);
      },
    );
  });
}

export async function setEnrollmentWentOffline(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    reason: string;
  },
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .update(schema.enrollments)
        .set({
          wentOfflineAt: new Date(),
          wentOfflineReason: input.reason,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
          ),
        );
    },
  );
}

/** Record platform usage for one workspace in its own transaction. */
export async function recordSitePlatformUsage(
  db: Database,
  scope: SitePlatformScope,
  change: SitePlatformUsageChange,
): Promise<SitePlatformUsageRecord> {
  return await withRlsContext(
    db,
    scope,
    async (tx) => await recordSitePlatformUsageInTransaction(tx, scope, change),
  );
}

/** Turn a Site's database on or off; the definitions and data are kept either way. */
export async function setSiteSqlEnabled(
  db: Database,
  scope: SiteSqlScope,
  enabled: boolean,
  actor: string,
): Promise<SiteSqlDatabase> {
  await withRlsContext(db, scope, async (tx) => {
    await rawRows(
      tx,
      sql`insert into site_sql_databases
          (account_id, workspace_id, site_id, enabled, created_by, updated_by)
        values (${scope.accountId}, ${scope.workspaceId}, ${scope.siteId}, ${enabled}, ${actor}, ${actor})
        on conflict (workspace_id, site_id) do update set
          enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = now()
        returning site_id`,
    );
    await rawRows(
      tx,
      sql`insert into site_sql_usage (account_id, workspace_id, site_id)
        values (${scope.accountId}, ${scope.workspaceId}, ${scope.siteId})
        on conflict (workspace_id, site_id) do nothing
        returning site_id`,
    );
  });
  const database = await getSiteSqlDatabase(db, scope);
  if (!database) throw new Error("Site SQL database was not stored");
  return database;
}

/**
 * Replace a connected vault's metadata mirror with one complete inventory
 * (at most `VAULT_LIMITS.itemsPerVault` items; more is refused with
 * `provider_inventory_incomplete` and the old mirror kept). Items missing
 * from `items` are removed, and the vault's cache epoch advances (0789).
 */
export async function upsertProviderVaultItems(
  db: Database,
  context: { accountId: string; workspaceId: string | null; subjectId: string },
  input: { vaultId: string; contentVersion: string | null; items: ProviderVaultItemMirror[] },
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: context.accountId, workspaceId: context.workspaceId },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, context.subjectId);
      await scopedDb.execute(
        sql`select upsert_provider_vault_items(${input.vaultId}::uuid, ${input.contentVersion},
          ${JSON.stringify(input.items)}::jsonb, null::jsonb)`,
      );
    },
  );
}

export async function bindGitHubInstallationRepositories(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    installationId: number;
    accountLogin?: string | null;
    accountType?: string | null;
    linkedBySubjectId: string;
    repositoryIds: number[];
    /** The deployment's event route secret: GitHub event routes are recomputed with it. */
    eventRouteSecret: Uint8Array | null;
  },
) {
  if (!Number.isSafeInteger(input.installationId) || input.installationId <= 0) {
    throw new Error("GitHub installation id must be a positive safe integer");
  }
  const repositoryIds = [...new Set(input.repositoryIds)];
  if (
    repositoryIds.length === 0 ||
    repositoryIds.some((id) => !Number.isSafeInteger(id) || id <= 0)
  ) {
    throw new Error("GitHub repository ids must contain at least one positive safe integer");
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const [row] = await tx
          .insert(schema.githubInstallations)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            installationId: input.installationId,
            accountLogin: input.accountLogin ?? null,
            accountType: input.accountType ?? null,
            repositoryScope: "selected",
            linkedBySubjectId: input.linkedBySubjectId,
          })
          .onConflictDoUpdate({
            target: [
              schema.githubInstallations.workspaceId,
              schema.githubInstallations.installationId,
            ],
            set: {
              accountId: input.accountId,
              accountLogin: input.accountLogin ?? null,
              accountType: input.accountType ?? null,
              repositoryScope: "selected",
              linkedBySubjectId: input.linkedBySubjectId,
              updatedAt: new Date(),
            },
            // Preserve the immutable authority + allowlist audit boundary.
            setWhere: isNull(schema.githubInstallations.authorityNonce),
          })
          .returning();
        if (!row) {
          throw new Error("Failed to bind GitHub installation");
        }
        await tx
          .delete(schema.githubInstallationRepositories)
          .where(
            and(
              eq(schema.githubInstallationRepositories.workspaceId, input.workspaceId),
              eq(schema.githubInstallationRepositories.installationId, input.installationId),
            ),
          );
        for (let offset = 0; offset < repositoryIds.length; offset += 1_000) {
          await tx.insert(schema.githubInstallationRepositories).values(
            repositoryIds.slice(offset, offset + 1_000).map((repositoryId) => ({
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              installationId: input.installationId,
              repositoryId,
            })),
          );
        }
        await syncGitHubEventRoutes(tx, input.workspaceId, input.eventRouteSecret);
        return { ...row, repositoryIds };
      }),
  );
}
