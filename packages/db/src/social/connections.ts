import type { SocialConnection, SocialConnectionStatus, SocialProvider } from "@opengeni/contracts";
import { type SQL, and, desc, eq, getTableColumns, isNull, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  setSubjectRlsContext,
  withRlsContext,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
} from "../database";
import {
  CONNECTION_DISCONNECTED_AUDIT_ACTION,
  type DisconnectAuditActor,
  insertDisconnectAuditEventInScope,
} from "../disconnect-audit";

export type CreateSocialConnectionInput = {
  accountId: string;
  workspaceId: string;
  subjectId?: string | null;
  provider: SocialProvider;
  accountHandle: string;
  accountName?: string | null;
  externalAccountId?: string | null;
  status: SocialConnectionStatus;
  scopes?: string[];
  credentialRef?: string | null;
  credentialEncrypted?: string | null;
  tokenMetadata?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};

export type UpsertSocialOAuthConnectionInput = {
  expectedConnection?: { id: string; version: number };
  accountId: string;
  workspaceId: string;
  subjectId?: string | null;
  provider: SocialProvider;
  accountHandle: string;
  accountName?: string | null;
  externalAccountId?: string | null;
  scopes: string[];
  credentialEncrypted: string;
  tokenMetadata?: Record<string, unknown>;
};

export type UpdateSocialConnectionCredentialInput = {
  workspaceId: string;
  connectionId: string;
  subjectId?: string | null;
  credentialEncrypted?: string | null;
  /** Update only while this is still the stored credential; otherwise returns null. */
  expectedCredentialEncrypted?: string;
  status?: SocialConnectionStatus;
  tokenMetadata?: Record<string, unknown>;
  /**
   * A disconnect (status `disabled`) by this actor: audited in the same
   * transaction when the connection was not already disabled.
   */
  audit?: DisconnectAuditActor | null;
};

export type CreateSocialPostInput = {
  accountId: string;
  workspaceId: string;
  subjectId?: string | null;
  connectionId: string;
  externalPostId?: string | null;
  url?: string | null;
  authorHandle?: string | null;
  text: string;
  publishedAt: Date;
  metrics?: Record<string, number>;
  raw?: Record<string, unknown>;
};

export async function createSocialConnection(
  db: Database,
  input: CreateSocialConnectionInput,
): Promise<SocialConnection> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      if (input.subjectId) await setSubjectRlsContext(scopedDb, input.subjectId);
      const [row] = await scopedDb
        .insert(schema.socialConnections)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId ?? null,
          provider: input.provider,
          accountHandle: input.accountHandle,
          accountName: input.accountName ?? null,
          externalAccountId: input.externalAccountId ?? null,
          status: input.status,
          scopes: input.scopes ?? [],
          credentialRef: input.credentialRef ?? null,
          credentialEncrypted: input.credentialEncrypted ?? null,
          tokenMetadata: input.tokenMetadata ?? {},
          metadata: input.metadata ?? {},
        })
        .returning();
      if (!row) {
        throw new Error("Failed to create social connection");
      }
      return mapSocialConnection(row);
    },
  );
}

/**
 * OAuth-callback persistence: reconnecting the same provider account replaces
 * the stored credential and revives the connection instead of failing on the
 * (workspace, provider, handle) unique index.
 */
