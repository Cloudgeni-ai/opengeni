import type { GitHubInstallationAuthorityKind, GitHubRepositoryScope } from "@opengeni/contracts";
import { and, asc, desc, eq, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import {
  CONNECTION_DISCONNECTED_AUDIT_ACTION,
  type DisconnectAuditActor,
  insertDisconnectAuditEventInScope,
} from "../disconnect-audit";
import { syncGitHubEventRoutes } from "../event-triggers/sources";
import { withLosslessContentWriteVersion } from "../lossless-json";

export type GitHubInstallation = {
  id: string;
  accountId: string;
  workspaceId: string;
  installationId: number;
  githubAccountId: number | null;
  accountLogin: string | null;
  accountType: string | null;
  repositoryScope: GitHubRepositoryScope;
  linkedBySubjectId: string | null;
  githubActorId: number | null;
  githubActorLogin: string | null;
  authorityKind: GitHubInstallationAuthorityKind | null;
  authorityCheckedAt: string | null;
  authorityExpiresAt: string | null;
  authorityNonce: string | null;
  createdAt: string;
  updatedAt: string;
};

export type GitHubInstallationAccess = GitHubInstallation & {
  repositoryIds: number[];
};

export class GitHubInstallationAuthorityCommitError extends Error {
  constructor() {
    super("GitHub installation authority expired before the binding transaction completed");
  }
}

const githubInstallationAuthorityMaxAgeMs = 10 * 60_000;

/**
 * True only for a binding created by the owner-authority transaction. Legacy
 * installation rows remain visible for audit/unlink, but can never make a
 * workspace healthy, enumerate repositories, or authorize a token mint.
 *
 * `authorityExpiresAt` is the expiry of the consumed proof, not of the durable
 * delegation. A binding remains delegated after that instant; GitHub's live
 * installation/repository checks govern its ongoing usability.
 */
export function hasAuditableGitHubInstallationAuthority(
  installation: GitHubInstallationAccess,
): boolean {
  return (
    installation.repositoryIds.length > 0 &&
    installation.repositoryIds.every((id) => Number.isSafeInteger(id) && id > 0) &&
    hasGitHubInstallationOwnerAuthority(installation)
  );
}

/**
 * The owner-authority proof of a binding, whatever its repository allowlist
 * currently holds. A binding with this proof follows GitHub's repository
 * selection for the installation (applyGitHubInstallationRepositoryObservation);
 * one that GitHub has left with no repositories is unusable until GitHub
 * shares some again, without needing a new proof.
 */
export function hasGitHubInstallationOwnerAuthority(installation: GitHubInstallation): boolean {
  const checkedAt = installation.authorityCheckedAt
    ? Date.parse(installation.authorityCheckedAt)
    : Number.NaN;
  const expiresAt = installation.authorityExpiresAt
    ? Date.parse(installation.authorityExpiresAt)
    : Number.NaN;
  const common =
    installation.repositoryScope === "selected" &&
    installation.githubAccountId !== null &&
    Number.isSafeInteger(installation.githubAccountId) &&
    installation.githubAccountId > 0 &&
    Boolean(installation.accountLogin) &&
    installation.githubActorId !== null &&
    Number.isSafeInteger(installation.githubActorId) &&
    installation.githubActorId > 0 &&
    Boolean(installation.githubActorLogin) &&
    Boolean(installation.linkedBySubjectId) &&
    Boolean(installation.authorityNonce) &&
    Number.isFinite(checkedAt) &&
    Number.isFinite(expiresAt) &&
    checkedAt < expiresAt;
  if (!common) {
    return false;
  }
  return installation.authorityKind === "personal_owner"
    ? installation.accountType === "User" &&
        installation.githubActorId === installation.githubAccountId
    : installation.authorityKind === "organization_owner" &&
        installation.accountType === "Organization";
}

export async function upsertGitHubInstallation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    installationId: number;
    accountLogin?: string | null;
    accountType?: string | null;
    linkedBySubjectId?: string | null;
    /** The deployment's event route secret: GitHub event routes are recomputed with it. */
    eventRouteSecret: Uint8Array | null;
  },
): Promise<GitHubInstallation> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .insert(schema.githubInstallations)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          installationId: input.installationId,
          accountLogin: input.accountLogin ?? null,
          accountType: input.accountType ?? null,
          linkedBySubjectId: input.linkedBySubjectId ?? null,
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
            ...(input.linkedBySubjectId !== undefined
              ? { linkedBySubjectId: input.linkedBySubjectId }
              : {}),
            updatedAt: new Date(),
          },
          // This legacy metadata helper cannot mutate an owner-authorized row.
          // New bindings use bindAuthorizedGitHubInstallationRepositories.
          setWhere: isNull(schema.githubInstallations.authorityNonce),
        })
        .returning();
      if (!row) {
        throw new Error("Failed to upsert GitHub installation");
      }
      await syncGitHubEventRoutes(scopedDb, input.workspaceId, input.eventRouteSecret);
      return mapGitHubInstallation(row);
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
): Promise<GitHubInstallationAccess> {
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
        return { ...mapGitHubInstallation(row), repositoryIds };
      }),
  );
}

