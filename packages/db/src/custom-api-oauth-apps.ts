import { and, asc, eq, sql } from "drizzle-orm";

import { withRlsContext, type Database } from "./database";
import { customApiOauthApps } from "./custom-api-oauth-apps-schema";

/**
 * A custom API's OAuth 2.0 authorization-code app (`custom_api_oauth_apps`,
 * migration 2076): what a member's sign-in to that API starts from. One per
 * workspace and API provider domain. The client secret stays encrypted here;
 * only the API's sign-in flow decrypts it, and no response returns it.
 */
export type StoredCustomApiOAuthApp = {
  accountId: string;
  workspaceId: string;
  providerDomain: string;
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecretEncrypted: string | null;
  tokenEndpointAuthMethod: "none" | "client_secret_post" | "client_secret_basic";
  scopes: string[];
  sendResourceParameter: boolean;
  resource: string | null;
  version: number;
  createdBySubjectId: string;
  updatedBySubjectId: string;
  createdAt: Date;
  updatedAt: Date;
};

/** The stored app changed (or appeared, or went) since the caller read it. */
export class CustomApiOAuthAppVersionConflictError extends Error {
  constructor() {
    super("The custom API sign-in settings changed. Reload them before saving.");
    this.name = "CustomApiOAuthAppVersionConflictError";
  }
}

type Scope = { accountId: string; workspaceId: string };

function toStored(row: typeof customApiOauthApps.$inferSelect): StoredCustomApiOAuthApp {
  const method = row.tokenEndpointAuthMethod;
  return {
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    providerDomain: row.providerDomain,
    authorizationUrl: row.authorizationUrl,
    tokenUrl: row.tokenUrl,
    clientId: row.clientId,
    clientSecretEncrypted: row.clientSecretEncrypted,
    tokenEndpointAuthMethod:
      method === "client_secret_post" || method === "client_secret_basic" ? method : "none",
    scopes: Array.isArray(row.scopes)
      ? row.scopes.filter((scope): scope is string => typeof scope === "string")
      : [],
    sendResourceParameter: row.sendResourceParameter,
    resource: row.resource,
    version: row.version,
    createdBySubjectId: row.createdBySubjectId,
    updatedBySubjectId: row.updatedBySubjectId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function listCustomApiOAuthApps(
  db: Database,
  scope: Scope,
): Promise<StoredCustomApiOAuthApp[]> {
  return await withRlsContext(db, scope, async (scoped) => {
    const rows = await scoped
      .select()
      .from(customApiOauthApps)
      .where(
        and(
          eq(customApiOauthApps.accountId, scope.accountId),
          eq(customApiOauthApps.workspaceId, scope.workspaceId),
        ),
      )
      .orderBy(asc(customApiOauthApps.providerDomain));
    return rows.map(toStored);
  });
}

export async function getCustomApiOAuthApp(
  db: Database,
  input: Scope & { providerDomain: string },
): Promise<StoredCustomApiOAuthApp | null> {
  return await withRlsContext(db, input, async (scoped) => {
    const [row] = await scoped
      .select()
      .from(customApiOauthApps)
      .where(
        and(
          eq(customApiOauthApps.accountId, input.accountId),
          eq(customApiOauthApps.workspaceId, input.workspaceId),
          eq(customApiOauthApps.providerDomain, input.providerDomain),
        ),
      )
      .limit(1);
    return row ? toStored(row) : null;
  });
}

export type SaveCustomApiOAuthAppInput = Scope & {
  providerDomain: string;
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  /**
   * The new encrypted secret, null to store none (a public client), or
   * undefined to keep the stored one (an edit that does not retype it).
   */
  clientSecretEncrypted: string | null | undefined;
  tokenEndpointAuthMethod: StoredCustomApiOAuthApp["tokenEndpointAuthMethod"];
  scopes: string[];
  sendResourceParameter: boolean;
  resource: string | null;
  /** The version the caller read; undefined creates a new app only. */
  expectedVersion: number | undefined;
  subjectId: string;
};

/**
 * Create the app, or replace the one the caller read (exact version). A
 * secret left undefined keeps the stored one; the database refuses a
 * confidential method without a secret (and a public one with one).
 */
export async function saveCustomApiOAuthApp(
  db: Database,
  input: SaveCustomApiOAuthAppInput,
): Promise<StoredCustomApiOAuthApp> {
  return await withRlsContext(db, input, async (scoped) => {
    const key = and(
      eq(customApiOauthApps.accountId, input.accountId),
      eq(customApiOauthApps.workspaceId, input.workspaceId),
      eq(customApiOauthApps.providerDomain, input.providerDomain),
    );
    const [current] = await scoped
      .select()
      .from(customApiOauthApps)
      .where(key)
      .limit(1)
      .for("update");
    if (input.expectedVersion === undefined) {
      if (current) throw new CustomApiOAuthAppVersionConflictError();
      const [row] = await scoped
        .insert(customApiOauthApps)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          providerDomain: input.providerDomain,
          authorizationUrl: input.authorizationUrl,
          tokenUrl: input.tokenUrl,
          clientId: input.clientId,
          clientSecretEncrypted: input.clientSecretEncrypted ?? null,
          tokenEndpointAuthMethod: input.tokenEndpointAuthMethod,
          scopes: input.scopes,
          sendResourceParameter: input.sendResourceParameter,
          resource: input.resource,
          createdBySubjectId: input.subjectId,
          updatedBySubjectId: input.subjectId,
        })
        .onConflictDoNothing()
        .returning();
      if (!row) throw new CustomApiOAuthAppVersionConflictError();
      return toStored(row);
    }
    if (!current || current.version !== input.expectedVersion)
      throw new CustomApiOAuthAppVersionConflictError();
    const [row] = await scoped
      .update(customApiOauthApps)
      .set({
        authorizationUrl: input.authorizationUrl,
        tokenUrl: input.tokenUrl,
        clientId: input.clientId,
        clientSecretEncrypted:
          input.clientSecretEncrypted === undefined
            ? current.clientSecretEncrypted
            : input.clientSecretEncrypted,
        tokenEndpointAuthMethod: input.tokenEndpointAuthMethod,
        scopes: input.scopes,
        sendResourceParameter: input.sendResourceParameter,
        resource: input.resource,
        version: sql`${customApiOauthApps.version} + 1`,
        updatedBySubjectId: input.subjectId,
        updatedAt: sql`now()`,
      })
      .where(and(key, eq(customApiOauthApps.version, input.expectedVersion)))
      .returning();
    if (!row) throw new CustomApiOAuthAppVersionConflictError();
    return toStored(row);
  });
}

/** Remove the app the caller read. Members' existing sign-ins are kept. */
export async function deleteCustomApiOAuthApp(
  db: Database,
  input: Scope & { providerDomain: string; expectedVersion: number },
): Promise<void> {
  await withRlsContext(db, input, async (scoped) => {
    const deleted = await scoped
      .delete(customApiOauthApps)
      .where(
        and(
          eq(customApiOauthApps.accountId, input.accountId),
          eq(customApiOauthApps.workspaceId, input.workspaceId),
          eq(customApiOauthApps.providerDomain, input.providerDomain),
          eq(customApiOauthApps.version, input.expectedVersion),
        ),
      )
      .returning({ providerDomain: customApiOauthApps.providerDomain });
    if (deleted.length === 0) throw new CustomApiOAuthAppVersionConflictError();
  });
}
