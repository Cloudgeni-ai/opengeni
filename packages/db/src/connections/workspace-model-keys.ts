import {
  type Settings,
  VERCEL_AI_GATEWAY_CONNECTION_DOMAIN,
  VERCEL_AI_GATEWAY_CONNECTION_ROLE,
  WORKSPACE_ELEVENLABS_CONNECTION_DOMAIN,
  WORKSPACE_ELEVENLABS_CONNECTION_ROLE,
  WORKSPACE_OPENAI_LIVE_CONNECTION_DOMAIN,
  WORKSPACE_OPENAI_LIVE_CONNECTION_ROLE,
  WORKSPACE_OPENROUTER_CONNECTION_DOMAIN,
  WORKSPACE_OPENROUTER_CONNECTION_ROLE,
  WORKSPACE_OPPER_CONNECTION_DOMAIN,
  WORKSPACE_OPPER_CONNECTION_ROLE,
  environmentsEncryptionKeyBytes,
  workspaceOpenAiLiveRegion,
} from "@opengeni/config";
import {
  type ConnectionMetadata,
  OPENROUTER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
  OPENROUTER_CREDENTIAL_OPERATION_ID_METADATA_KEY,
  OPPER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
  OPPER_CREDENTIAL_OPERATION_ID_METADATA_KEY,
  VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
  VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_ID_METADATA_KEY,
} from "@opengeni/contracts";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type ConnectionMetadataWithVerification,
  connectionMetadataColumns,
  listConnectionsMetadata,
  mapConnectionMetadata,
  withConnectionSubjectRls,
} from "../connection-metadata";
import { type Database, withRlsContext } from "../database";
import type { DisconnectAuditActor } from "../disconnect-audit";
import { decryptEnvironmentValue } from "../environment-crypto";
import { assertModelConnectionAllowsTurn } from "../workspace-model-connection-access";
import {
  auditConnectionDisconnectInScope,
  connectionAccessPolicyColumns,
  connectionAccessPolicySnapshot,
  createConnectionInScope,
  revokeConnectionInScope,
} from "./connections";
import { loadConnectionCredentialForBroker } from "./credentials";

type UpsertWorkspaceProviderApiKeyConnectionInput = {
  accountId: string;
  workspaceId: string;
  operationId: string;
  requestDigest: string;
  credentialEncrypted: string;
  grantedScopes?: string[];
  expiresAt?: Date | null;
  metadata?: Record<string, unknown>;
  updatedBySubjectId: string;
};

type RotateWorkspaceProviderApiKeyConnectionInput = {
  accountId: string;
  workspaceId: string;
  connectionId: string;
  expectedVersion: number;
  operationId: string;
  requestDigest: string;
  credentialEncrypted: string;
  grantedScopes?: string[];
  expiresAt?: Date | null;
  metadata?: Record<string, unknown>;
  updatedBySubjectId: string;
};

type RevokeWorkspaceProviderApiKeyConnectionsInput = {
  accountId: string;
  workspaceId: string;
  connectionId: string;
  expectedVersion: number;
  updatedBySubjectId: string;
  /** Audit the disconnect, in its transaction, as this actor. */
  audit?: DisconnectAuditActor | null;
};

export type UpsertWorkspaceVercelAiGatewayConnectionInput =
  UpsertWorkspaceProviderApiKeyConnectionInput;

export type RotateWorkspaceVercelAiGatewayConnectionInput =
  RotateWorkspaceProviderApiKeyConnectionInput;

export type RevokeWorkspaceVercelAiGatewayConnectionsInput =
  RevokeWorkspaceProviderApiKeyConnectionsInput;

export type UpsertWorkspaceOpenRouterConnectionInput = UpsertWorkspaceProviderApiKeyConnectionInput;

export type RotateWorkspaceOpenRouterConnectionInput = RotateWorkspaceProviderApiKeyConnectionInput;