export async function bindAuthorizedGitHubInstallationRepositories(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    installationId: number;
    githubAccountId: number;
    accountLogin: string | null;
    accountType: string | null;
    linkedBySubjectId: string;
    githubActorId: number;
    githubActorLogin: string;
    authorityKind: GitHubInstallationAuthorityKind;
    authorityCheckedAt: Date;
    authorityExpiresAt: Date;
    authorityNonce: string;
    repositoryIds: number[];
    /** The deployment's event route secret: GitHub event routes are recomputed with it. */
    eventRouteSecret: Uint8Array | null;
  },
): Promise<GitHubInstallationAccess | null> {
  if (!Number.isSafeInteger(input.installationId) || input.installationId <= 0) {
    throw new Error("GitHub installation id must be a positive safe integer");
  }
  if (!Number.isSafeInteger(input.githubAccountId) || input.githubAccountId <= 0) {
    throw new Error("GitHub account id must be a positive safe integer");
  }
  if (!Number.isSafeInteger(input.githubActorId) || input.githubActorId <= 0) {
    throw new Error("GitHub actor id must be a positive safe integer");
  }
  const authorityCheckedAtMs = input.authorityCheckedAt.getTime();
  const authorityExpiresAtMs = input.authorityExpiresAt.getTime();
  if (
    !Number.isFinite(authorityCheckedAtMs) ||
    !Number.isFinite(authorityExpiresAtMs) ||
    authorityCheckedAtMs >= authorityExpiresAtMs ||
    authorityExpiresAtMs - authorityCheckedAtMs > githubInstallationAuthorityMaxAgeMs ||
    !input.authorityNonce ||
    !input.githubActorLogin.trim() ||
    !input.accountLogin?.trim() ||
    !input.linkedBySubjectId.trim() ||
    (input.authorityKind !== "personal_owner" && input.authorityKind !== "organization_owner") ||
    (input.authorityKind === "personal_owner" &&
      (input.accountType !== "User" || input.githubActorId !== input.githubAccountId)) ||
    (input.authorityKind === "organization_owner" && input.accountType !== "Organization")
  ) {
    throw new Error("GitHub installation authority proof is invalid or expired");
  }
  const repositoryIds = [...new Set(input.repositoryIds)];
  if (
    repositoryIds.length === 0 ||
    repositoryIds.length !== input.repositoryIds.length ||
    repositoryIds.some((id) => !Number.isSafeInteger(id) || id <= 0)
  ) {
    throw new Error(
      "GitHub repository ids must be a nonempty, unique list of positive safe integers",
    );
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        await assertGitHubAuthorityWindowOpen(
          tx,
          input.authorityCheckedAt,
          input.authorityExpiresAt,
        );
        await tx
          .delete(schema.integrationOauthStateNonces)
          .where(
            and(
              eq(schema.integrationOauthStateNonces.workspaceId, input.workspaceId),
              lt(schema.integrationOauthStateNonces.expiresAt, input.authorityCheckedAt),
            ),
          );
        const consumed = await tx
          .insert(schema.integrationOauthStateNonces)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: input.linkedBySubjectId,
            nonce: input.authorityNonce,
            expiresAt: input.authorityExpiresAt,
            usedAt: input.authorityCheckedAt,
          })
          .onConflictDoNothing({
            target: schema.integrationOauthStateNonces.nonce,
          })
          .returning({ nonce: schema.integrationOauthStateNonces.nonce });
        if (consumed.length === 0) {
          return null;
        }

        // The proof's repository list was read before `authorityCheckedAt`. If
        // GitHub changed the binding's repositories since (a removal or a
        // newer list moved the fence past the proof), keep only proof
        // repositories the binding still has; the sync that follows the bind
        // adds any GitHub shares now. A repository GitHub removed within the
        // hold window stays out either way.
        const [existing] = await tx
          .select({ updatedAt: schema.githubInstallations.updatedAt })
          .from(schema.githubInstallations)
          .where(
            and(
              eq(schema.githubInstallations.workspaceId, input.workspaceId),
              eq(schema.githubInstallations.installationId, input.installationId),
            ),
          )
          .limit(1)
          .for("update");
        let boundRepositoryIds = repositoryIds;
        if (existing) {
          const held = await recentGitHubRepositoryRemovals(
            tx,
            input.workspaceId,
            input.installationId,
            input.authorityCheckedAt,
          );
          let current: Set<number> | null = null;
          if (existing.updatedAt.getTime() > authorityCheckedAtMs) {
            current = new Set(
              (
                await tx
                  .select({ repositoryId: schema.githubInstallationRepositories.repositoryId })
                  .from(schema.githubInstallationRepositories)
                  .where(
                    and(
                      eq(schema.githubInstallationRepositories.workspaceId, input.workspaceId),
                      eq(
                        schema.githubInstallationRepositories.installationId,
                        input.installationId,
                      ),
                    ),
                  )
              ).map((repository) => repository.repositoryId),
            );
          }
          boundRepositoryIds = repositoryIds.filter(
            (id) => !held.has(id) && (current === null || current.has(id)),
          );
        }

        const [row] = await tx
          .insert(schema.githubInstallations)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            installationId: input.installationId,
            githubAccountId: input.githubAccountId,
            accountLogin: input.accountLogin,
            accountType: input.accountType,
            repositoryScope: "selected",
            linkedBySubjectId: input.linkedBySubjectId,
            githubActorId: input.githubActorId,
            githubActorLogin: input.githubActorLogin,
            authorityKind: input.authorityKind,
            authorityCheckedAt: input.authorityCheckedAt,
            authorityExpiresAt: input.authorityExpiresAt,
            authorityNonce: input.authorityNonce,
          })
          .onConflictDoUpdate({
            target: [
              schema.githubInstallations.workspaceId,
              schema.githubInstallations.installationId,
            ],
            set: {
              accountId: input.accountId,
              githubAccountId: input.githubAccountId,
              accountLogin: input.accountLogin,
              accountType: input.accountType,
              repositoryScope: "selected",
              linkedBySubjectId: input.linkedBySubjectId,
              githubActorId: input.githubActorId,
              githubActorLogin: input.githubActorLogin,
              authorityKind: input.authorityKind,
              authorityCheckedAt: input.authorityCheckedAt,
              authorityExpiresAt: input.authorityExpiresAt,
              authorityNonce: input.authorityNonce,
              // `updated_at` is the binding's ordering fence for GitHub's
              // repository lists: a re-bind never moves it back.
              updatedAt: sql`greatest(${schema.githubInstallations.updatedAt}, ${input.authorityCheckedAt.toISOString()}::timestamptz)`,
            },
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
        for (let offset = 0; offset < boundRepositoryIds.length; offset += 1_000) {
          await tx.insert(schema.githubInstallationRepositories).values(
            boundRepositoryIds.slice(offset, offset + 1_000).map((repositoryId) => ({
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              installationId: input.installationId,
              repositoryId,
            })),
          );
        }
        // Recheck against the database clock after all writes. Throwing here
        // rolls the transaction back if the proof expired while it was being
        // committed, so no partial nonce or binding can survive.
        await assertGitHubAuthorityWindowOpen(
          tx,
          input.authorityCheckedAt,
          input.authorityExpiresAt,
        );
        await syncGitHubEventRoutes(tx, input.workspaceId, input.eventRouteSecret);
        return { ...mapGitHubInstallation(row), repositoryIds: boundRepositoryIds };
      }),
  );
}

