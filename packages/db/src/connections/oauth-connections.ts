import { and, desc, eq, ne, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type ConnectionMetadataWithVerification,
  connectionMetadataColumns,
} from "../connection-metadata";
import { type Database, setRlsContext, setSubjectRlsContext, withRlsContext } from "../database";
import { membershipOutsidePersonalWorkspace } from "../personal-workspace-membership";
import { subjectHasLiveWorkspaceAuthorityInScope } from "../workspace-authority";
import { normalizeWorkspaceMembershipPermissions } from "../workspace-membership-permissions";
import {
  type PersistProviderOAuthConnectionInput,
  connectionAccountIdentityKey,
  connectionExactSubject,
  createConnectionInScope,
  updateConnectionInScope,
} from "./connections";

/**
 * Serialize one provider-principal/owner connection generation. Distinct OAuth
 * starts for the same principal converge on one row, while an explicit
 * reconnect remains fenced to the exact Connection version captured in state.
 */
export async function persistProviderOAuthConnection(
  db: Database,
  input: PersistProviderOAuthConnectionInput,
): Promise<ConnectionMetadataWithVerification | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      if (input.subjectId) {
        await setSubjectRlsContext(scopedDb, input.subjectId);
      }
      return await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const ownerKey = input.subjectId ?? "workspace";
        if (input.authorize) {
          await input.authorize(tx);
          await setRlsContext(tx, { accountId: input.accountId, workspaceId: input.workspaceId });
          await setSubjectRlsContext(tx, input.subjectId ?? input.visibleToSubjectId ?? "");
        }
        if (input.requireLiveUserAuthority) {
          if (!input.subjectId) {
            throw new Error("Live user authority requires a subject-owned connection");
          }
          // Serialize with organization-membership lifecycle commands before
          // deriving authority and firing the connection-authority trigger.
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`organization-membership:${input.accountId}`}, 0))`,
          );
          const [membership] = await tx
            .select({
              accountId: schema.workspaceMemberships.accountId,
              permissions: schema.workspaceMemberships.permissions,
            })
            .from(schema.workspaceMemberships)
            .where(
              and(
                eq(schema.workspaceMemberships.workspaceId, input.workspaceId),
                eq(schema.workspaceMemberships.subjectId, input.subjectId),
                membershipOutsidePersonalWorkspace(),
              ),
            )
            .for("update")
            .limit(1);
          const hasLiveAuthority = await subjectHasLiveWorkspaceAuthorityInScope(tx, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: input.subjectId,
          });
          if (!hasLiveAuthority) {
            throw new Error("Connection owner no longer has live workspace authority");
          }
          if (membership) {
            const permissions = normalizeWorkspaceMembershipPermissions(membership.permissions);
            if (
              membership.accountId !== input.accountId ||
              (input.requiredLiveUserPermission &&
                !permissions.includes(input.requiredLiveUserPermission) &&
                !permissions.includes("workspace:admin"))
            ) {
              throw new Error("Connection owner no longer has the required workspace permission");
            }
          } else if (!input.allowCanonicalPersonalWorkspaceOwner) {
            throw new Error("Connection owner has no lockable workspace membership");
          }
        }
        if (input.exclusiveProviderPrincipalPerOwner) {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`provider-oauth-owner:${input.workspaceId}:${ownerKey}:${input.providerDomain}:${input.providerFamily}`}, 0))`,
          );
          const [conflict] = await tx
            .select({ id: schema.connections.id })
            .from(schema.connections)
            .where(
              and(
                eq(schema.connections.workspaceId, input.workspaceId),
                connectionExactSubject(input.subjectId ?? null),
                eq(schema.connections.providerDomain, input.providerDomain),
                eq(schema.connections.kind, "oauth2"),
                ne(schema.connections.status, "revoked"),
                sql`${schema.connections.metadata} ->> 'credentialRole' = ${input.credentialRole}`,
                sql`${schema.connections.metadata} ->> 'providerFamily' = ${input.providerFamily}`,
                sql`${schema.connections.metadata} ->> 'providerPrincipalId' is distinct from ${input.providerPrincipalId}`,
              ),
            )
            .limit(1);
          if (conflict) return null;
        }
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`provider-oauth-connection:${input.workspaceId}:${ownerKey}:${input.providerDomain}:${input.providerFamily}:${input.providerPrincipalId}`}, 0))`,
        );
        const exactOwner = connectionExactSubject(input.subjectId ?? null);
        // One live connection per owner, workspace and provider principal.
        const accountIdentityKey = connectionAccountIdentityKey([
          "provider-oauth",
          input.workspaceId,
          input.providerDomain,
          input.providerFamily,
          input.credentialRole,
          input.providerPrincipalId,
        ]);
        const requested = input.requestedConnectionId
          ? (
              await tx
                .select(connectionMetadataColumns)
                .from(schema.connections)
                .where(
                  and(
                    eq(schema.connections.workspaceId, input.workspaceId),
                    eq(schema.connections.id, input.requestedConnectionId),
                    exactOwner,
                  ),
                )
                .for("update")
                .limit(1)
            )[0]
          : null;
        if (
          input.requestedConnectionId &&
          (!requested ||
            requested.version !== input.requestedConnectionVersion ||
            requested.providerDomain !== input.providerDomain ||
            requested.kind !== "oauth2" ||
            requested.metadata.credentialRole !== input.credentialRole ||
            requested.metadata.providerFamily !== input.providerFamily ||
            requested.metadata.providerPrincipalId !== input.providerPrincipalId)
        ) {
          return null;
        }
        const sameAccount = [
          eq(schema.connections.workspaceId, input.workspaceId),
          exactOwner,
          eq(schema.connections.providerDomain, input.providerDomain),
          eq(schema.connections.kind, "oauth2"),
          sql`${schema.connections.metadata} ->> 'credentialRole' = ${input.credentialRole}`,
          sql`${schema.connections.metadata} ->> 'providerFamily' = ${input.providerFamily}`,
          sql`${schema.connections.metadata} ->> 'providerPrincipalId' = ${input.providerPrincipalId}`,
        ];
        // Reconnecting a row that was revoked while another live row holds the
        // same account (a duplicate from before one live row per account)
        // continues on that live row, as a new sign-in does: reactivating the
        // revoked row would collide with it.
        const live =
          requested?.status === "revoked"
            ? (
                await tx
                  .select(connectionMetadataColumns)
                  .from(schema.connections)
                  .where(
                    and(
                      ...sameAccount,
                      ne(schema.connections.status, "revoked"),
                      ne(schema.connections.id, requested.id),
                    ),
                  )
                  .orderBy(desc(schema.connections.updatedAt), desc(schema.connections.id))
                  .for("update")
                  .limit(1)
              )[0]
            : undefined;
        const existing =
          live ??
          requested ??
          (
            await tx
              .select(connectionMetadataColumns)
              .from(schema.connections)
              .where(and(...sameAccount))
              // A live row first: reactivating a revoked duplicate would
              // collide with the live row that holds the account.
              .orderBy(
                sql`${schema.connections.status} = 'revoked'`,
                desc(schema.connections.updatedAt),
                desc(schema.connections.id),
              )
              .for("update")
              .limit(1)
          )[0];
        if (!existing) {
          const created = await createConnectionInScope(tx, { ...input, accountIdentityKey });
          if (input.requireLiveUserAuthority && !created.authorityId) {
            throw new Error("Connection owner authority was not bound");
          }
          return created;
        }
        if (
          !input.requestedConnectionId &&
          existing.grantedScopes.some((scope) => !(input.grantedScopes ?? []).includes(scope))
        ) {
          return null;
        }
        const existingDefinitionIds = Array.isArray(existing.metadata.authorizedDefinitionIds)
          ? existing.metadata.authorizedDefinitionIds.filter(
              (value): value is string => typeof value === "string",
            )
          : [];
        const incomingDefinitionIds = Array.isArray(input.metadata?.authorizedDefinitionIds)
          ? input.metadata.authorizedDefinitionIds.filter(
              (value): value is string => typeof value === "string",
            )
          : [];
        const preservedMetadata = Object.fromEntries(
          (input.preserveExistingMetadataKeys ?? [])
            .filter((key) => Object.prototype.hasOwnProperty.call(existing.metadata, key))
            .map((key) => [key, existing.metadata[key]]),
        );
        const updated = await updateConnectionInScope(tx, {
          workspaceId: input.workspaceId,
          connectionId: existing.id,
          visibleToSubjectId: input.visibleToSubjectId,
          expectedVersion: existing.version,
          subjectId: input.subjectId ?? null,
          providerDomain: input.providerDomain,
          kind: "oauth2",
          status: input.status ?? "active",
          credentialEncrypted: input.credentialEncrypted,
          grantedScopes: input.grantedScopes ?? [],
          expiresAt: input.expiresAt ?? null,
          accountIdentityKey,
          // Matched on the same provider principal: the same account.
          previousAccountIdentityKey: accountIdentityKey,
          ...(input.oauthClient !== undefined ? { oauthClient: input.oauthClient } : {}),
          metadata: {
            ...existing.metadata,
            ...(input.metadata ?? {}),
            ...preservedMetadata,
            ...(existingDefinitionIds.length > 0 || incomingDefinitionIds.length > 0
              ? {
                  authorizedDefinitionIds: [
                    ...new Set([...existingDefinitionIds, ...incomingDefinitionIds]),
                  ].sort(),
                }
              : {}),
          },
          updatedBySubjectId: input.updatedBySubjectId ?? input.createdBySubjectId ?? null,
        });
        if (input.requireLiveUserAuthority && updated && !updated.authorityId) {
          throw new Error("Connection owner authority was not bound");
        }
        return updated;
      });
    },
  );
}