export type RevokeWorkspaceOpenRouterConnectionsInput =
  RevokeWorkspaceProviderApiKeyConnectionsInput;

export type WorkspaceProviderApiKeyConnectionKind =
  | "vercel_gateway"
  | "openrouter"
  | "anthropic"
  | "claude_subscription"
  | "opper"
  | "elevenlabs"
  | "openai_live";

type WorkspaceProviderApiKeyConnectionSpec = {
  providerDomain: string;
  credentialRole: string;
  operationIdMetadataKey: string;
  operationDigestMetadataKey: string;
  label: string;
};

export function workspaceProviderApiKeyConnectionSpec(
  providerKind: WorkspaceProviderApiKeyConnectionKind,
): WorkspaceProviderApiKeyConnectionSpec {
  if (providerKind === "anthropic" || providerKind === "claude_subscription") {
    return {
      providerDomain: "api.anthropic.com",
      credentialRole: providerKind,
      operationIdMetadataKey: `${providerKind}CredentialOperationId`,
      operationDigestMetadataKey: `${providerKind}CredentialOperationDigest`,
      label: providerKind === "anthropic" ? "Anthropic API" : "Claude subscription",
    };
  }
  if (providerKind === "elevenlabs") {
    return {
      providerDomain: WORKSPACE_ELEVENLABS_CONNECTION_DOMAIN,
      credentialRole: WORKSPACE_ELEVENLABS_CONNECTION_ROLE,
      operationIdMetadataKey: "elevenlabsCredentialOperationId",
      operationDigestMetadataKey: "elevenlabsCredentialOperationDigest",
      label: "ElevenLabs",
    };
  }
  if (providerKind === "openai_live") {
    return {
      providerDomain: WORKSPACE_OPENAI_LIVE_CONNECTION_DOMAIN,
      credentialRole: WORKSPACE_OPENAI_LIVE_CONNECTION_ROLE,
      operationIdMetadataKey: "openai_liveCredentialOperationId",
      operationDigestMetadataKey: "openai_liveCredentialOperationDigest",
      label: "OpenAI live voice",
    };
  }
  if (providerKind === "opper") {
    return {
      providerDomain: WORKSPACE_OPPER_CONNECTION_DOMAIN,
      credentialRole: WORKSPACE_OPPER_CONNECTION_ROLE,
      operationIdMetadataKey: OPPER_CREDENTIAL_OPERATION_ID_METADATA_KEY,
      operationDigestMetadataKey: OPPER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
      label: "Opper",
    };
  }
  return providerKind === "vercel_gateway"
    ? {
        providerDomain: VERCEL_AI_GATEWAY_CONNECTION_DOMAIN,
        credentialRole: VERCEL_AI_GATEWAY_CONNECTION_ROLE,
        operationIdMetadataKey: VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_ID_METADATA_KEY,
        operationDigestMetadataKey: VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
        label: "Vercel AI Gateway",
      }
    : {
        providerDomain: WORKSPACE_OPENROUTER_CONNECTION_DOMAIN,
        credentialRole: WORKSPACE_OPENROUTER_CONNECTION_ROLE,
        operationIdMetadataKey: OPENROUTER_CREDENTIAL_OPERATION_ID_METADATA_KEY,
        operationDigestMetadataKey: OPENROUTER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
        label: "OpenRouter",
      };
}

async function lockWorkspaceProviderApiKeyConnection(
  db: Database,
  workspaceId: string,
  providerKind: WorkspaceProviderApiKeyConnectionKind,
): Promise<void> {
  const lockKey =
    providerKind === "vercel_gateway"
      ? `workspace-vercel-ai-gateway:${workspaceId}`
      : `workspace-${providerKind}:${workspaceId}`;
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
}

