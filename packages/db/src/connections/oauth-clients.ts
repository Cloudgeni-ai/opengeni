import { type Settings, environmentsEncryptionKeyBytes } from "@opengeni/config";
import { and, eq, lt } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { decryptEnvironmentValue } from "../environment-crypto";

export type IntegrationOAuthClientForUse = {
  id: string;
  issuer: string;
  authorizationServer: string;
  clientId: string;
  clientSecret: string | null;
  tokenEndpointAuthMethod: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
};

export type StoredIntegrationOAuthClient = {
  id: string;
  issuer: string;
  authorizationServer: string;
  clientId: string;
  clientSecretEncrypted: string | null;
  tokenEndpointAuthMethod: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
};

export type StoreIntegrationOAuthClientInput = {
  issuer: string;
  authorizationServer: string;
  clientId: string;
  clientSecretEncrypted?: string | null;
  tokenEndpointAuthMethod?: string;
  metadata?: Record<string, unknown>;
};

export type ReplaceIntegrationOAuthClientInput = StoreIntegrationOAuthClientInput;

export type ReplaceIntegrationOAuthClientIfCurrentInput = ReplaceIntegrationOAuthClientInput & {
  expectedClientId: string;
};

export type ConsumeOAuthStateNonceInput = {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  nonce: string;
  expiresAt: Date;
  now: Date;
};

export async function loadIntegrationOAuthClient(
  db: Database,
  settings: Settings,
  issuer: string,
): Promise<IntegrationOAuthClientForUse | null> {
  const [row] = await db
    .select()
    .from(schema.integrationOauthClients)
    .where(eq(schema.integrationOauthClients.issuer, issuer))
    .limit(1);
  if (!row) {
    return null;
  }
  let clientSecret: string | null = null;
  if (row.clientSecretEncrypted) {
    const key = environmentsEncryptionKeyBytes(settings);
    if (!key) {
      throw new Error(
        "OAuth client secret present but OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is not configured",
      );
    }
    clientSecret = decryptEnvironmentValue(key, row.clientSecretEncrypted);
  }
  return {
    id: row.id,
    issuer: row.issuer,
    authorizationServer: row.authorizationServer,
    clientId: row.clientId,
    clientSecret,
    tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
    metadata: row.metadata,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function storeIntegrationOAuthClient(
  db: Database,
  input: StoreIntegrationOAuthClientInput,
): Promise<StoredIntegrationOAuthClient> {
  const [inserted] = await db
    .insert(schema.integrationOauthClients)
    .values({
      issuer: input.issuer,
      authorizationServer: input.authorizationServer,
      clientId: input.clientId,
      clientSecretEncrypted: input.clientSecretEncrypted ?? null,
      tokenEndpointAuthMethod: input.tokenEndpointAuthMethod ?? "none",
      metadata: input.metadata ?? {},
    })
    .onConflictDoNothing({
      target: schema.integrationOauthClients.issuer,
    })
    .returning();
  if (inserted) {
    return mapStoredIntegrationOAuthClient(inserted);
  }
  const [winner] = await db
    .select()
    .from(schema.integrationOauthClients)
    .where(eq(schema.integrationOauthClients.issuer, input.issuer))
    .limit(1);
  if (!winner) {
    throw new Error(
      `OAuth client registration conflict winner not found for issuer ${input.issuer}`,
    );
  }
  return mapStoredIntegrationOAuthClient(winner);
}

export async function replaceIntegrationOAuthClient(
  db: Database,
  input: ReplaceIntegrationOAuthClientInput,
): Promise<StoredIntegrationOAuthClient> {
  const [row] = await db
    .insert(schema.integrationOauthClients)
    .values({
      issuer: input.issuer,
      authorizationServer: input.authorizationServer,
      clientId: input.clientId,
      clientSecretEncrypted: input.clientSecretEncrypted ?? null,
      tokenEndpointAuthMethod: input.tokenEndpointAuthMethod ?? "none",
      metadata: input.metadata ?? {},
    })
    .onConflictDoUpdate({
      target: schema.integrationOauthClients.issuer,
      set: {
        authorizationServer: input.authorizationServer,
        clientId: input.clientId,
        clientSecretEncrypted: input.clientSecretEncrypted ?? null,
        tokenEndpointAuthMethod: input.tokenEndpointAuthMethod ?? "none",
        metadata: input.metadata ?? {},
        updatedAt: new Date(),
      },
    })
    .returning();
  if (!row) {
    throw new Error(`OAuth client registration replacement failed for issuer ${input.issuer}`);
  }
  return mapStoredIntegrationOAuthClient(row);
}

export async function replaceIntegrationOAuthClientIfCurrent(
  db: Database,
  input: ReplaceIntegrationOAuthClientIfCurrentInput,
): Promise<StoredIntegrationOAuthClient | null> {
  const [row] = await db
    .update(schema.integrationOauthClients)
    .set({
      authorizationServer: input.authorizationServer,
      clientId: input.clientId,
      clientSecretEncrypted: input.clientSecretEncrypted ?? null,
      tokenEndpointAuthMethod: input.tokenEndpointAuthMethod ?? "none",
      metadata: input.metadata ?? {},
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.integrationOauthClients.issuer, input.issuer),
        eq(schema.integrationOauthClients.clientId, input.expectedClientId),
      ),
    )
    .returning();
  return row ? mapStoredIntegrationOAuthClient(row) : null;
}

function mapStoredIntegrationOAuthClient(
  row: typeof schema.integrationOauthClients.$inferSelect,
): StoredIntegrationOAuthClient {
  return {
    id: row.id,
    issuer: row.issuer,
    authorizationServer: row.authorizationServer,
    clientId: row.clientId,
    clientSecretEncrypted: row.clientSecretEncrypted,
    tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
    metadata: row.metadata,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function consumeIntegrationOAuthStateNonce(
  db: Database,
  input: ConsumeOAuthStateNonceInput,
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .delete(schema.integrationOauthStateNonces)
        .where(
          and(
            eq(schema.integrationOauthStateNonces.workspaceId, input.workspaceId),
            lt(schema.integrationOauthStateNonces.expiresAt, input.now),
          ),
        );
      const inserted = await scopedDb
        .insert(schema.integrationOauthStateNonces)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId,
          nonce: input.nonce,
          expiresAt: input.expiresAt,
          usedAt: input.now,
        })
        .onConflictDoNothing({
          target: schema.integrationOauthStateNonces.nonce,
        })
        .returning({ nonce: schema.integrationOauthStateNonces.nonce });
      return inserted.length > 0;
    },
  );
}
