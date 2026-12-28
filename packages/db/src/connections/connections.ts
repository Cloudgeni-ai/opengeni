import type { ConnectionKind, ConnectionStatus } from "@opengeni/contracts";
import { type SQL, and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../schema";
import {
  type ConnectionMetadataWithVerification,
  connectionMetadataColumns,
  connectionSubjectVisibility,
  getConnectionMetadata,
  mapConnectionMetadata,
  withConnectionSubjectRls,
} from "../connection-metadata";
import type { ConnectionOAuthClient } from "../connection-oauth-client";
import { type Database, setSubjectRlsContext, withRlsContext } from "../database";
import {
  CONNECTION_DISCONNECTED_AUDIT_ACTION,
  type DisconnectAuditActor,
  insertDisconnectAuditEventInScope,
} from "../disconnect-audit";
import { nestedPostgresSqlState, safeDatabaseErrorFacts } from "../persistence-errors";

export type CreateConnectionInput = {
  accountId: string;
  workspaceId: string;
  subjectId?: string | null;
  providerDomain: string;
  kind: ConnectionKind;
  status?: ConnectionStatus;
  credentialEncrypted: string;
  grantedScopes?: string[];
  expiresAt?: Date | null;
  verifiedInstallAt?: Date | null;
  verifiedInstallVersion?: number | null;
  metadata?: Record<string, unknown>;
  /** See connectionAccountIdentityKey; omit when the account is unverified. */
  accountIdentityKey?: string | null;
  /** The person's own name for the connection (already normalized). */
  label?: string | null;
  /**
   * OAuth connections: the client their refresh authenticates with. Only the
   * server's own connect flows pass it; see connection-oauth-client.ts.
   */
  oauthClient?: ConnectionOAuthClient | null;
  createdBySubjectId?: string | null;
  updatedBySubjectId?: string | null;
};

export type UpdateConnectionInput = {
  workspaceId: string;
  connectionId: string;
  visibleToSubjectId?: string | null;
  expectedVersion?: number | undefined;
  subjectId?: string | null;
  providerDomain?: string;
  kind?: ConnectionKind;
  status?: ConnectionStatus;
  credentialEncrypted?: string;
  grantedScopes?: string[];
  expiresAt?: Date | null;
  verifiedInstallAt?: Date | null;
  verifiedInstallVersion?: number | null;
  metadata?: Record<string, unknown>;
  /**
   * See connectionAccountIdentityKey. Undefined keeps the stored key, unless
   * the update replaces the credential: then the key is cleared.
   */
  accountIdentityKey?: string | null;
  /**
   * The key the writer derives from the stored row's own verified account,
   * for a row saved before keys existed. With `accountIdentityKey` equal to
   * it (and no scope lost) the reconnect keeps `authorityGeneration`.
   */
  previousAccountIdentityKey?: string | null;
  /**
   * The new credential's verified account key, when the writer cannot store
   * it on this row (another live row of the same owner already holds it, as
   * for a legacy duplicate). It counts like `accountIdentityKey` for keeping
   * `authorityGeneration`, but the row stays without a key. Pass it only
   * after verifying the new credential is that account; it is ignored when
   * `accountIdentityKey` is given (including null, an unverified account).
   */
  vouchedAccountIdentityKey?: string | null;
  /** Rename: display only, so it changes neither `version` nor authority. */
  label?: string | null;
  /**
   * The OAuth client the credential refreshes with (connection-oauth-client.ts).
   * Undefined keeps the stored one, unless the update replaces the credential:
   * a credential the writer did not bind to a client loses the binding.
   */
  oauthClient?: ConnectionOAuthClient | null;
  updatedBySubjectId?: string | null;
};

export type PersistProviderOAuthConnectionInput = CreateConnectionInput & {
  /** Server continuation reauthorization; runs inside the credential transaction. */
  authorize?: (tx: Database) => Promise<void>;
  visibleToSubjectId: string;
  credentialRole: string;
  providerFamily: string;
  providerPrincipalId: string;
  requestedConnectionId?: string;
  requestedConnectionVersion?: number;
  /**
   * Require this exact subject to retain live workspace authority in the same
   * transaction that persists the credential. This is only a consistency
   * fence: the caller must separately prove that the subject is the
   * authenticated managed human before opting in.
   */
  requireLiveUserAuthority?: boolean;
  /** Permission that must remain present while the owner row is locked. */
  requiredLiveUserPermission?: "connections:write";
  /**
   * Permit the canonical managed-human personal-workspace exception when no
   * ordinary membership row exists. The caller must have authenticated that
   * exact human before opting in.
   */
  allowCanonicalPersonalWorkspaceOwner?: boolean;
  /** Keep at most one non-revoked provider principal for this owner/family. */
  exclusiveProviderPrincipalPerOwner?: boolean;
  /** Existing values for these metadata keys survive exact-principal convergence. */
  preserveExistingMetadataKeys?: readonly string[];
};

export type UpdateSlackBotDocumentDestinationInput = {
  accountId: string;
  workspaceId: string;
  connectionId: string;
  visibleToSubjectId: string;
  expectedVersion: number;
  metadata: Record<string, unknown>;
  updatedBySubjectId: string;
};

export type TransitionConnectionStateInput = {
  workspaceId: string;
  connectionId: string;
  visibleToSubjectId?: string | null;
  expectedVersion: number;
  status?: ConnectionStatus;
  metadata: Record<string, unknown>;
  lastError?: string | null;
  updatedBySubjectId?: string | null;
};

export type DisconnectConnectionIdempotentlyInput = {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  connectionId: string;
  expectedVersion: number;
  idempotencyKey: string;
  metadata: Record<string, unknown>;
  lastError?: string | null;
  updatedBySubjectId?: string | null;
  /** Audit the disconnect, in its transaction, as this actor (never on a replay). */
  audit?: DisconnectAuditActor | null;
};

export class ConnectionDisconnectIdempotencyError extends Error {
  readonly code = "IDEMPOTENCY_KEY_REUSED";

  constructor() {
    super("The disconnect idempotency key was already used with different input");
    this.name = "ConnectionDisconnectIdempotencyError";
  }
}

export class ConnectionDisconnectGenerationError extends Error {
  readonly code = "CONNECTION_GENERATION_CHANGED";

  constructor() {
    super("The disconnect operation belongs to an older connection generation");
    this.name = "ConnectionDisconnectGenerationError";
  }
}

export function connectionExactSubject(subjectId?: string | null): SQL {
  return subjectId
    ? eq(schema.connections.subjectId, subjectId)
    : isNull(schema.connections.subjectId);
}

export function personalSlackCanonicalConnectionOrder(): SQL[] {
  return [
    sql`case ${schema.connections.status}
      when 'active' then 0
      when 'needs_reauth' then 1
      when 'error' then 2
      when 'revoked' then 3
      else 4
    end`,
    desc(schema.connections.updatedAt),
    desc(schema.connections.createdAt),
    desc(schema.connections.id),
  ];
}

export const connectionAccessPolicyColumns = {
  allowedModelIds: schema.connections.allowedModelIds,
  allowedWorkspaceIds: schema.connections.allowedWorkspaceIds,
  allowPersonalWorkspaces: schema.connections.allowPersonalWorkspaces,
  accessPolicyVersion: schema.connections.accessPolicyVersion,
  accessPolicyUpdatedBy: schema.connections.accessPolicyUpdatedBy,
  accessPolicyUpdatedAt: schema.connections.accessPolicyUpdatedAt,
};

// Internal-only: credential replacement preserves the locked connection's access policy.
// Public connection creation must not accept these administration-owned fields.
type ConnectionAccessPolicySnapshot = Pick<
  typeof schema.connections.$inferSelect,
  | "allowedModelIds"
  | "allowedWorkspaceIds"
  | "allowPersonalWorkspaces"
  | "accessPolicyVersion"
  | "accessPolicyUpdatedBy"
  | "accessPolicyUpdatedAt"
>;

export function connectionAccessPolicySnapshot(
  row: ConnectionAccessPolicySnapshot,
): ConnectionAccessPolicySnapshot {
  return {
    allowedModelIds: row.allowedModelIds,
    allowedWorkspaceIds: row.allowedWorkspaceIds,
    allowPersonalWorkspaces: row.allowPersonalWorkspaces,
    accessPolicyVersion: row.accessPolicyVersion,
    accessPolicyUpdatedBy: row.accessPolicyUpdatedBy,
    accessPolicyUpdatedAt: row.accessPolicyUpdatedAt,
  };
}

export async function createConnectionInScope(
  db: Database,
  input: CreateConnectionInput,
  accessPolicy?: ConnectionAccessPolicySnapshot,
): Promise<ConnectionMetadataWithVerification> {
  const [row] = await db
    .insert(schema.connections)
    .values({
      ...accessPolicy,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      subjectId: input.subjectId ?? null,
      providerDomain: input.providerDomain,
      kind: input.kind,
      status: input.status ?? "active",
      credentialEncrypted: input.credentialEncrypted,
      grantedScopes: input.grantedScopes ?? [],
      expiresAt: input.expiresAt ?? null,
      verifiedInstallAt: input.verifiedInstallAt ?? null,
      verifiedInstallVersion: input.verifiedInstallVersion ?? null,
      metadata: input.metadata ?? {},
      accountIdentityKey: input.accountIdentityKey ?? null,
      label: input.label ?? null,
      oauthClient: input.oauthClient ?? null,
      createdBySubjectId: input.createdBySubjectId ?? null,
      updatedBySubjectId: input.updatedBySubjectId ?? input.createdBySubjectId ?? null,
    })
    .returning(connectionMetadataColumns)
    .catch(rethrowAccountIdentityConflict);
  if (!row) {
    throw new Error("Failed to create connection");
  }
  return mapConnectionMetadata(row);
}

export class ConnectionCreateIdempotencyError extends Error {
  constructor() {
    super("Connection operationId was already used with different input");
    this.name = "ConnectionCreateIdempotencyError";
  }
}

export async function getConnectionCreationResult(
  db: Database,
  input: { accountId: string; workspaceId: string; subjectId: string; operationId: string },
) {
  return withRlsContext(db, input, async (tx) => {
    await setSubjectRlsContext(tx, input.subjectId);
    const [receipt] = await tx
      .select({ id: schema.connections.id })
      .from(schema.connections)
      .where(
        and(
          eq(schema.connections.workspaceId, input.workspaceId),
          eq(schema.connections.createdBySubjectId, input.subjectId),
          eq(schema.connections.createOperationId, input.operationId),
        ),
      )
      .limit(1);
    return receipt
      ? getConnectionMetadata(tx, input.workspaceId, receipt.id, input.subjectId)
      : null;
  });
}

export async function createConnectionIdempotently(
  db: Database,
  input: CreateConnectionInput & {
    operation?: { id: string; requestDigest: string };
    /** Runs inside the first creation transaction, never on operation replay. */
    onCreated?: (
      tx: Database,
      connection: Awaited<ReturnType<typeof createConnection>>,
    ) => Promise<void>;
  },
) {
  const operation = input.operation;
  if (!operation) {
    if (input.onCreated) throw new Error("Initial connection setup requires an operationId");
    return createConnection(db, input);
  }
  const actor = input.createdBySubjectId;
  if (!actor) throw new Error("Idempotent connection creation requires an initiating subject");
  return withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      await setSubjectRlsContext(tx, actor);
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`connection-create:${input.workspaceId}:${actor}:${operation.id}`}, 0))`,
      );
      const [existing] = await tx
        .select({
          id: schema.connections.id,
          digest: schema.connections.createRequestDigest,
        })
        .from(schema.connections)
        .where(
          and(
            eq(schema.connections.workspaceId, input.workspaceId),
            eq(schema.connections.createdBySubjectId, actor),
            eq(schema.connections.createOperationId, operation.id),
          ),
        )
        .limit(1);
      if (existing) {
        if (existing.digest !== operation.requestDigest)
          throw new ConnectionCreateIdempotencyError();
        const connection = await getConnectionMetadata(tx, input.workspaceId, existing.id, actor);
        if (!connection) throw new ConnectionCreateIdempotencyError();
        return connection;
      }
      const connection = await createConnection(tx, input);
      await input.onCreated?.(tx, connection);
      const [receipt] = await tx
        .update(schema.connections)
        .set({
          createOperationId: operation.id,
          createRequestDigest: operation.requestDigest,
        })
        .where(
          and(
            eq(schema.connections.workspaceId, input.workspaceId),
            eq(schema.connections.id, connection.id),
          ),
        )
        .returning({ id: schema.connections.id });
      if (!receipt) throw new Error("Connection creation receipt was not persisted");
      return connection;
    },
  );
}

/**
 * The key that makes a connection one verified provider account of one
 * integration: `parts` name the integration (backend, provider, resource) and
 * then the account as the provider identifies it. Each owner (a person within
 * an organization, or a workspace) holds at most one live connection per key;
 * a second insert or reactivation fails with ConnectionAccountAlreadyConnectedError.
 * Writers stamp it only for an account they verified: an unknown account is
 * never deduplicated on a guess.
 */
export function connectionAccountIdentityKey(parts: readonly string[]): string {
  if (parts.length < 2 || parts.some((part) => typeof part !== "string" || !part))
    throw new Error("A connection account identity needs its integration and account");
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Another live connection of the same owner already holds this account. */
export class ConnectionAccountAlreadyConnectedError extends Error {
  constructor() {
    super("This account is already connected");
    this.name = "ConnectionAccountAlreadyConnectedError";
  }
}

/** Whether an error is the live-account uniqueness check (migration 1481). */
export function isConnectionAccountIdentityConflict(error: unknown): boolean {
  if (error instanceof ConnectionAccountAlreadyConnectedError) return true;
  return (
    nestedPostgresSqlState(error) === "23505" &&
    safeDatabaseErrorFacts(error).constraint === "connections_live_account_identity_uq"
  );
}

function rethrowAccountIdentityConflict(error: unknown): never {
  throw isConnectionAccountIdentityConflict(error)
    ? new ConnectionAccountAlreadyConnectedError()
    : error;
}

export async function createConnection(
  db: Database,
  input: CreateConnectionInput,
): Promise<ConnectionMetadataWithVerification> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      if (input.subjectId) {
        await setSubjectRlsContext(scopedDb, input.subjectId);
      }
      return await createConnectionInScope(scopedDb, input);
    },
  );
}

/**
 * A new credential advances the connection's authority generation, so work
 * accepted with the old one stops using it, unless it is the same verified
 * account signing in again: the stored row already holds this account's key,
 * and the new grant keeps every scope the row had. Then it is a fresh token
 * for the same authority, and accepted turns keep working through the
 * reconnect. "openid" is not access: a sign-in leaves it out of the grant, but
 * a token refresh stores the provider's own list with it. A different account, a narrower grant, an unverified account, a
 * status change (the connections trigger advances it) or an owner change
 * (immutable) still advance it.
 */
function sameAccountReconnectGeneration(input: UpdateConnectionInput) {
  const next = sql`${schema.connections.authorityGeneration} + 1`;
  const incoming =
    input.accountIdentityKey !== undefined
      ? input.accountIdentityKey
      : input.vouchedAccountIdentityKey;
  if (!incoming) return next;
  // A row saved before keys existed carries none; the writer then vouches
  // for the stored row's account with the key it derives from that row.
  const stored = input.previousAccountIdentityKey
    ? sql`coalesce(${schema.connections.accountIdentityKey}, ${input.previousAccountIdentityKey})`
    : sql`${schema.connections.accountIdentityKey}`;
  const keepsScopes =
    input.grantedScopes === undefined
      ? sql`true`
      : sql`${JSON.stringify(input.grantedScopes)}::jsonb @> (${schema.connections.grantedScopes} - 'openid'::text)`;
  return sql`case
    when ${stored} = ${incoming} and ${keepsScopes}
      then ${schema.connections.authorityGeneration}
    else ${next}
  end`;
}

export async function updateConnectionInScope(
  db: Database,
  input: UpdateConnectionInput,
): Promise<ConnectionMetadataWithVerification | null> {
  const set = {
    updatedAt: new Date(),
    ...(input.providerDomain !== undefined ? { providerDomain: input.providerDomain } : {}),
    ...(input.subjectId !== undefined ? { subjectId: input.subjectId } : {}),
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.credentialEncrypted !== undefined
      ? {
          credentialEncrypted: input.credentialEncrypted,
          version: sql`${schema.connections.version} + 1`,
          authorityGeneration: sameAccountReconnectGeneration(input),
          lastError: null,
        }
      : {}),
    ...(input.grantedScopes !== undefined ? { grantedScopes: input.grantedScopes } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.verifiedInstallAt !== undefined
      ? { verifiedInstallAt: input.verifiedInstallAt }
      : {}),
    ...(input.verifiedInstallVersion !== undefined
      ? { verifiedInstallVersion: input.verifiedInstallVersion }
      : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    // A credential replaced by a writer that verified no account no longer
    // vouches for the stored one: it loses the key (and its unique slot).
    ...(input.accountIdentityKey !== undefined
      ? { accountIdentityKey: input.accountIdentityKey }
      : input.credentialEncrypted !== undefined
        ? { accountIdentityKey: null }
        : {}),
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(input.oauthClient !== undefined
      ? { oauthClient: input.oauthClient }
      : input.credentialEncrypted !== undefined
        ? { oauthClient: null }
        : {}),
    ...(input.updatedBySubjectId !== undefined
      ? { updatedBySubjectId: input.updatedBySubjectId }
      : {}),
  };
  const [row] = await db
    .update(schema.connections)
    .set(set)
    .where(
      and(
        eq(schema.connections.workspaceId, input.workspaceId),
        eq(schema.connections.id, input.connectionId),
        connectionSubjectVisibility(input.visibleToSubjectId),
        ...(input.expectedVersion !== undefined
          ? [eq(schema.connections.version, input.expectedVersion)]
          : []),
      ),
    )
    .returning(connectionMetadataColumns)
    .catch(rethrowAccountIdentityConflict);
  return row ? mapConnectionMetadata(row) : null;
}

export async function updateConnection(
  db: Database,
  input: UpdateConnectionInput,
): Promise<ConnectionMetadataWithVerification | null> {
  return await withConnectionSubjectRls(
    db,
    input.workspaceId,
    input.visibleToSubjectId,
    async (scopedDb) => await updateConnectionInScope(scopedDb, input),
  );
}

async function updateSlackBotDocumentDestinationInScope(
  db: Database,
  input: UpdateSlackBotDocumentDestinationInput,
): Promise<ConnectionMetadataWithVerification | null> {
  const [row] = await db
    .update(schema.connections)
    .set({
      metadata: input.metadata,
      version: sql`${schema.connections.version} + 1`,
      // The install-verification trigger intentionally invalidates proof when
      // metadata or version changes without a deliberate proof transition.
      // Carry the proof to the exact new CAS generation in the same statement.
      verifiedInstallVersion: sql`${schema.connections.version} + 1`,
      updatedBySubjectId: input.updatedBySubjectId,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.connections.accountId, input.accountId),
        eq(schema.connections.workspaceId, input.workspaceId),
        eq(schema.connections.id, input.connectionId),
        connectionSubjectVisibility(input.visibleToSubjectId),
        isNull(schema.connections.subjectId),
        eq(schema.connections.providerDomain, "slack.com"),
        eq(schema.connections.kind, "app_install"),
        eq(schema.connections.version, input.expectedVersion),
        eq(schema.connections.verifiedInstallVersion, input.expectedVersion),
        isNotNull(schema.connections.verifiedInstallAt),
      ),
    )
    .returning(connectionMetadataColumns);
  return row ? mapConnectionMetadata(row) : null;
}

/**
 * Updates only pre-validated workspace Slack-bot destination metadata while
 * atomically advancing its install proof to the new connection generation.
 * A stale version or already-invalid proof returns null without writing.
 */
export async function updateSlackBotDocumentDestination(
  db: Database,
  input: UpdateSlackBotDocumentDestinationInput,
): Promise<ConnectionMetadataWithVerification | null> {
  return await withConnectionSubjectRls(
    db,
    input.workspaceId,
    input.visibleToSubjectId,
    async (scopedDb) => await updateSlackBotDocumentDestinationInScope(scopedDb, input),
  );
}

async function transitionConnectionStateInScope(
  db: Database,
  input: TransitionConnectionStateInput,
): Promise<ConnectionMetadataWithVerification | null> {
  const [row] = await db
    .update(schema.connections)
    .set({
      ...(input.status !== undefined ? { status: input.status } : {}),
      metadata: input.metadata,
      ...(input.lastError !== undefined ? { lastError: input.lastError } : {}),
      version: sql`${schema.connections.version} + 1`,
      ...(input.updatedBySubjectId !== undefined
        ? { updatedBySubjectId: input.updatedBySubjectId }
        : {}),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.connections.workspaceId, input.workspaceId),
        eq(schema.connections.id, input.connectionId),
        connectionSubjectVisibility(input.visibleToSubjectId),
        eq(schema.connections.version, input.expectedVersion),
      ),
    )
    .returning(connectionMetadataColumns);
  return row ? mapConnectionMetadata(row) : null;
}

/**
 * Applies a metadata/status lifecycle transition behind the connection's
 * existing `(id, version)` fence. Unlike ordinary metadata edits, every
 * transition advances the version so concurrent refresh, disconnect,
 * reconnect, source-selection, and lifecycle operations cannot overwrite one
 * another from stale snapshots.
 */
export async function transitionConnectionState(
  db: Database,
  input: TransitionConnectionStateInput,
): Promise<ConnectionMetadataWithVerification | null> {
  return await withConnectionSubjectRls(
    db,
    input.workspaceId,
    input.visibleToSubjectId,
    async (scopedDb) => await transitionConnectionStateInScope(scopedDb, input),
  );
}

const connectionDisconnectOperationColumns = {
  accountId: schema.connectionDisconnectOperations.accountId,
  workspaceId: schema.connectionDisconnectOperations.workspaceId,
  connectionId: schema.connectionDisconnectOperations.connectionId,
  subjectId: schema.connectionDisconnectOperations.subjectId,
  idempotencyKey: schema.connectionDisconnectOperations.idempotencyKey,
  expectedVersion: schema.connectionDisconnectOperations.expectedVersion,
  resultVersion: schema.connectionDisconnectOperations.resultVersion,
};

/**
 * Disconnects one exact subject-owned connection generation and records the
 * caller's durable operation identity in the same transaction. Exact retries
 * converge only while the produced generation remains current; a reconnect or
 * any other later transition fences the old operation permanently.
 */
export async function disconnectConnectionIdempotently(
  db: Database,
  input: DisconnectConnectionIdempotentlyInput,
): Promise<ConnectionMetadataWithVerification | null> {
  return await withConnectionSubjectRls(
    db,
    input.workspaceId,
    input.subjectId,
    async (scopedDb) => {
      const [connectionRow] = await scopedDb
        .select(connectionMetadataColumns)
        .from(schema.connections)
        .where(
          and(
            eq(schema.connections.accountId, input.accountId),
            eq(schema.connections.workspaceId, input.workspaceId),
            eq(schema.connections.id, input.connectionId),
            eq(schema.connections.subjectId, input.subjectId),
          ),
        )
        .for("update");
      if (!connectionRow) return null;
      const connection = mapConnectionMetadata(connectionRow);

      const [replayed] = await scopedDb
        .select(connectionDisconnectOperationColumns)
        .from(schema.connectionDisconnectOperations)
        .where(
          and(
            eq(schema.connectionDisconnectOperations.workspaceId, input.workspaceId),
            eq(schema.connectionDisconnectOperations.subjectId, input.subjectId),
            eq(schema.connectionDisconnectOperations.idempotencyKey, input.idempotencyKey),
          ),
        )
        .limit(1);
      if (replayed) {
        if (
          replayed.accountId !== input.accountId ||
          replayed.connectionId !== input.connectionId ||
          replayed.expectedVersion !== input.expectedVersion
        ) {
          throw new ConnectionDisconnectIdempotencyError();
        }
        if (connection.version !== replayed.resultVersion) {
          throw new ConnectionDisconnectGenerationError();
        }
        return connection;
      }

      if (connection.version !== input.expectedVersion) {
        throw new ConnectionDisconnectGenerationError();
      }

      const [inserted] = await scopedDb
        .insert(schema.connectionDisconnectOperations)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          connectionId: input.connectionId,
          subjectId: input.subjectId,
          idempotencyKey: input.idempotencyKey,
          expectedVersion: input.expectedVersion,
          resultVersion: input.expectedVersion + 1,
        })
        .onConflictDoNothing()
        .returning(connectionDisconnectOperationColumns);
      if (!inserted) {
        const [conflictingKey] = await scopedDb
          .select(connectionDisconnectOperationColumns)
          .from(schema.connectionDisconnectOperations)
          .where(
            and(
              eq(schema.connectionDisconnectOperations.workspaceId, input.workspaceId),
              eq(schema.connectionDisconnectOperations.subjectId, input.subjectId),
              eq(schema.connectionDisconnectOperations.idempotencyKey, input.idempotencyKey),
            ),
          )
          .limit(1);
        if (
          !conflictingKey ||
          conflictingKey.accountId !== input.accountId ||
          conflictingKey.connectionId !== input.connectionId ||
          conflictingKey.expectedVersion !== input.expectedVersion
        ) {
          throw new ConnectionDisconnectIdempotencyError();
        }
        if (connection.version !== conflictingKey.resultVersion) {
          throw new ConnectionDisconnectGenerationError();
        }
        return connection;
      }

      const [updated] = await scopedDb
        .update(schema.connections)
        .set({
          status: "revoked",
          metadata: input.metadata,
          ...(input.lastError !== undefined ? { lastError: input.lastError } : {}),
          version: sql`${schema.connections.version} + 1`,
          ...(input.updatedBySubjectId !== undefined
            ? { updatedBySubjectId: input.updatedBySubjectId }
            : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.connections.accountId, input.accountId),
            eq(schema.connections.workspaceId, input.workspaceId),
            eq(schema.connections.id, input.connectionId),
            eq(schema.connections.subjectId, input.subjectId),
            eq(schema.connections.version, input.expectedVersion),
          ),
        )
        .returning(connectionMetadataColumns);
      if (!updated) {
        throw new ConnectionDisconnectGenerationError();
      }
      const disconnected = mapConnectionMetadata(updated);
      if (input.audit && connection.status !== "revoked") {
        await auditConnectionDisconnectInScope(scopedDb, disconnected, input.audit);
      }
      return disconnected;
    },
  );
}

/**
 * Record one connection's disconnect (`connection.disconnected`) inside the
 * transaction that revoked it. Only non-secret facts: the provider domain,
 * the connection kind, its ownership and its credential role.
 */
export async function auditConnectionDisconnectInScope(
  tx: Database,
  connection: ConnectionMetadataWithVerification,
  actor: DisconnectAuditActor,
  details: Record<string, string | readonly string[] | undefined> = {},
): Promise<void> {
  const credentialRole = connection.metadata.credentialRole;
  await insertDisconnectAuditEventInScope(tx, {
    accountId: connection.accountId,
    workspaceId: connection.workspaceId,
    action: CONNECTION_DISCONNECTED_AUDIT_ACTION,
    actor,
    target: { type: "connection", id: connection.id, providerDomain: connection.providerDomain },
    details: {
      connectionKind: connection.kind,
      ownership: connection.subjectId === null ? "workspace" : "personal",
      ...(typeof credentialRole === "string" ? { credentialRole } : {}),
      ...details,
    },
  });
}

/**
 * Revoke one connection and, when `audit` names the actor, record the
 * disconnect in the same transaction. Only a transition from a live status is
 * audited: re-revoking an already revoked row records nothing.
 */
export async function revokeConnectionAuditedInScope(
  db: Database,
  workspaceId: string,
  connectionId: string,
  updatedBySubjectId: string | null | undefined,
  expectedVersion: number | undefined,
  audit: DisconnectAuditActor | null | undefined,
  replacementCredentialEncrypted?: string,
): Promise<ConnectionMetadataWithVerification | null> {
  if (!audit) {
    return await revokeConnectionInScope(
      db,
      workspaceId,
      connectionId,
      updatedBySubjectId,
      expectedVersion,
      replacementCredentialEncrypted,
    );
  }
  const [prior] = await db
    .select({ status: schema.connections.status })
    .from(schema.connections)
    .where(
      and(
        eq(schema.connections.workspaceId, workspaceId),
        eq(schema.connections.id, connectionId),
        connectionSubjectVisibility(updatedBySubjectId),
      ),
    )
    .for("update");
  const revoked = await revokeConnectionInScope(
    db,
    workspaceId,
    connectionId,
    updatedBySubjectId,
    expectedVersion,
    replacementCredentialEncrypted,
  );
  if (revoked && prior && prior.status !== "revoked") {
    await auditConnectionDisconnectInScope(db, revoked, audit);
  }
  return revoked;
}

export async function revokeConnectionInScope(
  db: Database,
  workspaceId: string,
  connectionId: string,
  updatedBySubjectId?: string | null,
  expectedVersion?: number,
  /**
   * When set, the stored credential is replaced in the same write, so the
   * revoked row no longer holds the provider's tokens (the column is NOT NULL,
   * so callers pass an encrypted credential without tokens).
   */
  replacementCredentialEncrypted?: string,
): Promise<ConnectionMetadataWithVerification | null> {
  const [row] = await db
    .update(schema.connections)
    .set({
      status: "revoked",
      ...(replacementCredentialEncrypted !== undefined
        ? { credentialEncrypted: replacementCredentialEncrypted }
        : {}),
      // The version bump invalidates any in-flight refresh's (id, version) CAS,
      // so a racing refresh cannot commit and flip the row back to active.
      version: sql`${schema.connections.version} + 1`,
      // Status-only revocation does not replace the verified credential or bot
      // identity. Carry the marker to the same new CAS version so the dedicated
      // reinstall path can still recognize (but not use) the inactive row.
      verifiedInstallVersion: sql`case
        when ${schema.connections.verifiedInstallAt} is null then null
        else ${schema.connections.version} + 1
      end`,
      updatedBySubjectId: updatedBySubjectId ?? null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.connections.workspaceId, workspaceId),
        eq(schema.connections.id, connectionId),
        // Same visibility rule as get/update: shared rows plus the caller's own
        // subject rows. Cross-subject revocation (admin janitorial) arrives with
        // the subject-connections UX in I5, deliberately not before.
        connectionSubjectVisibility(updatedBySubjectId),
        ...(expectedVersion !== undefined ? [eq(schema.connections.version, expectedVersion)] : []),
      ),
    )
    .returning(connectionMetadataColumns);
  return row ? mapConnectionMetadata(row) : null;
}

export async function revokeConnection(
  db: Database,
  workspaceId: string,
  connectionId: string,
  updatedBySubjectId?: string | null,
  expectedVersion?: number,
  options: {
    /** A person's, key's or agent's disconnect: audited in the same transaction. */
    audit?: DisconnectAuditActor | null;
    /**
     * Replaces the stored credential in the same write (for example an
     * encrypted credential without tokens once the provider grant is revoked).
     * Omitted: status-only revocation keeps the stored credential.
     */
    replacementCredentialEncrypted?: string | undefined;
  } = {},
): Promise<ConnectionMetadataWithVerification | null> {
  return await withConnectionSubjectRls(
    db,
    workspaceId,
    updatedBySubjectId,
    async (scopedDb) =>
      await revokeConnectionAuditedInScope(
        scopedDb,
        workspaceId,
        connectionId,
        updatedBySubjectId,
        expectedVersion,
        options.audit,
        options.replacementCredentialEncrypted,
      ),
  );
}