export async function upsertWorkspaceProviderApiKeyConnection(
  db: Database,
  providerKind: WorkspaceProviderApiKeyConnectionKind,
  input: UpsertWorkspaceProviderApiKeyConnectionInput,
): Promise<ConnectionMetadataWithVerification | null> {
  const spec = workspaceProviderApiKeyConnectionSpec(providerKind);
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockWorkspaceProviderApiKeyConnection(tx, input.workspaceId, providerKind);
        const rows = await tx
          .select({ ...connectionMetadataColumns, ...connectionAccessPolicyColumns })
          .from(schema.connections)
          .where(
            and(
              eq(schema.connections.accountId, input.accountId),
              eq(schema.connections.workspaceId, input.workspaceId),
              isNull(schema.connections.subjectId),
              sql`lower(${schema.connections.providerDomain}) = lower(${spec.providerDomain})`,
              eq(schema.connections.kind, "api_key"),
              sql`${schema.connections.metadata} ->> 'credentialRole' = ${spec.credentialRole}`,
            ),
          )
          .orderBy(
            desc(sql`(${schema.connections.status} = 'active')`),
            desc(schema.connections.updatedAt),
            desc(schema.connections.createdAt),
            desc(schema.connections.id),
          )
          .for("update");
        const metadata = {
          ...(input.metadata ?? {}),
          credentialRole: spec.credentialRole,
          [spec.operationIdMetadataKey]: input.operationId,
          [spec.operationDigestMetadataKey]: input.requestDigest,
        };
        const operationRow = rows.find(
          (row) => row.metadata[spec.operationIdMetadataKey] === input.operationId,
        );
        if (operationRow) {
          return operationRow.metadata[spec.operationDigestMetadataKey] === input.requestDigest
            ? mapConnectionMetadata(operationRow)
            : null;
        }
        if (rows.some((row) => row.status !== "revoked")) return null;
        return await createConnectionInScope(
          tx,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: null,
            providerDomain: spec.providerDomain,
            kind: "api_key",
            status: "active",
            credentialEncrypted: input.credentialEncrypted,
            grantedScopes: input.grantedScopes ?? [],
            expiresAt: input.expiresAt ?? null,
            metadata,
            createdBySubjectId: input.updatedBySubjectId,
            updatedBySubjectId: input.updatedBySubjectId,
          },
          // Reconnecting cannot reset an administrator's restrictions. Rows are newest first.
          rows[0] ? connectionAccessPolicySnapshot(rows[0]) : undefined,
        );
      }),
  );
}

export async function rotateWorkspaceProviderApiKeyConnection(
  db: Database,
  providerKind: WorkspaceProviderApiKeyConnectionKind,
  input: RotateWorkspaceProviderApiKeyConnectionInput,
): Promise<ConnectionMetadataWithVerification | null> {
  const spec = workspaceProviderApiKeyConnectionSpec(providerKind);
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockWorkspaceProviderApiKeyConnection(tx, input.workspaceId, providerKind);
        const rows = await tx
          .select({ ...connectionMetadataColumns, ...connectionAccessPolicyColumns })
          .from(schema.connections)
          .where(
            and(
              eq(schema.connections.accountId, input.accountId),
              eq(schema.connections.workspaceId, input.workspaceId),
              isNull(schema.connections.subjectId),
              sql`lower(${schema.connections.providerDomain}) = lower(${spec.providerDomain})`,
              eq(schema.connections.kind, "api_key"),
              sql`${schema.connections.metadata} ->> 'credentialRole' = ${spec.credentialRole}`,
            ),
          )
          .orderBy(desc(schema.connections.updatedAt), desc(schema.connections.id))
          .for("update");
        const operationRow = rows.find(
          (row) => row.metadata[spec.operationIdMetadataKey] === input.operationId,
        );
        if (operationRow) {
          return operationRow.status !== "revoked" &&
            operationRow.metadata[spec.operationDigestMetadataKey] === input.requestDigest
            ? mapConnectionMetadata(operationRow)
            : null;
        }
        const targetRow = rows.find((row) => row.id === input.connectionId);
        if (
          !targetRow ||
          targetRow.status === "revoked" ||
          targetRow.version !== input.expectedVersion
        ) {
          return null;
        }
        const metadata = {
          ...(input.metadata ?? {}),
          credentialRole: spec.credentialRole,
          [spec.operationIdMetadataKey]: input.operationId,
          [spec.operationDigestMetadataKey]: input.requestDigest,
        };
        for (const row of rows.filter((candidate) => candidate.status !== "revoked")) {
          const revoked = await revokeConnectionInScope(
            tx,
            input.workspaceId,
            row.id,
            input.updatedBySubjectId,
            row.version,
          );
          if (!revoked) {
            throw new Error(`${spec.label} connection changed during rotation`);
          }
        }
        return await createConnectionInScope(
          tx,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: null,
            providerDomain: spec.providerDomain,
            kind: "api_key",
            status: "active",
            credentialEncrypted: input.credentialEncrypted,
            grantedScopes: input.grantedScopes ?? [],
            expiresAt: input.expiresAt ?? null,
            metadata,
            createdBySubjectId: input.updatedBySubjectId,
            updatedBySubjectId: input.updatedBySubjectId,
          },
          connectionAccessPolicySnapshot(targetRow),
        );
      }),
  );
}

