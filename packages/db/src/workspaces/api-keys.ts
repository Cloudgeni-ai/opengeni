import {
  type ApiKey,
  type OrganizationAccessPolicy,
  type Permission,
  type UpdateOrganizationApiKeyRequest,
  organizationAccessPolicyToStore,
} from "@opengeni/contracts";
import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import {
  OrganizationApiKeyChangedError,
  organizationApiKeyAllowsWorkspace,
  organizationApiKeyPolicyProjection,
  readOrganizationApiKeyWorkspaceScopes,
  replaceOrganizationApiKeyWorkspaceScope,
  sameOrganizationKeyAccess,
  validateOrganizationApiKeyWorkspaceScope,
} from "../organization-api-key-access";
import {
  OrganizationServiceAccountNotFoundError,
  OrganizationServiceAccountRoleError,
  effectiveKeyPermissions,
  insertOrganizationServiceAccount,
  lockOrganizationServiceAccount,
  permissionsBeyondServiceAccountRole,
  serviceAccountsForKeys,
} from "../organization-service-accounts";
import { nestedPostgresSqlState } from "../persistence-errors";
import { personalApiKeyAccess } from "../personal-api-keys";
import { withHolder } from "../sandbox/lease-types";

export async function createApiKey(
  db: Database,
  input: {
    accountId: string;
    workspaceId?: string | null;
    name: string;
    description?: string | null;
    prefix: string;
    keyHash: string;
    permissions: Permission[];
    expiresAt?: Date | null;
    credentialKind?: schema.ApiKeyCredentialKind;
  },
): Promise<ApiKey> {
  const workspaceId = input.workspaceId ?? null;
  const credentialKind = input.credentialKind ?? (workspaceId ? "workspace" : "legacy_account");
  return await withRlsContext(db, { accountId: input.accountId, workspaceId }, async (scopedDb) => {
    const [row] = await scopedDb
      .insert(schema.apiKeys)
      .values({
        accountId: input.accountId,
        workspaceId,
        name: input.name,
        description: input.description ?? null,
        credentialKind,
        prefix: input.prefix,
        keyHash: input.keyHash,
        permissions: input.permissions,
        expiresAt: input.expiresAt ?? null,
      })
      .returning();
    if (!row) {
      throw new Error("Failed to create API key");
    }
    return mapApiKey(row);
  });
}

export class OrganizationApiKeyLimitExceededError extends Error {
  constructor(readonly limit: number) {
    super(`API key limit reached (${limit})`);
    this.name = "OrganizationApiKeyLimitExceededError";
  }
}

/**
 * Create an explicitly proven organization key under one account-scoped lock.
 * An authenticating organization key may open exactly one temporary overlap
 * slot at the configured cap so it can create a replacement before revocation.
 */
