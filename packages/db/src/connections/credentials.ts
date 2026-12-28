import {
  type Settings,
  TurnExecutionPolicyModelUnavailableError,
  environmentsEncryptionKeyBytes,
} from "@opengeni/config";
import {
  type ConnectionKind,
  type ConnectionStatus,
  type ConnectorToolPermission,
  directModelConnectionSpec,
  isDirectModelId,
} from "@opengeni/contracts";
import {
  type SQL,
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNull,
  ne,
  sql,
} from "drizzle-orm";
import * as schema from "../schema";
import { resolveAcceptedConnectionUse } from "../connection-authority";
import {
  type ConnectionMetadataWithVerification,
  listConnectionsMetadata,
  withConnectionSubjectRls,
} from "../connection-metadata";
import { parseConnectionOAuthClient } from "../connection-oauth-client";
import {
  type ConnectionBrokerDeps,
  type ConnectionCredentialForBroker,
  type ConnectionTokenRefreshInput,
  type ConnectionTokenResolverOptions,
  buildConnectionTokenResolver as buildConnectionTokenResolverCore,
  refreshOAuthConnectionCredential as refreshOAuthConnectionCredentialCore,
} from "../connection-token-resolver";
import {
  ConnectorToolPermissionConflictError,
  connectorToolPolicyRevision,
} from "../connector-action-policy";
import { type Database, rawRows, withRlsContext } from "../database";
import { decryptEnvironmentValue, encryptEnvironmentValue } from "../environment-crypto";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { oauthGrantReauthSiblings } from "../oauth-grant-siblings";
import { assertModelConnectionAllowsTurn } from "../workspace-model-connection-access";
import { connectionAddedByPerson, recordConnectionCredentialRefusal } from "./credential-refusal";
import { connectionExactSubject, personalSlackCanonicalConnectionOrder } from "./connections";
import { upsertConnectorActionPolicy } from "./connector-actions";