export async function revokeWorkspaceProviderApiKeyConnections(
  db: Database,
  providerKind: WorkspaceProviderApiKeyConnectionKind,
  input: RevokeWorkspaceProviderApiKeyConnectionsInput,
): Promise<ConnectionMetadataWithVerification | null> {
  const spec = workspaceProviderApiKeyConnectionSpec(providerKind);
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockWorkspaceProviderApiKeyConnection(tx, input.workspaceId, providerKind);
        const [targetRow] = await tx
          .select(connectionMetadataColumns)
          .from(schema.connections)
          .where(
            and(
              eq(schema.connections.accountId, input.accountId),
              eq(schema.connections.workspaceId, input.workspaceId),
              eq(schema.connections.id, input.connectionId),
              isNull(schema.connections.subjectId),
            ),
          )
          .for("update")
          .limit(1);
        if (
          !targetRow ||
          targetRow.providerDomain.toLowerCase() !== spec.providerDomain ||
          targetRow.kind !== "api_key" ||
          targetRow.metadata.credentialRole !== spec.credentialRole
        ) {
          return null;
        }
        // A replay of an already-committed DELETE is idempotent for that exact
        // connection generation. It must not sweep a newer provider connection
        // that was established after the original response was lost.
        if (targetRow.status === "revoked") {
          return mapConnectionMetadata(targetRow);
        }
        if (targetRow.version !== input.expectedVersion) {
          return null;
        }
        const providerRows = await tx
          .select(connectionMetadataColumns)
          .from(schema.connections)
          .where(
            and(
              eq(schema.connections.accountId, input.accountId),
              eq(schema.connections.workspaceId, input.workspaceId),
              isNull(schema.connections.subjectId),
              sql`lower(${schema.connections.providerDomain}) = lower(${spec.providerDomain})`,
              eq(schema.connections.kind, "api_key"),
              ne(schema.connections.status, "revoked"),
              sql`${schema.connections.metadata} ->> 'credentialRole' = ${spec.credentialRole}`,
            ),
          )
          .orderBy(desc(schema.connections.updatedAt), desc(schema.connections.id))
          .for("update");
        let result = mapConnectionMetadata(targetRow);
        const alsoRevokedConnectionIds: string[] = [];
        for (const row of providerRows) {
          const revoked = await revokeConnectionInScope(
            tx,
            input.workspaceId,
            row.id,
            input.updatedBySubjectId,
            row.version,
          );
          if (!revoked) {
            throw new Error(`${spec.label} connection changed during disconnect`);
          }
          if (row.id === input.connectionId) result = revoked;
          else alsoRevokedConnectionIds.push(row.id);
        }
        // The target was live (an already revoked one returned above): one
        // record for the disconnect, naming the older rows it also retired.
        if (input.audit) {
          await auditConnectionDisconnectInScope(tx, result, input.audit, {
            ...(alsoRevokedConnectionIds.length > 0 ? { alsoRevokedConnectionIds } : {}),
          });
        }
        return result;
      }),
  );
}