export async function createOrganizationApiKey(
  db: Database,
  input: {
    accountId: string;
    name: string;
    description?: string | null;
    prefix: string;
    keyHash: string;
    permissions: Permission[];
    expiresAt?: Date | null;
    maxActiveKeys?: number | null;
    rotationSourceApiKeyId?: string | null;
    policy?: OrganizationAccessPolicy;
    /** The holder; omitted creates a service account named after the key. */
    serviceAccountId?: string | null;
    createdBySubjectId?: string | null;
  },
): Promise<ApiKey> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: null },
    async (scopedDb) => {
      const policy = input.policy ? organizationAccessPolicyToStore(input.policy) : undefined;
      const storedPermissions = policy?.permissions ?? input.permissions;
      const effective = effectiveKeyPermissions({
        permissions: storedPermissions,
        permissionMode: policy ? "explicit" : "legacy",
      });
      // A key creating a key (rotation) keeps it with the same service account.
      const [rotationHolder] =
        !input.serviceAccountId && input.rotationSourceApiKeyId
          ? await scopedDb
              .select({ serviceAccountId: schema.apiKeys.serviceAccountId })
              .from(schema.apiKeys)
              .where(
                and(
                  eq(schema.apiKeys.accountId, input.accountId),
                  eq(schema.apiKeys.id, input.rotationSourceApiKeyId),
                ),
              )
          : [];
      const holderId = input.serviceAccountId ?? rotationHolder?.serviceAccountId ?? null;
      const serviceAccount = holderId
        ? await lockOrganizationServiceAccount(scopedDb, input.accountId, holderId)
        : await insertOrganizationServiceAccount(scopedDb, {
            accountId: input.accountId,
            name: input.name,
            description: input.description ?? null,
            // Least privilege: admin only when the key needs it.
            role:
              permissionsBeyondServiceAccountRole("member", effective).length > 0
                ? "admin"
                : "member",
            createdBySubjectId: input.createdBySubjectId ?? null,
          });
      const beyond = permissionsBeyondServiceAccountRole(serviceAccount.role, effective);
      if (beyond.length > 0) throw new OrganizationServiceAccountRoleError(beyond);
      if (policy)
        await validateOrganizationApiKeyWorkspaceScope(
          scopedDb,
          input.accountId,
          policy.workspaceScope,
        );
      if (input.maxActiveKeys !== null && input.maxActiveKeys !== undefined) {
        await scopedDb.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`organization-api-key:${input.accountId}`}, 0))`,
        );
        const activePredicate = and(
          eq(schema.apiKeys.accountId, input.accountId),
          isNull(schema.apiKeys.workspaceId),
          eq(schema.apiKeys.credentialKind, "organization"),
          isNull(schema.apiKeys.revokedAt),
          or(isNull(schema.apiKeys.expiresAt), gt(schema.apiKeys.expiresAt, new Date())),
        );
        const [{ count } = { count: 0 }] = await scopedDb
          .select({ count: sql<number>`count(*)::int` })
          .from(schema.apiKeys)
          .where(activePredicate);
        const activeCount = Number(count);
        let rotationOverlapAllowed = false;
        if (activeCount === input.maxActiveKeys && input.rotationSourceApiKeyId) {
          const [rotationSource] = await scopedDb
            .select({ id: schema.apiKeys.id })
            .from(schema.apiKeys)
            .where(and(activePredicate, eq(schema.apiKeys.id, input.rotationSourceApiKeyId)))
            .limit(1);
          rotationOverlapAllowed = Boolean(rotationSource);
        }
        if (activeCount >= input.maxActiveKeys && !rotationOverlapAllowed) {
          throw new OrganizationApiKeyLimitExceededError(input.maxActiveKeys);
        }
      }

      const [row] = await scopedDb
        .insert(schema.apiKeys)
        .values({
          accountId: input.accountId,
          workspaceId: null,
          credentialKind: "organization",
          name: input.name,
          description: input.description ?? null,
          prefix: input.prefix,
          keyHash: input.keyHash,
          permissions: storedPermissions,
          permissionMode: policy ? "explicit" : "legacy",
          workspaceScope: policy?.workspaceScope.kind ?? "all",
          serviceAccountId: serviceAccount.id,
          expiresAt: input.expiresAt ?? null,
        })
        .returning();
      if (!row) throw new Error("Failed to create organization API key");
      if (policy)
        await replaceOrganizationApiKeyWorkspaceScope(
          scopedDb,
          input.accountId,
          row.id,
          policy.workspaceScope,
        );
      return {
        ...mapApiKey(
          row,
          policy?.workspaceScope.kind === "selected" ? policy.workspaceScope.workspaceIds : [],
        ),
        serviceAccount: {
          id: serviceAccount.id,
          name: serviceAccount.name,
          role: serviceAccount.role,
        },
      };
    },
  );
}

export async function listApiKeys(db: Database, workspaceId: string): Promise<ApiKey[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.apiKeys)
      .where(eq(schema.apiKeys.workspaceId, workspaceId))
      .orderBy(desc(schema.apiKeys.createdAt));
    return rows.map((row) => mapApiKey(row));
  });
}

export async function listOrganizationApiKeys(db: Database, accountId: string): Promise<ApiKey[]> {
  return await withRlsContext(db, { accountId, workspaceId: null }, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.apiKeys)
      .where(
        and(
          eq(schema.apiKeys.accountId, accountId),
          isNull(schema.apiKeys.workspaceId),
          eq(schema.apiKeys.credentialKind, "organization"),
        ),
      )
      .orderBy(desc(schema.apiKeys.createdAt))
      .for("share");
    const scopes = await readOrganizationApiKeyWorkspaceScopes(scopedDb, rows);
    const holders = await serviceAccountsForKeys(scopedDb, rows);
    return rows.map((row) => withHolder(mapApiKey(row, scopes.get(row.id)), row, holders));
  });
}

export async function getOrganizationApiKey(
  db: Database,
  accountId: string,
  keyId: string,
): Promise<ApiKey | null> {
  return withRlsContext(db, { accountId, workspaceId: null }, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.apiKeys)
      .where(
        and(
          eq(schema.apiKeys.accountId, accountId),
          eq(schema.apiKeys.id, keyId),
          isNull(schema.apiKeys.workspaceId),
          eq(schema.apiKeys.credentialKind, "organization"),
        ),
      )
      .for("share");
    if (!row) return null;
    const scopes = await readOrganizationApiKeyWorkspaceScopes(tx, [row]);
    return withHolder(
      mapApiKey(row, scopes.get(row.id)),
      row,
      await serviceAccountsForKeys(tx, [row]),
    );
  });
}

export async function updateOrganizationApiKey(
  db: Database,
  accountId: string,
  keyId: string,
  input: UpdateOrganizationApiKeyRequest,
  options: {
    /**
     * The access the caller checked the change against. If the key's access
     * changed since, this change is refused instead of applied on top
     * (OrganizationApiKeyChangedError). Renames don't count.
     */
    expectedAccess?: Pick<ApiKey, "permissions" | "permissionMode" | "workspaceScope">;
    /**
     * The caller manages only keys held by member service accounts: a holder
     * made an admin since refuses the change (OrganizationApiKeyChangedError).
     */
    memberHolderOnly?: boolean;
  } = {},
): Promise<ApiKey | null> {
  return withRlsContext(db, { accountId, workspaceId: null }, async (tx) => {
    const keyMatch = and(
      eq(schema.apiKeys.accountId, accountId),
      eq(schema.apiKeys.id, keyId),
      isNull(schema.apiKeys.workspaceId),
      eq(schema.apiKeys.credentialKind, "organization"),
    );
    const policy = input.policy ? organizationAccessPolicyToStore(input.policy) : undefined;
    // The holder first, then the key: the order service account changes lock
    // them in. A key's holder never changes.
    const [held] = await tx
      .select({ serviceAccountId: schema.apiKeys.serviceAccountId })
      .from(schema.apiKeys)
      .where(keyMatch);
    if (!held) return null;
    const holder =
      held.serviceAccountId && (policy || options.memberHolderOnly)
        ? await lockOrganizationServiceAccount(tx, accountId, held.serviceAccountId).catch(
            (error: unknown) => {
              // A deleted holder can't have become an admin; its keys are revoked.
              if (!policy && error instanceof OrganizationServiceAccountNotFoundError) return null;
              throw error;
            },
          )
        : null;
    const [prior] = await tx.select().from(schema.apiKeys).where(keyMatch).for("update");
    if (!prior) return null;
    if (options.expectedAccess) {
      const current = mapApiKey(
        prior,
        (await readOrganizationApiKeyWorkspaceScopes(tx, [prior])).get(prior.id),
      );
      if (!sameOrganizationKeyAccess(current, options.expectedAccess))
        throw new OrganizationApiKeyChangedError();
    }
    if (policy)
      await validateOrganizationApiKeyWorkspaceScope(tx, accountId, policy.workspaceScope);
    if (options.memberHolderOnly && holder?.role === "admin")
      throw new OrganizationApiKeyChangedError();
    if (policy && holder) {
      const beyond = permissionsBeyondServiceAccountRole(holder.role, policy.permissions);
      if (beyond.length > 0) throw new OrganizationServiceAccountRoleError(beyond);
    }
    const [row] = await tx
      .update(schema.apiKeys)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(policy
          ? {
              permissions: policy.permissions,
              permissionMode: "explicit" as const,
              workspaceScope: policy.workspaceScope.kind,
            }
          : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(schema.apiKeys.accountId, accountId), eq(schema.apiKeys.id, keyId)))
      .returning();
    if (!row) return null;
    if (policy)
      await replaceOrganizationApiKeyWorkspaceScope(tx, accountId, keyId, policy.workspaceScope);
    const scopes = await readOrganizationApiKeyWorkspaceScopes(tx, [row]);
    return withHolder(
      mapApiKey(row, scopes.get(row.id)),
      row,
      await serviceAccountsForKeys(tx, [row]),
    );
  });
}

export async function countActiveApiKeysForWorkspace(
  db: Database,
  workspaceId: string,
): Promise<number> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [{ count } = { count: 0 }] = await scopedDb
      .select({
        count: sql<number>`count(*)::int`,
      })
      .from(schema.apiKeys)
      .where(
        and(
          eq(schema.apiKeys.workspaceId, workspaceId),
          sql`${schema.apiKeys.revokedAt} is null`,
          sql`(${schema.apiKeys.expiresAt} is null or ${schema.apiKeys.expiresAt} > now())`,
        ),
      );
    return Number(count);
  });
}

export async function countActiveOrganizationApiKeysForAccount(
  db: Database,
  accountId: string,
): Promise<number> {
  return await withRlsContext(db, { accountId, workspaceId: null }, async (scopedDb) => {
    const [{ count } = { count: 0 }] = await scopedDb
      .select({
        count: sql<number>`count(*)::int`,
      })
      .from(schema.apiKeys)
      .where(
        and(
          eq(schema.apiKeys.accountId, accountId),
          isNull(schema.apiKeys.workspaceId),
          eq(schema.apiKeys.credentialKind, "organization"),
          sql`${schema.apiKeys.revokedAt} is null`,
          sql`(${schema.apiKeys.expiresAt} is null or ${schema.apiKeys.expiresAt} > now())`,
        ),
      );
    return Number(count);
  });
}

export async function revokeApiKey(
  db: Database,
  workspaceId: string,
  apiKeyId: string,
): Promise<ApiKey> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .update(schema.apiKeys)
      .set({
        revokedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(schema.apiKeys.workspaceId, workspaceId), eq(schema.apiKeys.id, apiKeyId)))
      .returning();
    if (!row) {
      throw new Error(`API key not found: ${apiKeyId}`);
    }
    return mapApiKey(row);
  });
}

export async function revokeOrganizationApiKey(
  db: Database,
  accountId: string,
  apiKeyId: string,
): Promise<ApiKey | null> {
  return await withRlsContext(db, { accountId, workspaceId: null }, async (scopedDb) => {
    const [row] = await scopedDb
      .update(schema.apiKeys)
      .set({
        revokedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.apiKeys.accountId, accountId),
          isNull(schema.apiKeys.workspaceId),
          eq(schema.apiKeys.credentialKind, "organization"),
          eq(schema.apiKeys.id, apiKeyId),
        ),
      )
      .returning();
    if (!row) return null;
    const scopes = await readOrganizationApiKeyWorkspaceScopes(scopedDb, [row]);
    return withHolder(
      mapApiKey(row, scopes.get(row.id)),
      row,
      await serviceAccountsForKeys(scopedDb, [row]),
    );
  });
}

export async function findActiveApiKeyByHash(
  db: Database,
  keyHash: string,
): Promise<
  | (ApiKey & {
      credentialKind: schema.ApiKeyCredentialKind;
      /** Personal keys: the person the key acts as and the most it may do. */
      ownerSubjectId: string | null;
      ownerPermissions: string[] | null;
    })
  | null
> {
  const authenticated = await db.transaction(
    async (tx) => {
      await tx.execute(sql`select set_config('opengeni.api_key_hash', ${keyHash}, true)`);
      const [row] = await tx
        .select()
        .from(schema.apiKeys)
        .where(
          and(
            eq(schema.apiKeys.keyHash, keyHash),
            sql`${schema.apiKeys.revokedAt} is null`,
            sql`(${schema.apiKeys.expiresAt} is null or ${schema.apiKeys.expiresAt} > now())`,
          ),
        )
        .limit(1);
      if (!row) {
        return null;
      }
      // Hash visibility proves this account. The join-table hash lane requires
      // both settings and remains bounded to this key, not sibling key scopes.
      if (
        (row.credentialKind === "organization" || row.credentialKind === "personal") &&
        row.workspaceScope === "selected"
      ) {
        await tx.execute(sql`select set_config('opengeni.account_id', ${row.accountId}, true)`);
      }
      const scopes = await readOrganizationApiKeyWorkspaceScopes(tx, [row]);
      const owned =
        row.credentialKind === "personal" ? personalApiKeyAccess(row, scopes.get(row.id)) : null;
      return {
        ...mapApiKey(row, scopes.get(row.id)),
        ...(owned ? { workspaceScope: owned.workspaceScope } : {}),
        credentialKind: row.credentialKind,
        ownerSubjectId: row.ownerSubjectId,
        ownerPermissions: owned ? owned.permissions : null,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
  if (!authenticated) return null;
  // Read the key and its scope rows from one snapshot without locking or
  // dirtying the key. Revocation/expiry is checked on every authentication;
  // no authorization result is cached between requests.
  // Last-use telemetry is not an authorization fence. Coalesce it across
  // replicas to one update per key per minute, outside the read-only snapshot.
  const now = new Date();
  const lastUseBefore = new Date(now.getTime() - 60_000);
  if (!authenticated.lastUsedAt || Date.parse(authenticated.lastUsedAt) < lastUseBefore.getTime()) {
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('opengeni.api_key_hash', ${keyHash}, true),
        set_config('opengeni.account_id', ${authenticated.accountId}, true)`);
        const [touched] = await tx
          .update(schema.apiKeys)
          .set({ lastUsedAt: now })
          .where(
            and(
              sql`${schema.apiKeys.id} = (select id from ${schema.apiKeys}
              where id = ${authenticated.id}::uuid and revoked_at is null
                and (expires_at is null or expires_at > now())
                and (last_used_at is null or last_used_at < ${lastUseBefore.toISOString()}::timestamptz)
              for update skip locked)`,
            ),
          )
          .returning({ lastUsedAt: schema.apiKeys.lastUsedAt });
        if (touched?.lastUsedAt) authenticated.lastUsedAt = touched.lastUsedAt.toISOString();
      });
    } catch (error) {
      // Never expose hashes, SQL parameters or credentials in diagnostics.
      console.warn("API key last-use telemetry update failed", {
        keyId: authenticated.id,
        code: nestedPostgresSqlState(error),
      });
    }
  }
  return authenticated;
}