export async function upsertSocialOAuthConnection(
  db: Database,
  input: UpsertSocialOAuthConnectionInput,
): Promise<SocialConnection> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      if (input.subjectId) await setSubjectRlsContext(scopedDb, input.subjectId);
      if (input.expectedConnection) {
        const [updated] = await scopedDb
          .update(schema.socialConnections)
          .set({
            accountHandle: input.accountHandle,
            accountName: input.accountName ?? null,
            status: "connected",
            scopes: input.scopes,
            credentialEncrypted: input.credentialEncrypted,
            tokenMetadata: input.tokenMetadata ?? {},
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.socialConnections.accountId, input.accountId),
              eq(schema.socialConnections.workspaceId, input.workspaceId),
              eq(schema.socialConnections.id, input.expectedConnection.id),
              eq(schema.socialConnections.version, input.expectedConnection.version),
              eq(schema.socialConnections.provider, input.provider),
              input.subjectId
                ? eq(schema.socialConnections.subjectId, input.subjectId)
                : isNull(schema.socialConnections.subjectId),
              input.externalAccountId
                ? eq(schema.socialConnections.externalAccountId, input.externalAccountId)
                : sql`false`,
            ),
          )
          .returning();
        if (!updated)
          throw new Error(
            "Social connection changed; authorize the same account again from current state",
          );
        return mapSocialConnection(updated);
      }
      const [row] = await scopedDb
        .insert(schema.socialConnections)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId ?? null,
          provider: input.provider,
          accountHandle: input.accountHandle,
          accountName: input.accountName ?? null,
          externalAccountId: input.externalAccountId ?? null,
          status: "connected",
          scopes: input.scopes,
          credentialEncrypted: input.credentialEncrypted,
          tokenMetadata: input.tokenMetadata ?? {},
        })
        .onConflictDoUpdate({
          target: input.subjectId
            ? [
                schema.socialConnections.workspaceId,
                schema.socialConnections.subjectId,
                schema.socialConnections.provider,
              ]
            : [
                schema.socialConnections.workspaceId,
                schema.socialConnections.provider,
                schema.socialConnections.accountHandle,
              ],
          targetWhere: input.subjectId ? sql`subject_id is not null` : sql`subject_id is null`,
          set: {
            accountId: input.accountId,
            accountHandle: input.accountHandle,
            accountName: input.accountName ?? null,
            externalAccountId: input.externalAccountId ?? null,
            status: "connected",
            scopes: input.scopes,
            credentialEncrypted: input.credentialEncrypted,
            tokenMetadata: input.tokenMetadata ?? {},
            updatedAt: new Date(),
          },
        })
        .returning();
      if (!row) {
        throw new Error("Failed to upsert social connection");
      }
      return mapSocialConnection(row);
    },
  );
}

/**
 * Host-side credential read for the social API client. Deliberately not part
 * of mapSocialConnection so the encrypted bundle never rides along on list or
 * MCP responses.
 */
export async function loadSocialConnectionCredential(
  db: Database,
  workspaceId: string,
  connectionId: string,
  subjectId?: string | null,
): Promise<{
  connection: SocialConnection;
  credentialEncrypted: string | null;
} | null> {
  return await withSocialConnectionSubjectRls(db, workspaceId, subjectId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.socialConnections)
      .where(
        and(
          eq(schema.socialConnections.workspaceId, workspaceId),
          eq(schema.socialConnections.id, connectionId),
          socialConnectionSubjectVisibility(subjectId),
        ),
      )
      .limit(1);
    if (!row) {
      return null;
    }
    return {
      connection: mapSocialConnection(row),
      credentialEncrypted: row.credentialEncrypted,
    };
  });
}

export async function updateSocialConnectionCredential(
  db: Database,
  input: UpdateSocialConnectionCredentialInput,
): Promise<SocialConnection | null> {
  return await withSocialConnectionSubjectRls(
    db,
    input.workspaceId,
    input.subjectId,
    async (scopedDb) => {
      const audited = input.audit && input.status === "disabled" ? input.audit : null;
      const [prior] = audited
        ? await scopedDb
            .select({ status: schema.socialConnections.status })
            .from(schema.socialConnections)
            .where(
              and(
                eq(schema.socialConnections.workspaceId, input.workspaceId),
                eq(schema.socialConnections.id, input.connectionId),
                socialConnectionSubjectVisibility(input.subjectId),
              ),
            )
            .for("update")
        : [];
      const [row] = await scopedDb
        .update(schema.socialConnections)
        .set({
          ...(input.credentialEncrypted !== undefined
            ? { credentialEncrypted: input.credentialEncrypted }
            : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.tokenMetadata !== undefined ? { tokenMetadata: input.tokenMetadata } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.socialConnections.workspaceId, input.workspaceId),
            eq(schema.socialConnections.id, input.connectionId),
            socialConnectionSubjectVisibility(input.subjectId),
            input.expectedCredentialEncrypted !== undefined
              ? eq(schema.socialConnections.credentialEncrypted, input.expectedCredentialEncrypted)
              : undefined,
          ),
        )
        .returning();
      if (!row) return null;
      if (audited && prior && prior.status !== "disabled") {
        await insertDisconnectAuditEventInScope(scopedDb, {
          accountId: row.accountId,
          workspaceId: row.workspaceId,
          action: CONNECTION_DISCONNECTED_AUDIT_ACTION,
          actor: audited,
          target: { type: "social_connection", id: row.id, provider: row.provider },
          details: {
            ownership: row.subjectId ? "personal" : "workspace",
            accountHandle: row.accountHandle,
          },
        });
      }
      return mapSocialConnection(row);
    },
  );
}