async function assertGitHubAuthorityWindowOpen(
  tx: Database,
  checkedAt: Date,
  expiresAt: Date,
): Promise<void> {
  // postgres.js does not serialize JavaScript Date instances passed through
  // raw Drizzle SQL. Bind the already-validated ISO timestamp representation
  // and retain PostgreSQL's timestamptz/database-clock authority checks.
  const checkedAtIso = checkedAt.toISOString();
  const expiresAtIso = expiresAt.toISOString();
  const result = await tx.execute<{ valid: boolean }>(sql`
    select (
      ${checkedAtIso}::timestamptz <= clock_timestamp()
      and clock_timestamp() < ${expiresAtIso}::timestamptz
      and ${expiresAtIso}::timestamptz <= ${checkedAtIso}::timestamptz + interval '10 minutes'
    ) as valid
  `);
  if (result[0]?.valid !== true) {
    throw new GitHubInstallationAuthorityCommitError();
  }
}

export async function listGitHubInstallationsForWorkspace(
  db: Database,
  workspaceId: string,
): Promise<GitHubInstallation[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.githubInstallations)
      .where(eq(schema.githubInstallations.workspaceId, workspaceId))
      .orderBy(desc(schema.githubInstallations.updatedAt));
    return rows.map(mapGitHubInstallation);
  });
}