/** Compatibility wrapper for the existing Vercel AI Gateway create/replay contract. */
export async function upsertWorkspaceVercelAiGatewayConnection(
  db: Database,
  input: UpsertWorkspaceVercelAiGatewayConnectionInput,
): Promise<ConnectionMetadataWithVerification | null> {
  return await upsertWorkspaceProviderApiKeyConnection(db, "vercel_gateway", input);
}

export async function upsertWorkspaceOpenRouterConnection(
  db: Database,
  input: UpsertWorkspaceOpenRouterConnectionInput,
): Promise<ConnectionMetadataWithVerification | null> {
  return await upsertWorkspaceProviderApiKeyConnection(db, "openrouter", input);
}

/** Compatibility wrapper for the existing Vercel AI Gateway rotation contract. */
export async function rotateWorkspaceVercelAiGatewayConnection(
  db: Database,
  input: RotateWorkspaceVercelAiGatewayConnectionInput,
): Promise<ConnectionMetadataWithVerification | null> {
  return await rotateWorkspaceProviderApiKeyConnection(db, "vercel_gateway", input);
}

export async function rotateWorkspaceOpenRouterConnection(
  db: Database,
  input: RotateWorkspaceOpenRouterConnectionInput,
): Promise<ConnectionMetadataWithVerification | null> {
  return await rotateWorkspaceProviderApiKeyConnection(db, "openrouter", input);
}

/** Compatibility wrapper for the existing Vercel AI Gateway revoke contract. */
export async function revokeWorkspaceVercelAiGatewayConnections(
  db: Database,
  input: RevokeWorkspaceVercelAiGatewayConnectionsInput,
): Promise<ConnectionMetadataWithVerification | null> {
  return await revokeWorkspaceProviderApiKeyConnections(db, "vercel_gateway", input);
}

export async function revokeWorkspaceOpenRouterConnections(
  db: Database,
  input: RevokeWorkspaceOpenRouterConnectionsInput,
): Promise<ConnectionMetadataWithVerification | null> {
  return await revokeWorkspaceProviderApiKeyConnections(db, "openrouter", input);
}

export async function getWorkspaceProviderApiKeyConnectionMetadata(
  db: Database,
  workspaceId: string,
  providerKind: WorkspaceProviderApiKeyConnectionKind,
): Promise<{ connectionId: string; version: number } | null> {
  return workspaceProviderApiKeyConnectionMetadataFromConnections(
    await listConnectionsMetadata(db, workspaceId, null),
    providerKind,
  );
}

/** Select readiness from an already authorized, newest-first metadata read. */
export function workspaceProviderApiKeyConnectionMetadataFromConnections(
  connections: readonly ConnectionMetadata[],
  providerKind: WorkspaceProviderApiKeyConnectionKind,
): { connectionId: string; version: number } | null {
  const spec = workspaceProviderApiKeyConnectionSpec(providerKind);
  const connection = connections.find(
    (candidate) =>
      candidate.subjectId === null &&
      candidate.providerDomain.toLowerCase() === spec.providerDomain &&
      candidate.kind === "api_key" &&
      candidate.status === "active" &&
      candidate.metadata.credentialRole === spec.credentialRole,
  );
  return connection ? { connectionId: connection.id, version: connection.version } : null;
}

/** Metadata-only capability revision input; never selects/decrypts the API key. */
export async function getWorkspaceVercelAiGatewayConnectionMetadata(
  db: Database,
  workspaceId: string,
): Promise<{ connectionId: string; version: number } | null> {
  return await getWorkspaceProviderApiKeyConnectionMetadata(db, workspaceId, "vercel_gateway");
}