export async function loadConnectionCredentialForBroker(
  db: Database,
  settings: Settings,
  input: {
    workspaceId: string;
    connectionId?: string;
    providerDomain: string;
    kind?: ConnectionKind;
    subjectId?: string | null;
    allowSubjectOwned?: boolean;
    expectedAuthorityGeneration?: number;
  },
): Promise<ConnectionCredentialForBroker | null> {
  if (input.allowSubjectOwned && !input.subjectId) {
    return null;
  }
  const key = environmentsEncryptionKeyBytes(settings);
  if (!key) {
    throw new Error(
      "connection credential present but OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is not configured",
    );
  }
  const subjectPredicate = input.allowSubjectOwned
    ? connectionExactSubject(input.subjectId)
    : isNull(schema.connections.subjectId);
  const conditions: SQL[] = [
    eq(schema.connections.workspaceId, input.workspaceId),
    subjectPredicate,
  ];
  if (input.connectionId) {
    conditions.push(eq(schema.connections.id, input.connectionId));
  } else {
    conditions.push(
      sql`lower(${schema.connections.providerDomain}) = lower(${input.providerDomain})`,
    );
    if (input.kind) {
      conditions.push(eq(schema.connections.kind, input.kind));
    }
  }
  if (input.expectedAuthorityGeneration !== undefined) {
    conditions.push(eq(schema.connections.authorityGeneration, input.expectedAuthorityGeneration));
  }
  return await withConnectionSubjectRls(
    db,
    input.workspaceId,
    input.allowSubjectOwned ? input.subjectId : null,
    async (scopedDb) => {
      // Prefer active rows: a revoke bumps updatedAt, so recency alone would let a
      // freshly revoked connection shadow an active replacement for the provider.
      // UUID-free Personal Slack lookup additionally mirrors the UI/reconnect
      // canonical rule through createdAt and immutable UUID tie-breakers. Migration
      // 0132 can stamp legacy duplicates with the same updatedAt in one transaction.
      const personalSlackSubjectLookup =
        !input.connectionId &&
        input.allowSubjectOwned === true &&
        input.providerDomain === "slack.com" &&
        input.kind === "oauth2";
      const [row] = await scopedDb
        .select({
          ...getTableColumns(schema.connections),
          addedByPerson: connectionAddedByPerson(),
        })
        .from(schema.connections)
        .where(and(...conditions))
        .orderBy(
          ...(personalSlackSubjectLookup
            ? personalSlackCanonicalConnectionOrder()
            : [
                desc(sql`(${schema.connections.status} = 'active')`),
                desc(schema.connections.updatedAt),
                desc(schema.connections.createdAt),
                desc(schema.connections.id),
              ]),
        )
        .limit(1);
      if (!row) {
        return null;
      }
      let credential: unknown;
      try {
        credential = JSON.parse(decryptEnvironmentValue(key, row.credentialEncrypted));
      } catch (error) {
        throw new Error(
          `connection credential could not be decrypted for ${row.id}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      if (!credential || typeof credential !== "object" || Array.isArray(credential)) {
        throw new Error(`connection credential bundle for ${row.id} is not a JSON object`);
      }
      return {
        id: row.id,
        accountId: row.accountId,
        workspaceId: row.workspaceId,
        subjectId: row.subjectId,
        providerDomain: row.providerDomain,
        kind: row.kind as ConnectionKind,
        status: row.status as ConnectionStatus,
        credential: credential as Record<string, unknown>,
        grantedScopes: row.grantedScopes,
        expiresAt: row.expiresAt,
        lastRefreshAt: row.lastRefreshAt,
        version: row.version,
        authorityGeneration: row.authorityGeneration,
        metadata: row.metadata,
        lastError: row.lastError,
        addedByPerson: row.addedByPerson,
        oauthClient: parseConnectionOAuthClient(row.oauthClient),
      };
    },
  );
}

export async function recordConnectionTokenRefresh(
  db: Database,
  input: ConnectionTokenRefreshInput,
): Promise<boolean> {
  return await withConnectionSubjectRls(
    db,
    input.workspaceId,
    input.subjectId,
    async (scopedDb) => {
      const set = {
        credentialEncrypted: input.credentialEncrypted,
        expiresAt: input.expiresAt,
        lastRefreshAt: input.lastRefreshAt,
        status: "active",
        lastError: null,
        version: sql`${schema.connections.version} + 1`,
        updatedAt: new Date(),
        ...(input.grantedScopes !== undefined ? { grantedScopes: input.grantedScopes } : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
        ...(input.lease
          ? {
              refreshLeaseOwner: null,
              refreshLeaseExpiresAt: null,
              refreshLeaseFailures: 0,
            }
          : {}),
      };
      const updated = await scopedDb
        .update(schema.connections)
        .set(set)
        .where(
          and(
            eq(schema.connections.id, input.id),
            eq(schema.connections.workspaceId, input.workspaceId),
            input.lease
              ? and(
                  eq(schema.connections.refreshLeaseOwner, input.lease.owner),
                  eq(schema.connections.refreshLeaseGeneration, input.lease.generation),
                  sql`md5(${schema.connections.credentialEncrypted}) = ${input.lease.credentialDigest}`,
                )
              : eq(schema.connections.version, input.version),
            connectionExactSubject(input.subjectId),
            // A refresh may only ever renew a live credential; revoked/errored rows
            // stay dead even if a status change somewhere forgot to bump version.
            eq(schema.connections.status, "active"),
          ),
        )
        .returning({ id: schema.connections.id });
      return updated.length > 0;
    },
  );
}

export async function setConnectionStatus(
  db: Database,
  workspaceId: string,
  status: ConnectionStatus,
  lastError: string | null,
  guard: { id: string; version: number; subjectId?: string | null },
): Promise<boolean> {
  return await withConnectionSubjectRls(db, workspaceId, guard.subjectId, async (scopedDb) => {
    const updated = await scopedDb
      .update(schema.connections)
      .set({
        status,
        lastError,
        version: sql`${schema.connections.version} + 1`,
        verifiedInstallVersion: sql`case
          when ${schema.connections.verifiedInstallAt} is null then null
          else ${schema.connections.version} + 1
        end`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.connections.workspaceId, workspaceId),
          eq(schema.connections.id, guard.id),
          eq(schema.connections.version, guard.version),
          connectionExactSubject(guard.subjectId),
        ),
      )
      .returning({ id: schema.connections.id });
    return updated.length > 0;
  });
}

/** How stale a connection's recorded last use may get before a use writes it again. */
export const CONNECTION_LAST_USE_RESOLUTION_MS = 60_000;

/**
 * Record that a credential resolve used this connection. Last use is
 * telemetry, not an authorization fence, so it is kept to one write per
 * connection per minute and never waits for the row. When every use wrote
 * the row, parallel tool calls on one connection queued their UPDATEs on each
 * other, and each accepted-use resolve, which reads the connection FOR SHARE
 * while it holds its session row FOR SHARE, waited behind them; the session's
 * event appends, which lock that session row, waited in turn. A use that
 * finds the row fresh or locked by another transaction writes nothing.
 */
export async function recordConnectionUsed(
  db: Database,
  workspaceId: string,
  connectionId: string,
  subjectId?: string | null,
): Promise<void> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - CONNECTION_LAST_USE_RESOLUTION_MS);
  await withConnectionSubjectRls(db, workspaceId, subjectId, async (scopedDb) => {
    await scopedDb
      .update(schema.connections)
      .set({ lastUsedAt: now, updatedAt: now })
      .where(
        sql`${schema.connections.id} = (
          select ${schema.connections.id} from ${schema.connections}
          where ${and(
            eq(schema.connections.workspaceId, workspaceId),
            eq(schema.connections.id, connectionId),
            connectionExactSubject(subjectId),
          )}
            and (${schema.connections.lastUsedAt} is null
              or ${schema.connections.lastUsedAt} < ${staleBefore.toISOString()}::timestamptz)
          for no key update skip locked
        )`,
      );
  });
}

/**
 * Save or clear a diagnostic on an active connection, such as a server that
 * answered MCP setup with an error. It describes the server, not the
 * credential: the version stays, so nothing holding the connection is
 * invalidated. Writes only to the exact version that was read, still active,
 * and only a change; false otherwise.
 */
export async function recordConnectionDiagnostic(
  db: Database,
  workspaceId: string,
  lastError: string | null,
  guard: { id: string; version: number; subjectId?: string | null },
  /** Write only while the saved value is still this one (the value read). */
  replacing?: string | null,
): Promise<boolean> {
  return await withConnectionSubjectRls(db, workspaceId, guard.subjectId, async (scopedDb) => {
    const updated = await scopedDb
      .update(schema.connections)
      .set({ lastError, credentialRefusedAt: null })
      .where(
        and(
          eq(schema.connections.workspaceId, workspaceId),
          eq(schema.connections.id, guard.id),
          eq(schema.connections.version, guard.version),
          eq(schema.connections.status, "active"),
          sql`${schema.connections.lastError} is distinct from ${lastError}`,
          ...(replacing === undefined
            ? []
            : [sql`${schema.connections.lastError} is not distinct from ${replacing}`]),
          connectionExactSubject(guard.subjectId),
        ),
      )
      .returning({ id: schema.connections.id });
    return updated.length > 0;
  });
}

function connectionBrokerDeps(): ConnectionBrokerDeps {
  return {
    loadCredential: loadConnectionCredentialForBroker,
    recordRefresh: recordConnectionTokenRefresh,
    setStatus: setConnectionStatus,
    recordUsed: recordConnectionUsed,
    recordDiagnostic: recordConnectionDiagnostic,
    recordCredentialRefusal: recordConnectionCredentialRefusal,
    refresh: refreshOAuthConnectionCredentialCore,
    findGrantReauthSiblings: oauthGrantReauthSiblings,
    encrypt: encryptEnvironmentValue,
    keyBytes: environmentsEncryptionKeyBytes,
    now: () => new Date(),
    authorizeAcceptedUse: resolveAcceptedConnectionUse,
  };
}

export function buildConnectionTokenResolver(
  db: Database,
  settings: Settings,
  deps: ConnectionBrokerDeps = connectionBrokerDeps(),
  options: ConnectionTokenResolverOptions = {},
): ReturnType<typeof buildConnectionTokenResolverCore> {
  return buildConnectionTokenResolverCore(db, settings, deps, options);
}

export async function listDueWorkspacePauseTimers(db: Database, limit = 100) {
  return await rawRows<{ workspace_id: string; timer_id: string }>(
    db,
    sql`select * from opengeni_private.list_due_workspace_pause_timers(${limit})`,
  );
}

export async function listConnectorToolPermissionPolicies(
  db: Database,
  input: { accountId: string; workspaceId: string; connectionId: string },
) {
  return withRlsContext(db, input, async (tx) =>
    tx
      .select()
      .from(schema.connectorActionPolicies)
      .where(
        and(
          eq(schema.connectorActionPolicies.workspaceId, input.workspaceId),
          eq(schema.connectorActionPolicies.connectionId, input.connectionId),
        ),
      )
      .orderBy(asc(schema.connectorActionPolicies.id)),
  );
}

/** A reset notice lasts until that exact policy version is changed by the user. */
export async function listChangedConnectorToolPermissions(
  db: Database,
  input: { accountId: string; workspaceId: string; connectionId: string; serverId: string },
): Promise<string[]> {
  return withRlsContext(db, input, async (tx) => {
    const rows = await tx
      .selectDistinct({ toolName: schema.connectorActionPolicies.toolName })
      .from(schema.connectorActionPolicies)
      .innerJoin(
        schema.auditEvents,
        and(
          eq(schema.auditEvents.workspaceId, input.workspaceId),
          eq(schema.auditEvents.action, "connector.action.policy_reset"),
          sql`${schema.auditEvents.targetId} = ${schema.connectorActionPolicies.id}::text`,
          sql`${schema.auditEvents.metadata}->>'version' = ${schema.connectorActionPolicies.version}::text`,
        ),
      )
      .where(
        and(
          eq(schema.connectorActionPolicies.workspaceId, input.workspaceId),
          eq(schema.connectorActionPolicies.connectionId, input.connectionId),
          eq(schema.connectorActionPolicies.serverId, input.serverId),
          eq(schema.connectorActionPolicies.policy, "ask"),
        ),
      )
      .limit(2048);
    return rows.map((row) => row.toolName);
  });
}

/** All tools in a group change together, and never exceed the attempt snapshot bound. */
export async function updateConnectorToolPermissionPolicies(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    connectionId: string;
    serverId: string;
    toolNames: string[];
    policy: ConnectorToolPermission | null;
    actionName?: string;
    expectedRevision?: string;
  },
): Promise<void> {
  await withRlsContext(db, input, async (scoped) =>
    scoped.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`connector-tool-permissions:${input.workspaceId}`}, 0))`,
      );
      const existing = await tx
        .select()
        .from(schema.connectorActionPolicies)
        .where(eq(schema.connectorActionPolicies.workspaceId, input.workspaceId));
      if (
        input.expectedRevision !== undefined &&
        input.expectedRevision !==
          connectorToolPolicyRevision(existing, input.connectionId, input.serverId)
      ) {
        throw new ConnectorToolPermissionConflictError();
      }
      const names = [...new Set(input.toolNames)].sort((left, right) => left.localeCompare(right));
      // A whole-tool choice replaces its action exceptions. Reset removes only
      // the selected overrides and reveals the inherited recommendation again.
      const removed =
        input.policy !== null && input.actionName !== undefined
          ? []
          : await tx
              .delete(schema.connectorActionPolicies)
              .where(
                and(
                  eq(schema.connectorActionPolicies.workspaceId, input.workspaceId),
                  eq(schema.connectorActionPolicies.connectionId, input.connectionId),
                  eq(schema.connectorActionPolicies.serverId, input.serverId),
                  inArray(schema.connectorActionPolicies.toolName, names),
                  ...(input.actionName !== undefined
                    ? [eq(schema.connectorActionPolicies.actionName, input.actionName)]
                    : []),
                  ...(input.policy !== null
                    ? [ne(schema.connectorActionPolicies.actionName, "*")]
                    : []),
                ),
              )
              .returning();
      if (removed.length)
        await tx.insert(schema.auditEvents).values(
          withLosslessContentWriteVersion(
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              subjectId: input.subjectId,
              action: "connector.action.preferences_replaced",
              targetType: "connector_action_policy",
              targetId: input.connectionId,
              metadata: {
                serverId: input.serverId,
                policyIds: removed.map((row) => row.id),
                reset: input.policy === null,
              },
            },
            "metadata",
            "metadataCodecVersion",
          ),
        );
      if (input.policy === null) return;
      const added = names.filter(
        (name) =>
          !existing.some(
            (row) =>
              row.connectionId === input.connectionId &&
              row.serverId === input.serverId &&
              row.toolName === name &&
              row.actionName === (input.actionName ?? "*"),
          ),
      );
      if (existing.length - removed.length + added.length > 2048)
        throw new Error("The workspace tool permission limit has been reached");
      for (const toolName of names) {
        await upsertConnectorActionPolicy(tx, {
          ...input,
          policy: input.policy,
          toolName,
          actionName: input.actionName ?? "*",
        });
      }
    }),
  );
}