export async function listGitHubInstallationIdsForWorkspace(
  db: Database,
  workspaceId: string,
): Promise<number[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({ installationId: schema.githubInstallations.installationId })
      .from(schema.githubInstallations)
      .where(eq(schema.githubInstallations.workspaceId, workspaceId))
      .orderBy(desc(schema.githubInstallations.updatedAt));
    return rows.map((row) => row.installationId);
  });
}

export async function listGitHubInstallationAccessForWorkspace(
  db: Database,
  workspaceId: string,
): Promise<GitHubInstallationAccess[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [installations, repositories] = await Promise.all([
      scopedDb
        .select()
        .from(schema.githubInstallations)
        .where(eq(schema.githubInstallations.workspaceId, workspaceId))
        .orderBy(desc(schema.githubInstallations.updatedAt)),
      scopedDb
        .select({
          installationId: schema.githubInstallationRepositories.installationId,
          repositoryId: schema.githubInstallationRepositories.repositoryId,
        })
        .from(schema.githubInstallationRepositories)
        .where(eq(schema.githubInstallationRepositories.workspaceId, workspaceId)),
    ]);
    const repositoriesByInstallation = new Map<number, number[]>();
    for (const repository of repositories) {
      const ids = repositoriesByInstallation.get(repository.installationId) ?? [];
      ids.push(repository.repositoryId);
      repositoriesByInstallation.set(repository.installationId, ids);
    }
    return installations.map((installation) => ({
      ...mapGitHubInstallation(installation),
      repositoryIds: repositoriesByInstallation.get(installation.installationId) ?? [],
    }));
  });
}

export async function areGitHubRepositoriesAllowedForWorkspace(
  db: Database,
  workspaceId: string,
  installationId: number,
  repositoryIds: number[],
): Promise<boolean> {
  const requestedIds = [...new Set(repositoryIds)];
  if (requestedIds.length === 0) {
    return false;
  }
  const allowed = await listAllowedGitHubRepositoryIdsForWorkspace(
    db,
    workspaceId,
    installationId,
    requestedIds,
  );
  return allowed.length === requestedIds.length;
}

/** Per-repository decisions under the same workspace and audited installation
 * authority as the all-or-nothing allowlist check. Never grants installation
 * authority merely because a repository row exists. */
export async function listAllowedGitHubRepositoryIdsForWorkspace(
  db: Database,
  workspaceId: string,
  installationId: number,
  repositoryIds: number[],
): Promise<number[]> {
  const requestedIds = [...new Set(repositoryIds)];
  if (requestedIds.length === 0) return [];
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const allowedIds =
      (
        await allowedGitHubRepositoryIdsByInstallation(
          scopedDb,
          workspaceId,
          [installationId],
          requestedIds,
        )
      ).get(installationId) ?? new Set<number>();
    return requestedIds.filter((id) => allowedIds.has(id));
  });
}

/**
 * The requested repository ids each of these installations offers this
 * workspace now, read in the caller's workspace-scoped transaction: only
 * installations of the workspace with auditable authority count.
 */