/**
 * The workspace's own GPT-Live key connection and the OpenAI region its
 * metadata names, without reading the key.
 */
export async function getWorkspaceOpenAiLiveConnection(
  db: Database,
  workspaceId: string,
): Promise<{ connectionId: string; region: "us" | "eu" } | null> {
  return workspaceOpenAiLiveConnectionFromConnections(
    await listConnectionsMetadata(db, workspaceId, null),
  );
}

/** As getWorkspaceOpenAiLiveConnection, from an already authorized metadata read. */
export function workspaceOpenAiLiveConnectionFromConnections(
  connections: readonly ConnectionMetadata[],
): { connectionId: string; region: "us" | "eu" } | null {
  const spec = workspaceProviderApiKeyConnectionSpec("openai_live");
  const connection = connections.find(
    (candidate) =>
      candidate.subjectId === null &&
      candidate.providerDomain.toLowerCase() === spec.providerDomain &&
      candidate.kind === "api_key" &&
      candidate.status === "active" &&
      candidate.metadata.credentialRole === spec.credentialRole,
  );
  return connection
    ? { connectionId: connection.id, region: workspaceOpenAiLiveRegion(connection.metadata) }
    : null;
}

export async function getWorkspaceOpenRouterConnectionMetadata(
  db: Database,
  workspaceId: string,
): Promise<{ connectionId: string; version: number } | null> {
  return await getWorkspaceProviderApiKeyConnectionMetadata(db, workspaceId, "openrouter");
}

export async function getWorkspaceOpperConnectionMetadata(
  db: Database,
  workspaceId: string,
): Promise<{ connectionId: string; version: number } | null> {
  return await getWorkspaceProviderApiKeyConnectionMetadata(db, workspaceId, "opper");
}

export async function workspaceOpperConnectionActive(
  db: Database,
  workspaceId: string,
): Promise<boolean> {
  return (await getWorkspaceOpperConnectionMetadata(db, workspaceId)) !== null;
}

export async function workspaceVercelAiGatewayConnectionActive(
  db: Database,
  workspaceId: string,
): Promise<boolean> {
  return (await getWorkspaceVercelAiGatewayConnectionMetadata(db, workspaceId)) !== null;
}

export async function workspaceOpenRouterConnectionActive(
  db: Database,
  workspaceId: string,
): Promise<boolean> {
  return (await getWorkspaceOpenRouterConnectionMetadata(db, workspaceId)) !== null;
}

export async function loadWorkspaceProviderApiKey(
  db: Database,
  settings: Settings,
  workspaceId: string,
  providerKind: WorkspaceProviderApiKeyConnectionKind,
  turnModelId?: string | null,
  connectionMetadata?: readonly ConnectionMetadataWithVerification[],
): Promise<string | null> {
  if (providerKind === "claude_subscription" && !settings.claudeSubscriptionEnabled) return null;
  const spec = workspaceProviderApiKeyConnectionSpec(providerKind);
  const metadata = (
    connectionMetadata ?? (await listConnectionsMetadata(db, workspaceId, null))
  ).find(
    (connection) =>
      connection.subjectId === null &&
      connection.providerDomain.toLowerCase() === spec.providerDomain &&
      connection.kind === "api_key" &&
      connection.status === "active" &&
      connection.metadata.credentialRole === spec.credentialRole,
  );
  if (!metadata) {
    return null;
  }
  const connection = await loadConnectionCredentialForBroker(db, settings, {
    workspaceId,
    connectionId: metadata.id,
    providerDomain: spec.providerDomain,
    kind: "api_key",
    allowSubjectOwned: false,
  });
  if (
    !connection ||
    connection.status !== "active" ||
    connection.metadata.credentialRole !== spec.credentialRole
  ) {
    return null;
  }
  if (turnModelId) {
    await assertModelConnectionAllowsTurn(db, {
      workspaceId,
      subjectId: "worker:model-access",
      modelId: turnModelId,
      workspaceProviderConnectionId: connection.id,
    });
  }
  const apiKey = connection.credential.apiKey;
  return typeof apiKey === "string" && apiKey.trim().length > 0 ? apiKey : null;
}