export async function findActiveWorkspaceApiKeyById(
  db: Database,
  input: { accountId: string; workspaceId: string; apiKeyId: string },
): Promise<(ApiKey & { credentialKind: schema.ApiKeyCredentialKind }) | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select()
        .from(schema.apiKeys)
        .where(
          and(
            eq(schema.apiKeys.id, input.apiKeyId),
            eq(schema.apiKeys.accountId, input.accountId),
            sql`${schema.apiKeys.revokedAt} is null`,
            sql`(${schema.apiKeys.expiresAt} is null or ${schema.apiKeys.expiresAt} > now())`,
            or(
              eq(schema.apiKeys.workspaceId, input.workspaceId),
              isNull(schema.apiKeys.workspaceId),
            ),
          ),
        )
        .limit(1)
        .for("share");
      if (!row) {
        return null;
      }
      if (row.workspaceId !== null && row.workspaceId !== input.workspaceId) {
        return null;
      }
      if (
        row.workspaceId === null &&
        (row.credentialKind !== "organization" ||
          !(await organizationApiKeyAllowsWorkspace(scopedDb, row, input.workspaceId)))
      )
        return null;
      const scopes = await readOrganizationApiKeyWorkspaceScopes(scopedDb, [row]);
      return {
        ...mapApiKey(row, scopes.get(row.id)),
        credentialKind: row.credentialKind,
      };
    },
  );
}

function mapApiKey(row: typeof schema.apiKeys.$inferSelect, workspaceIds?: string[]): ApiKey {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    name: row.name,
    description: row.description,
    prefix: row.prefix,
    permissions: row.permissions as Permission[],
    ...organizationApiKeyPolicyProjection(row, workspaceIds),
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