export async function allowedGitHubRepositoryIdsByInstallation(
  scopedDb: Database,
  workspaceId: string,
  installationIds: readonly number[],
  repositoryIds: readonly number[],
): Promise<Map<number, Set<number>>> {
  const allowed = new Map<number, Set<number>>();
  if (installationIds.length === 0 || repositoryIds.length === 0) return allowed;
  const [installations, rows] = await Promise.all([
    scopedDb
      .select()
      .from(schema.githubInstallations)
      .where(
        and(
          eq(schema.githubInstallations.workspaceId, workspaceId),
          inArray(schema.githubInstallations.installationId, [...installationIds]),
        ),
      ),
    scopedDb
      .select({
        installationId: schema.githubInstallationRepositories.installationId,
        repositoryId: schema.githubInstallationRepositories.repositoryId,
      })
      .from(schema.githubInstallationRepositories)
      .where(
        and(
          eq(schema.githubInstallationRepositories.workspaceId, workspaceId),
          inArray(schema.githubInstallationRepositories.installationId, [...installationIds]),
          inArray(schema.githubInstallationRepositories.repositoryId, [...repositoryIds]),
        ),
      ),
  ]);
  for (const installation of installations) {
    const ids = rows
      .filter((row) => row.installationId === installation.installationId)
      .map((row) => row.repositoryId);
    if (
      !hasAuditableGitHubInstallationAuthority({
        ...mapGitHubInstallation(installation),
        repositoryIds: ids,
      })
    ) {
      continue;
    }
    allowed.set(installation.installationId, new Set(ids));
  }
  return allowed;
}

export async function deleteGitHubInstallationBinding(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    installationId: number;
    /** The deployment's event route secret: GitHub event routes are recomputed with it. */
    eventRouteSecret: Uint8Array | null;
    /** Who removed the installation from the workspace: audited in the same transaction. */
    audit?: DisconnectAuditActor | null;
    /**
     * The installation that replaces this one (a reinstall on the same GitHub
     * account). Its approval choices move to the replacement in the same
     * transaction; a choice already made there wins.
     */
    replacedByInstallationId?: number | undefined;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .delete(schema.githubInstallations)
        .where(
          and(
            eq(schema.githubInstallations.workspaceId, input.workspaceId),
            eq(schema.githubInstallations.installationId, input.installationId),
          ),
        )
        .returning({ id: schema.githubInstallations.id });
      await syncGitHubEventRoutes(scopedDb, input.workspaceId, input.eventRouteSecret);
      const replacedBy = input.replacedByInstallationId;
      const moved =
        rows.length > 0 && replacedBy !== undefined && replacedBy !== input.installationId
          ? await moveConnectorActionPoliciesInScope(scopedDb, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              fromConnectionId: `github-app:${input.installationId}`,
              toConnectionId: `github-app:${replacedBy}`,
              auditSubjectId: input.audit?.subjectId ?? null,
            })
          : null;
      if (input.audit && rows.length > 0) {
        await insertDisconnectAuditEventInScope(scopedDb, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          action: CONNECTION_DISCONNECTED_AUDIT_ACTION,
          actor: input.audit,
          target: {
            type: "github_installation",
            id: String(input.installationId),
            provider: "github",
            providerDomain: "github.com",
          },
          ...(moved
            ? {
                details: {
                  replacedByInstallationId: String(replacedBy),
                  approvalPoliciesMoved: moved.movedPolicyIds.length,
                  approvalPoliciesRemoved: moved.removedPolicyIds,
                },
              }
            : {}),
        });
      }
      return rows.length > 0;
    },
  );
}

/**
 * Moves one connection's approval choices to the connection that replaced it,
 * in the caller's scoped transaction, and removes them from the old one. A
 * choice already made on the new connection wins. Moved rows keep who created
 * and last changed them, and when; the actor doing the move is audited.
 */