/**
 * Gives one connection the tool choices another connection of the same
 * provider account holds (its counterpart under the other integration
 * backend), each in its own login's home workspace. With `serverId`, only that
 * connector's choices are mirrored: the target's are replaced by the source's,
 * so a reset is mirrored too. Without it, everything is copied only when the
 * target has no choices yet: a choice already made there wins. Copies keep who
 * made each choice and when. Returns how many choices the target now carries
 * from the source.
 */
export async function copyConnectorToolPermissionPolicies(
  db: Database,
  input: {
    accountId: string;
    subjectId: string;
    from: { workspaceId: string; connectionId: string };
    to: { workspaceId: string; connectionId: string };
    serverId?: string;
  },
): Promise<number> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.to.workspaceId },
    async (scoped) =>
      scoped.transaction(async (tx) => {
        // Both workspaces' choice locks, in a fixed order, so the source is
        // read as last committed: an older edit's copy never lands after a
        // newer one's.
        for (const workspaceId of [
          ...new Set([input.from.workspaceId, input.to.workspaceId]),
        ].sort())
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`connector-tool-permissions:${workspaceId}`}, 0))`,
          );
        // The source login's home, read under that workspace's tenant scope
        // inside this transaction (as a turn reads a followed login's choices).
        const source = (
          await withRlsContext(
            tx,
            { accountId: input.accountId, workspaceId: input.from.workspaceId },
            async (home) =>
              await home
                .select()
                .from(schema.connectorActionPolicies)
                .where(
                  and(
                    eq(schema.connectorActionPolicies.workspaceId, input.from.workspaceId),
                    eq(schema.connectorActionPolicies.connectionId, input.from.connectionId),
                  ),
                )
                .orderBy(asc(schema.connectorActionPolicies.id)),
            undefined,
            "none",
          )
        ).filter((row) => input.serverId === undefined || row.serverId === input.serverId);
        if (input.serverId === undefined && source.length === 0) return 0;
        const existing = await tx
          .select()
          .from(schema.connectorActionPolicies)
          .where(eq(schema.connectorActionPolicies.workspaceId, input.to.workspaceId));
        const target = existing.filter(
          (row) =>
            row.connectionId === input.to.connectionId &&
            (input.serverId === undefined || row.serverId === input.serverId),
        );
        if (input.serverId === undefined && target.length > 0) return 0;
        if (existing.length - target.length + source.length > 2048)
          throw new Error("The workspace tool permission limit has been reached");
        const removed = target.length
          ? await tx
              .delete(schema.connectorActionPolicies)
              .where(
                inArray(
                  schema.connectorActionPolicies.id,
                  target.map((row) => row.id),
                ),
              )
              .returning({ id: schema.connectorActionPolicies.id })
          : [];
        const inserted: { id: string }[] = [];
        for (let offset = 0; offset < source.length; offset += 128)
          inserted.push(
            ...(await tx
              .insert(schema.connectorActionPolicies)
              .values(
                source.slice(offset, offset + 128).map((row) => ({
                  accountId: input.accountId,
                  workspaceId: input.to.workspaceId,
                  connectionId: input.to.connectionId,
                  serverId: row.serverId,
                  toolName: row.toolName,
                  actionName: row.actionName,
                  policy: row.policy,
                  createdBySubjectId: row.createdBySubjectId,
                  updatedBySubjectId: row.updatedBySubjectId,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                })),
              )
              .returning({ id: schema.connectorActionPolicies.id })),
          );
        if (removed.length || inserted.length)
          await tx.insert(schema.auditEvents).values(
            withLosslessContentWriteVersion(
              {
                accountId: input.accountId,
                workspaceId: input.to.workspaceId,
                subjectId: input.subjectId,
                action: "connector.action.preferences_replaced",
                targetType: "connector_action_policy",
                targetId: input.to.connectionId,
                metadata: {
                  ...(input.serverId !== undefined ? { serverId: input.serverId } : {}),
                  policyIds: removed.map((row) => row.id),
                  carriedPolicyIds: inserted.map((row) => row.id),
                  carriedFromConnectionId: input.from.connectionId,
                  reset: false,
                },
              },
              "metadata",
              "metadataCodecVersion",
            ),
          );
        return inserted.length;
      }),
  );
}

/** Resolve only the selected immutable customer model connection; no deployment fallback. */
export async function loadDirectModelProviderConnection(
  db: Database,
  settings: Settings,
  workspaceId: string,
  modelId: string,
  connectionMetadata?: readonly ConnectionMetadataWithVerification[],
) {
  if (!isDirectModelId(modelId)) return null;
  const metadata = (
    connectionMetadata ?? (await listConnectionsMetadata(db, workspaceId, null))
  ).find((candidate) => directModelConnectionSpec(candidate)?.modelId === modelId);
  // The chat's own model connection was removed: the same typed refusal as a
  // model that left the catalog, so the failed turn records `model_unavailable`.
  if (!metadata) {
    throw new TurnExecutionPolicyModelUnavailableError(
      "This model connection is no longer available",
      modelId,
    );
  }
  const connection = await loadConnectionCredentialForBroker(db, settings, {
    workspaceId,
    connectionId: metadata.id,
    providerDomain: metadata.providerDomain,
    kind: "api_key",
    allowSubjectOwned: false,
  });
  if (
    !connection ||
    directModelConnectionSpec(connection)?.modelId !== modelId ||
    typeof connection.credential.apiKey !== "string" ||
    !connection.credential.apiKey.trim()
  ) {
    // Same typed refusal: the connection's key or model is no longer the one
    // the chat selected, so the failed turn records `model_unavailable`.
    throw new TurnExecutionPolicyModelUnavailableError(
      "This model connection changed; reconnect and select its model",
      modelId,
    );
  }
  await assertModelConnectionAllowsTurn(db, {
    workspaceId,
    subjectId: "worker:model-access",
    modelId,
    workspaceProviderConnectionId: connection.id,
  });
  return { ...metadata, apiKey: connection.credential.apiKey };
}