/** Resolve only the reviewed workspace-shared AI Gateway credential shape. */
export async function loadWorkspaceVercelAiGatewayApiKey(
  db: Database,
  settings: Settings,
  workspaceId: string,
  turnModelId?: string | null,
  connectionMetadata?: readonly ConnectionMetadataWithVerification[],
): Promise<string | null> {
  return await loadWorkspaceProviderApiKey(
    db,
    settings,
    workspaceId,
    "vercel_gateway",
    turnModelId?.startsWith("workspace-gateway/") ? turnModelId : null,
    connectionMetadata,
  );
}

/** Resolve only the reviewed workspace-shared OpenRouter credential shape. */
export async function loadWorkspaceOpenRouterApiKey(
  db: Database,
  settings: Settings,
  workspaceId: string,
  turnModelId?: string | null,
  connectionMetadata?: readonly ConnectionMetadataWithVerification[],
): Promise<string | null> {
  return await loadWorkspaceProviderApiKey(
    db,
    settings,
    workspaceId,
    "openrouter",
    turnModelId?.startsWith("workspace-openrouter/") ? turnModelId : null,
    connectionMetadata,
  );
}

/** Resolve only the reviewed workspace-shared Opper credential shape. */
export async function loadWorkspaceOpperApiKey(
  db: Database,
  settings: Settings,
  workspaceId: string,
  turnModelId?: string | null,
  connectionMetadata?: readonly ConnectionMetadataWithVerification[],
): Promise<string | null> {
  return await loadWorkspaceProviderApiKey(
    db,
    settings,
    workspaceId,
    "opper",
    turnModelId?.startsWith("workspace-opper/") ? turnModelId : null,
    connectionMetadata,
  );
}

/**
 * Worker-only immutable credential lease for an asynchronous video operation.
 * The operation copies the already-encrypted credential envelope before its
 * accepted receipt commits, so a later workspace disconnect cannot strand a
 * paid provider job. Never expose this return value from an API route.
 */
export async function loadWorkspaceVercelAiGatewayCredentialLease(
  db: Database,
  settings: Settings,
  workspaceId: string,
): Promise<{
  connectionId: string;
  version: number;
  credentialEncrypted: string;
  apiKey: string;
} | null> {
  return await withConnectionSubjectRls(db, workspaceId, null, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.connections)
      .where(
        and(
          eq(schema.connections.workspaceId, workspaceId),
          isNull(schema.connections.subjectId),
          sql`lower(${schema.connections.providerDomain}) = lower(${VERCEL_AI_GATEWAY_CONNECTION_DOMAIN})`,
          eq(schema.connections.kind, "api_key"),
          eq(schema.connections.status, "active"),
        ),
      )
      .orderBy(desc(schema.connections.updatedAt), desc(schema.connections.id))
      .limit(1);
    if (!row || row.metadata.credentialRole !== VERCEL_AI_GATEWAY_CONNECTION_ROLE) return null;
    const key = environmentsEncryptionKeyBytes(settings);
    if (!key) {
      throw new Error(
        "workspace AI Gateway credential requires OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY",
      );
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(decryptEnvironmentValue(key, row.credentialEncrypted));
    } catch {
      // JSON parser errors can quote decrypted plaintext. Never attach them to
      // a worker error that may be serialized into Temporal history or logs.
      throw new Error("workspace AI Gateway credential could not be decrypted");
    }
    const apiKey =
      decoded && typeof decoded === "object" && !Array.isArray(decoded)
        ? (decoded as Record<string, unknown>).apiKey
        : null;
    if (typeof apiKey !== "string" || apiKey.trim().length === 0) return null;
    return {
      connectionId: row.id,
      version: row.version,
      credentialEncrypted: row.credentialEncrypted,
      apiKey,
    };
  });
}