async function moveConnectorActionPoliciesInScope(
  scopedDb: Database,
  input: {
    accountId: string;
    workspaceId: string;
    fromConnectionId: string;
    toConnectionId: string;
    auditSubjectId: string | null;
  },
): Promise<{ movedPolicyIds: string[]; removedPolicyIds: string[] }> {
  const fromConnection = and(
    eq(schema.connectorActionPolicies.workspaceId, input.workspaceId),
    eq(schema.connectorActionPolicies.connectionId, input.fromConnectionId),
  );
  const previous = await scopedDb
    .select()
    .from(schema.connectorActionPolicies)
    .where(fromConnection)
    .orderBy(asc(schema.connectorActionPolicies.id))
    .for("update");
  if (previous.length === 0) return { movedPolicyIds: [], removedPolicyIds: [] };
  const moved: Array<typeof schema.connectorActionPolicies.$inferSelect & { from: string }> = [];
  for (let offset = 0; offset < previous.length; offset += 128) {
    const batch = previous.slice(offset, offset + 128);
    const inserted = await scopedDb
      .insert(schema.connectorActionPolicies)
      .values(
        batch.map((policy) => ({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          connectionId: input.toConnectionId,
          serverId: policy.serverId,
          toolName: policy.toolName,
          actionName: policy.actionName,
          policy: policy.policy,
          createdBySubjectId: policy.createdBySubjectId,
          updatedBySubjectId: policy.updatedBySubjectId,
          createdAt: policy.createdAt,
          updatedAt: policy.updatedAt,
        })),
      )
      .onConflictDoNothing({
        target: [
          schema.connectorActionPolicies.workspaceId,
          schema.connectorActionPolicies.connectionId,
          schema.connectorActionPolicies.serverId,
          schema.connectorActionPolicies.toolName,
          schema.connectorActionPolicies.actionName,
        ],
      })
      .returning();
    const scope = (policy: { serverId: string; toolName: string; actionName: string }) =>
      JSON.stringify([policy.serverId, policy.toolName, policy.actionName]);
    const sources = new Map(batch.map((policy) => [scope(policy), policy.id]));
    for (const row of inserted) moved.push({ ...row, from: sources.get(scope(row))! });
  }
  const removed = await scopedDb
    .delete(schema.connectorActionPolicies)
    .where(fromConnection)
    .returning({ id: schema.connectorActionPolicies.id });
  if (input.auditSubjectId && moved.length > 0) {
    for (let offset = 0; offset < moved.length; offset += 128)
      await scopedDb.insert(schema.auditEvents).values(
        moved.slice(offset, offset + 128).map((row) =>
          withLosslessContentWriteVersion(
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              subjectId: input.auditSubjectId!,
              action: "connector.action.policy_changed",
              targetType: "connector_action_policy",
              targetId: row.id,
              metadata: {
                connectionId: row.connectionId,
                serverId: row.serverId,
                toolName: row.toolName,
                actionName: row.actionName,
                policy: row.policy,
                version: row.version,
                previousPolicy: null,
                previousVersion: null,
                movedFromConnectionId: input.fromConnectionId,
                movedFromPolicyId: row.from,
              },
            },
            "metadata",
            "metadataCodecVersion",
          ),
        ),
      );
  }
  return {
    movedPolicyIds: moved.map((row) => row.id),
    removedPolicyIds: removed.map((row) => row.id),
  };
}

/**
 * Every workspace bound to one GitHub App installation, across accounts (the
 * installation lane of migration 1293: only that installation's binding rows
 * are visible). Used to apply a verified GitHub webhook to each workspace;
 * the writes then run in each workspace's own RLS scope.
 */
export async function listGitHubInstallationBindingWorkspaces(
  db: Database,
  installationId: number,
): Promise<Array<{ accountId: string; workspaceId: string }>> {
  if (!Number.isSafeInteger(installationId) || installationId <= 0) return [];
  return await db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await tx.execute(
      sql`select set_config('opengeni.github_installation_id', ${String(installationId)}, true)`,
    );
    const rows = await tx
      .select({
        accountId: schema.githubInstallations.accountId,
        workspaceId: schema.githubInstallations.workspaceId,
      })
      .from(schema.githubInstallations)
      .where(eq(schema.githubInstallations.installationId, installationId))
      .orderBy(schema.githubInstallations.workspaceId);
    // A caller's outer transaction must not keep the installation lane open.
    await tx.execute(sql`select set_config('opengeni.github_installation_id', '', true)`);
    return rows;
  });
}

/**
 * How long a repository GitHub reported removed from an installation stays
 * out of the lists read after the removal (GitHub's list can lag its webhook).
 */
export const GITHUB_REMOVED_REPOSITORY_HOLD_MS = 5 * 60_000;

/**
 * Repositories GitHub reported removed from this binding too recently for a
 * list read at `observedAt` to add back, with their removal times. Markers
 * past the window are dropped.
 */
async function recentGitHubRepositoryRemovals(
  scopedDb: Database,
  workspaceId: string,
  installationId: number,
  observedAt: Date,
): Promise<Map<number, Date>> {
  const binding = and(
    eq(schema.githubInstallationRepositoryRemovals.workspaceId, workspaceId),
    eq(schema.githubInstallationRepositoryRemovals.installationId, installationId),
  );
  const holdStart = new Date(observedAt.getTime() - GITHUB_REMOVED_REPOSITORY_HOLD_MS);
  await scopedDb
    .delete(schema.githubInstallationRepositoryRemovals)
    .where(and(binding, lte(schema.githubInstallationRepositoryRemovals.removedAt, holdStart)));
  const rows = await scopedDb
    .select({
      repositoryId: schema.githubInstallationRepositoryRemovals.repositoryId,
      removedAt: schema.githubInstallationRepositoryRemovals.removedAt,
    })
    .from(schema.githubInstallationRepositoryRemovals)
    .where(binding);
  return new Map(rows.map((row) => [row.repositoryId, row.removedAt]));
}