// List/get never select credential_encrypted (same posture as the broker
// `connections` helpers): the ciphertext must not ride into API-process memory
// on every list, where one added debug log or row spread would expose it.
const { credentialEncrypted: _socialCredentialColumn, ...socialConnectionPublicColumns } =
  getTableColumns(schema.socialConnections);

export async function listSocialConnections(
  db: Database,
  workspaceId: string,
  limit = 100,
  subjectId?: string | null,
): Promise<SocialConnection[]> {
  return await withSocialConnectionSubjectRls(db, workspaceId, subjectId, async (scopedDb) => {
    const rows = await scopedDb
      .select(socialConnectionPublicColumns)
      .from(schema.socialConnections)
      .where(
        and(
          eq(schema.socialConnections.workspaceId, workspaceId),
          socialConnectionSubjectVisibility(subjectId),
        ),
      )
      .orderBy(desc(schema.socialConnections.createdAt))
      .limit(limit);
    return rows.map(mapSocialConnection);
  });
}

export async function getSocialConnection(
  db: Database,
  workspaceId: string,
  connectionId: string,
  subjectId?: string | null,
): Promise<SocialConnection | null> {
  return await withSocialConnectionSubjectRls(db, workspaceId, subjectId, async (scopedDb) => {
    const [row] = await scopedDb
      .select(socialConnectionPublicColumns)
      .from(schema.socialConnections)
      .where(
        and(
          eq(schema.socialConnections.workspaceId, workspaceId),
          eq(schema.socialConnections.id, connectionId),
          socialConnectionSubjectVisibility(subjectId),
        ),
      )
      .limit(1);
    return row ? mapSocialConnection(row) : null;
  });
}

export async function requireSocialConnection(
  db: Database,
  workspaceId: string,
  connectionId: string,
  subjectId?: string | null,
): Promise<SocialConnection> {
  const connection = await getSocialConnection(db, workspaceId, connectionId, subjectId);
  if (!connection) {
    throw new Error(`Social connection not found: ${connectionId}`);
  }
  return connection;
}

function mapSocialConnection(
  row: Omit<typeof schema.socialConnections.$inferSelect, "credentialEncrypted">,
): SocialConnection {
  return {
    id: row.id,
    version: row.version,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    provider: row.provider as SocialProvider,
    accountHandle: row.accountHandle,
    accountName: row.accountName,
    externalAccountId: row.externalAccountId,
    ownership: row.subjectId ? "personal" : "workspace",
    status: row.status as SocialConnectionStatus,
    scopes: row.scopes,
    credentialRef: row.credentialRef,
    tokenMetadata: row.tokenMetadata,
    metadata: row.metadata,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function socialConnectionSubjectVisibility(subjectId?: string | null): SQL {
  return subjectId
    ? or(
        isNull(schema.socialConnections.subjectId),
        eq(schema.socialConnections.subjectId, subjectId),
      )!
    : isNull(schema.socialConnections.subjectId);
}

export async function withSocialConnectionSubjectRls<T>(
  db: Database,
  workspaceId: string,
  subjectId: string | null | undefined,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  return subjectId
    ? await withWorkspaceSubjectRls(db, workspaceId, subjectId, fn)
    : await withWorkspaceRls(db, workspaceId, fn);
}