/**
 * What Opengeni learned from GitHub about one installation's repositories.
 *
 * - `mirror`: the complete list GitHub returned for the installation, read at
 *   `observedAt` (taken before the request was sent). It replaces the
 *   workspace's allowlist, adding repositories GitHub now shares (for an
 *   "All repositories" installation, every new repository) and dropping the
 *   rest. A list read before the binding last changed is ignored, so a slow
 *   or cached read never undoes a newer bind, removal or list.
 * - `remove`: repositories GitHub reported as no longer shared (or "all", for
 *   a deleted installation). Removals apply at once, whatever their order,
 *   fence out any list read before them, and keep the repositories out of
 *   lists read within `GITHUB_REMOVED_REPOSITORY_HOLD_MS` after them.
 */
export type GitHubInstallationRepositoryObservation =
  | { kind: "mirror"; repositoryIds: readonly number[]; observedAt: Date }
  | { kind: "remove"; repositoryIds: readonly number[] | "all"; observedAt: Date };

export type GitHubInstallationRepositoryObservationResult = {
  /** False when a mirror was older than the binding and left it unchanged. */
  applied: boolean;
  /**
   * Set when a list named repositories a recent removal still holds out:
   * when the first of those holds ends, a list read again can add it.
   */
  heldUntil?: Date;
  changed: boolean;
  added: number[];
  removed: number[];
  repositoryIds: number[];
};

/**
 * Bring one workspace's allowlist for an installation in line with GitHub.
 *
 * Only a binding made with an owner-authority proof follows GitHub's list:
 * the owner who bound the installation delegated "the repositories this
 * installation shares", and GitHub's later selection is that delegation.
 * GitHub's removals narrow every binding, including legacy rows without a
 * proof. The proof, its audit fields and the binding's lifecycle checks are
 * untouched. A workspace never gains a repository GitHub does not list for the
 * installation. Returns null when the workspace has no such binding (or, for
 * a list, no owner proof).
 */
export async function applyGitHubInstallationRepositoryObservation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    installationId: number;
    observation: GitHubInstallationRepositoryObservation;
  },
): Promise<GitHubInstallationRepositoryObservationResult | null> {
  const { observation } = input;
  const observedAtMs = observation.observedAt.getTime();
  if (!Number.isFinite(observedAtMs)) {
    throw new Error("GitHub repository observation time is invalid");
  }
  const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select()
        .from(schema.githubInstallations)
        .where(
          and(
            eq(schema.githubInstallations.workspaceId, input.workspaceId),
            eq(schema.githubInstallations.installationId, input.installationId),
          ),
        )
        .limit(1)
        .for("update");
      // Only an owner-proved binding follows GitHub's list; GitHub's
      // removals narrow every binding.
      if (
        !row ||
        (observation.kind === "mirror" &&
          !hasGitHubInstallationOwnerAuthority(mapGitHubInstallation(row)))
      ) {
        return null;
      }
      const current = (
        await scopedDb
          .select({ repositoryId: schema.githubInstallationRepositories.repositoryId })
          .from(schema.githubInstallationRepositories)
          .where(
            and(
              eq(schema.githubInstallationRepositories.workspaceId, input.workspaceId),
              eq(schema.githubInstallationRepositories.installationId, input.installationId),
            ),
          )
      ).map((repository) => repository.repositoryId);
      const currentSet = new Set(current);
      // GitHub sends a webhook after its change, and a bind's proof read its list
      // before the bind: a list read at or after the fence is at least as new.
      if (observation.kind === "mirror" && observedAtMs < row.updatedAt.getTime()) {
        return {
          applied: false,
          changed: false,
          added: [],
          removed: [],
          repositoryIds: [...current].sort((left, right) => left - right),
        };
      }
      let target: Set<number>;
      let heldUntilMs: number | null = null;
      if (observation.kind === "mirror") {
        // GitHub's list can lag its own webhook: a repository it reported
        // removed is not added back by a list read within the hold window.
        const held = await recentGitHubRepositoryRemovals(
          scopedDb,
          input.workspaceId,
          input.installationId,
          observation.observedAt,
        );
        target = new Set(observation.repositoryIds.filter((id) => validId(id) && !held.has(id)));
        for (const id of observation.repositoryIds) {
          const removedAt = held.get(id);
          if (!removedAt) continue;
          const until = removedAt.getTime() + GITHUB_REMOVED_REPOSITORY_HOLD_MS;
          if (heldUntilMs === null || until < heldUntilMs) heldUntilMs = until;
        }
      } else if (observation.repositoryIds === "all") {
        target = new Set();
      } else {
        const removed = new Set(observation.repositoryIds);
        target = new Set(current.filter((id) => !removed.has(id)));
      }
      const removed = current.filter((id) => !target.has(id));
      const added = [...target].filter((id) => !currentSet.has(id));
      for (let offset = 0; offset < removed.length; offset += 1_000) {
        await scopedDb
          .delete(schema.githubInstallationRepositories)
          .where(
            and(
              eq(schema.githubInstallationRepositories.workspaceId, input.workspaceId),
              eq(schema.githubInstallationRepositories.installationId, input.installationId),
              inArray(
                schema.githubInstallationRepositories.repositoryId,
                removed.slice(offset, offset + 1_000),
              ),
            ),
          );
      }
      for (let offset = 0; offset < added.length; offset += 1_000) {
        await scopedDb
          .insert(schema.githubInstallationRepositories)
          .values(
            added.slice(offset, offset + 1_000).map((repositoryId) => ({
              accountId: row.accountId,
              workspaceId: input.workspaceId,
              installationId: input.installationId,
              repositoryId,
            })),
          )
          .onConflictDoNothing();
      }
      if (observation.kind === "remove" && observation.repositoryIds !== "all") {
        const removedIds = [...new Set(observation.repositoryIds.filter(validId))];
        for (let offset = 0; offset < removedIds.length; offset += 1_000) {
          await scopedDb
            .insert(schema.githubInstallationRepositoryRemovals)
            .values(
              removedIds.slice(offset, offset + 1_000).map((repositoryId) => ({
                accountId: row.accountId,
                workspaceId: input.workspaceId,
                installationId: input.installationId,
                repositoryId,
                removedAt: observation.observedAt,
              })),
            )
            .onConflictDoUpdate({
              target: [
                schema.githubInstallationRepositoryRemovals.workspaceId,
                schema.githubInstallationRepositoryRemovals.installationId,
                schema.githubInstallationRepositoryRemovals.repositoryId,
              ],
              set: {
                removedAt: sql`greatest(${schema.githubInstallationRepositoryRemovals.removedAt}, excluded.removed_at)`,
              },
            });
        }
      }
      const changed = removed.length > 0 || added.length > 0;
      // `updated_at` is the binding's ordering fence: a mirror read before it
      // is ignored, and repository lists cached before it are re-read from
      // GitHub on every API replica. A removal always advances it, so a list
      // read before the removal can never restore the repository. The fence
      // moves just past the removal: a list read in the same millisecond may
      // predate it, so the removal wins the tie.
      const fenceAtMs = observation.kind === "remove" ? observedAtMs + 1 : observedAtMs;
      if ((changed || observation.kind === "remove") && fenceAtMs > row.updatedAt.getTime()) {
        await scopedDb
          .update(schema.githubInstallations)
          .set({ updatedAt: new Date(fenceAtMs) })
          .where(eq(schema.githubInstallations.id, row.id));
      }
      return {
        applied: true,
        changed,
        added: added.sort((left, right) => left - right),
        removed: removed.sort((left, right) => left - right),
        repositoryIds: [...target].sort((left, right) => left - right),
        ...(heldUntilMs === null ? {} : { heldUntil: new Date(heldUntilMs) }),
      };
    },
  );
}

function mapGitHubInstallation(
  row: typeof schema.githubInstallations.$inferSelect,
): GitHubInstallation {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    installationId: row.installationId,
    githubAccountId: row.githubAccountId,
    accountLogin: row.accountLogin,
    accountType: row.accountType,
    repositoryScope: row.repositoryScope as GitHubRepositoryScope,
    linkedBySubjectId: row.linkedBySubjectId,
    githubActorId: row.githubActorId,
    githubActorLogin: row.githubActorLogin,
    authorityKind: row.authorityKind as GitHubInstallationAuthorityKind | null,
    authorityCheckedAt: row.authorityCheckedAt?.toISOString() ?? null,
    authorityExpiresAt: row.authorityExpiresAt?.toISOString() ?? null,
    authorityNonce: row.authorityNonce,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
