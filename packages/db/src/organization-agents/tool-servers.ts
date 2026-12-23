import type { EnvironmentsEncryptionKey } from "@opengeni/config";
import {
  type CreateOrgToolServerRequest,
  ORG_TOOL_SERVERS_PER_ORGANIZATION_MAX,
  type OrgToolServer,
  type OrgToolServerAuthMode,
  type UpdateOrgToolServerRequest,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, rawRows, withAccountRls } from "../database";
import { decryptEnvironmentValue, encryptEnvironmentValue } from "../environment-crypto";
import { type OrgAgentActor, OrgAgentEncryptionUnavailableError, OrgAgentError } from "./errors";
import { lockKey, pgArray } from "./rows";
import { audit, iso, num } from "./scope";

// ---------------------------------------------------------------------------
// Organization tool servers

export type ToolServerRow = {
  id: string;
  server_key: string;
  name: string;
  url: string;
  auth_mode: OrgToolServerAuthMode;
  shared_headers_encrypted: string | null;
  shared_header_names: string[] | null;
  oauth_refresh: unknown;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
};

const TOOL_SERVER_COLUMNS = sql.raw(`id::text as id, server_key, name, url, auth_mode,
  shared_headers_encrypted, shared_header_names, oauth_refresh, version, created_at, updated_at`);

type StoredOAuthRefresh = { tokenUrl: string; clientId: string; clientSecretEncrypted?: string };

function storedOAuthRefresh(value: unknown): StoredOAuthRefresh | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.tokenUrl !== "string" || typeof record.clientId !== "string") return null;
  return {
    tokenUrl: record.tokenUrl,
    clientId: record.clientId,
    ...(typeof record.clientSecretEncrypted === "string"
      ? { clientSecretEncrypted: record.clientSecretEncrypted }
      : {}),
  };
}

function mapToolServer(row: ToolServerRow): OrgToolServer {
  const oauth = storedOAuthRefresh(row.oauth_refresh);
  return {
    id: row.id,
    key: row.server_key,
    name: row.name,
    url: row.url,
    authMode: row.auth_mode,
    hasSharedKey: row.shared_headers_encrypted !== null,
    sharedHeaderNames: row.shared_header_names ?? [],
    oauthRefresh: oauth
      ? {
          tokenUrl: oauth.tokenUrl,
          clientId: oauth.clientId,
          hasClientSecret: oauth.clientSecretEncrypted !== undefined,
        }
      : null,
    rowVersion: row.version,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function requireKey(key: EnvironmentsEncryptionKey | null): EnvironmentsEncryptionKey {
  if (!key) throw new OrgAgentEncryptionUnavailableError();
  return key;
}

function encryptHeaders(
  key: EnvironmentsEncryptionKey | null,
  headers: Record<string, string>,
): string {
  return encryptEnvironmentValue(requireKey(key), JSON.stringify(headers));
}

function encryptOAuthRefresh(
  key: EnvironmentsEncryptionKey | null,
  input: { tokenUrl: string; clientId: string; clientSecret?: string | undefined },
): StoredOAuthRefresh {
  return {
    tokenUrl: input.tokenUrl,
    clientId: input.clientId,
    ...(input.clientSecret !== undefined
      ? { clientSecretEncrypted: encryptEnvironmentValue(requireKey(key), input.clientSecret) }
      : {}),
  };
}

function toolServerInvalid(message: string): OrgAgentError {
  return new OrgAgentError(422, "tool_server_invalid", message);
}

export function toolServerNotFound(key: string): OrgAgentError {
  return new OrgAgentError(404, "tool_server_not_found", `No tool server '${key}'.`);
}

/** Where a URL's secrets go: its origin, or the raw value when it does not parse. */
function urlOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return value;
  }
}

export async function listOrgToolServers(
  db: Database,
  accountId: string,
): Promise<OrgToolServer[]> {
  const rows = await withAccountRls(db, accountId, (tx) =>
    rawRows<ToolServerRow>(
      tx,
      sql`select ${TOOL_SERVER_COLUMNS} from organization_tool_servers
        where account_id = ${accountId}::uuid order by server_key`,
    ),
  );
  return rows.map(mapToolServer);
}

export async function selectToolServer(
  tx: Database,
  accountId: string,
  key: string,
  options: { forUpdate?: boolean; forShare?: boolean } = {},
): Promise<ToolServerRow | null> {
  const [row] = await rawRows<ToolServerRow>(
    tx,
    sql`select ${TOOL_SERVER_COLUMNS} from organization_tool_servers
      where account_id = ${accountId}::uuid and server_key = ${key}
      ${options.forUpdate ? sql`for update` : options.forShare ? sql`for share` : sql``}`,
  );
  return row ?? null;
}

export async function getOrgToolServer(
  db: Database,
  accountId: string,
  key: string,
): Promise<OrgToolServer | null> {
  const row = await withAccountRls(db, accountId, (tx) => selectToolServer(tx, accountId, key));
  return row ? mapToolServer(row) : null;
}

export async function createOrgToolServer(
  db: Database,
  input: {
    accountId: string;
    actor: OrgAgentActor;
    request: CreateOrgToolServerRequest;
    encryptionKey: EnvironmentsEncryptionKey | null;
  },
): Promise<OrgToolServer> {
  const request = input.request;
  if (request.sharedHeaders !== undefined && request.authMode !== "shared_key") {
    throw toolServerInvalid("Only a shared_key tool server keeps a shared key.");
  }
  const sharedHeaders =
    request.sharedHeaders !== undefined
      ? encryptHeaders(input.encryptionKey, request.sharedHeaders)
      : null;
  const sharedHeaderNames = Object.keys(request.sharedHeaders ?? {}).sort();
  const oauth = request.oauthRefresh
    ? encryptOAuthRefresh(input.encryptionKey, request.oauthRefresh)
    : null;
  return await withAccountRls(db, input.accountId, async (tx) => {
    await lockKey(tx, `org-tool-servers:${input.accountId}`);
    if (await selectToolServer(tx, input.accountId, request.key)) {
      throw new OrgAgentError(
        409,
        "tool_server_key_taken",
        `A tool server with key '${request.key}' already exists.`,
      );
    }
    const [count] = await rawRows<{ count: number }>(
      tx,
      sql`select count(*)::int as count from organization_tool_servers
        where account_id = ${input.accountId}::uuid`,
    );
    if (num(count?.count) >= ORG_TOOL_SERVERS_PER_ORGANIZATION_MAX) {
      throw new OrgAgentError(
        429,
        "organization_agent_limit_reached",
        `An organization keeps at most ${ORG_TOOL_SERVERS_PER_ORGANIZATION_MAX} tool servers.`,
      );
    }
    const [row] = await rawRows<ToolServerRow>(
      tx,
      sql`insert into organization_tool_servers (account_id, server_key, name, url, auth_mode,
          shared_headers_encrypted, shared_header_names, oauth_refresh, created_by_subject_id)
        values (${input.accountId}::uuid, ${request.key}, ${request.name.trim()}, ${request.url},
          ${request.authMode}, ${sharedHeaders}, ${pgArray(sharedHeaderNames)}::text[],
          ${oauth === null ? null : JSON.stringify(oauth)}::jsonb,
          ${input.actor.subjectId.slice(0, 1024)})
        returning ${TOOL_SERVER_COLUMNS}`,
    );
    await audit(tx, {
      accountId: input.accountId,
      actor: input.actor,
      action: "tool_server.created",
      detail: {
        toolServerId: row!.id,
        key: request.key,
        url: request.url,
        authMode: request.authMode,
        sharedHeaderNames,
      },
    });
    return mapToolServer(row!);
  });
}

export async function updateOrgToolServer(
  db: Database,
  input: {
    accountId: string;
    key: string;
    actor: OrgAgentActor;
    request: UpdateOrgToolServerRequest;
    encryptionKey: EnvironmentsEncryptionKey | null;
  },
): Promise<OrgToolServer> {
  const request = input.request;
  const sharedHeaders =
    request.sharedHeaders === undefined || request.sharedHeaders === null
      ? request.sharedHeaders
      : encryptHeaders(input.encryptionKey, request.sharedHeaders);
  const oauth = request.oauthRefresh;
  return await withAccountRls(db, input.accountId, async (tx) => {
    const current = await selectToolServer(tx, input.accountId, input.key, { forUpdate: true });
    if (!current) throw toolServerNotFound(input.key);
    if (request.expectedVersion !== current.version) {
      throw new OrgAgentError(
        409,
        "agent_version_conflict",
        "The tool server changed since you loaded it. Reload and try again.",
        { currentVersion: current.version },
      );
    }
    const authMode = request.authMode ?? current.auth_mode;
    if (typeof sharedHeaders === "string" && authMode !== "shared_key") {
      throw toolServerInvalid("Only a shared_key tool server keeps a shared key.");
    }
    // Secrets are bound to where they are sent. Pointing the server at another
    // origin drops its shared key (unless this request sets a new one) and
    // deletes every end user's stored login for it; pointing OAuth refresh at
    // another origin drops the client secret (unless re-supplied) and deletes
    // the stored OAuth logins, whose refresh tokens would go there.
    const nextUrl = request.url ?? current.url;
    const serverMoved = urlOrigin(nextUrl) !== urlOrigin(current.url);
    const currentOAuth = storedOAuthRefresh(current.oauth_refresh);
    // Leaving shared_key drops the shared key.
    const nextSharedHeaders =
      authMode !== "shared_key"
        ? null
        : sharedHeaders !== undefined
          ? sharedHeaders
          : serverMoved
            ? null
            : current.shared_headers_encrypted;
    const sharedKeyDropped =
      serverMoved &&
      sharedHeaders === undefined &&
      authMode === "shared_key" &&
      current.shared_headers_encrypted !== null;
    const nextHeaderNames =
      nextSharedHeaders === null
        ? []
        : request.sharedHeaders
          ? Object.keys(request.sharedHeaders).sort()
          : (current.shared_header_names ?? []);
    let nextOAuth: StoredOAuthRefresh | null = currentOAuth;
    let clientSecretDropped = false;
    if (oauth === null) nextOAuth = null;
    else if (oauth !== undefined) {
      // An omitted client secret keeps the stored one while the client and
      // the token endpoint's origin stay the same.
      const keep =
        oauth.clientSecret === undefined &&
        currentOAuth?.clientSecretEncrypted !== undefined &&
        currentOAuth.clientId === oauth.clientId &&
        urlOrigin(currentOAuth.tokenUrl) === urlOrigin(oauth.tokenUrl);
      clientSecretDropped =
        oauth.clientSecret === undefined &&
        currentOAuth?.clientSecretEncrypted !== undefined &&
        !keep;
      nextOAuth = {
        ...encryptOAuthRefresh(input.encryptionKey, oauth),
        ...(keep ? { clientSecretEncrypted: currentOAuth!.clientSecretEncrypted } : {}),
      };
    }
    // Setting a token endpoint where there was none also counts: stored
    // refresh tokens would start going there.
    const tokenUrlMoved =
      nextOAuth !== null && urlOrigin(nextOAuth.tokenUrl) !== urlOrigin(currentOAuth?.tokenUrl);
    const changed = Object.keys(request).filter(
      (field) =>
        field !== "expectedVersion" && request[field as keyof typeof request] !== undefined,
    );
    const [row] = await rawRows<ToolServerRow>(
      tx,
      sql`update organization_tool_servers set
          name = ${request.name?.trim() ?? current.name},
          url = ${nextUrl},
          auth_mode = ${authMode},
          shared_headers_encrypted = ${nextSharedHeaders},
          shared_header_names = ${pgArray(nextHeaderNames)}::text[],
          oauth_refresh = ${nextOAuth === null ? null : JSON.stringify(nextOAuth)}::jsonb,
          version = version + 1, updated_at = now()
        where account_id = ${input.accountId}::uuid and id = ${current.id}::uuid
        returning ${TOOL_SERVER_COLUMNS}`,
    );
    // The account context sees every workspace's logins (1505 policy). Turns
    // read the server before its logins, and this runs in the same
    // transaction as the URL change, so no turn pairs a login with the new
    // origin.
    const removedLogins =
      serverMoved || tokenUrlMoved
        ? (
            await rawRows<{ id: string }>(
              tx,
              sql`delete from end_user_tool_credentials
                where account_id = ${input.accountId}::uuid
                  and tool_server_id = ${current.id}::uuid
                  ${serverMoved ? sql`` : sql`and kind = 'oauth'`}
                returning id::text as id`,
            )
          ).length
        : 0;
    await audit(tx, {
      accountId: input.accountId,
      actor: input.actor,
      action: "tool_server.updated",
      detail: {
        toolServerId: current.id,
        key: input.key,
        changed,
        ...(request.url !== undefined ? { url: request.url } : {}),
        ...(request.authMode !== undefined ? { authMode: request.authMode } : {}),
        sharedHeaderNames: nextHeaderNames,
        ...(serverMoved ? { urlOriginChanged: true } : {}),
        ...(tokenUrlMoved ? { tokenUrlOriginChanged: true } : {}),
        ...(sharedKeyDropped ? { sharedKeyDropped: true } : {}),
        ...(clientSecretDropped ? { clientSecretDropped: true } : {}),
        ...(serverMoved || tokenUrlMoved ? { endUserLoginsRemoved: removedLogins } : {}),
      },
    });
    return mapToolServer(row!);
  });
}

/**
 * Deletes a tool server and every end user's login for it. Versions that
 * name it keep the reference; their chats get it as unavailable.
 */
export async function deleteOrgToolServer(
  db: Database,
  input: { accountId: string; key: string; actor: OrgAgentActor; expectedVersion?: number },
): Promise<boolean> {
  return await withAccountRls(db, input.accountId, async (tx) => {
    const current = await selectToolServer(tx, input.accountId, input.key, { forUpdate: true });
    if (!current) return false;
    if (input.expectedVersion !== undefined && input.expectedVersion !== current.version) {
      throw new OrgAgentError(
        409,
        "agent_version_conflict",
        "The tool server changed since you loaded it. Reload and try again.",
        { currentVersion: current.version },
      );
    }
    await tx.execute(sql`delete from organization_tool_servers
      where account_id = ${input.accountId}::uuid and id = ${current.id}::uuid`);
    await audit(tx, {
      accountId: input.accountId,
      actor: input.actor,
      action: "tool_server.deleted",
      detail: { toolServerId: current.id, key: input.key },
    });
    return true;
  });
}

/** A tool server with its decrypted secrets, for the runtime and the live tool list only. */
export type OrgToolServerWithSecrets = {
  server: OrgToolServer;
  sharedHeaders: Record<string, string> | null;
  oauthRefresh: { tokenUrl: string; clientId: string; clientSecret: string | null } | null;
};

export function decodeOrgToolServerSecrets(
  key: EnvironmentsEncryptionKey | null,
  row: { shared_headers_encrypted: string | null; oauth_refresh: unknown },
): Pick<OrgToolServerWithSecrets, "sharedHeaders" | "oauthRefresh"> {
  const oauth = storedOAuthRefresh(row.oauth_refresh);
  return {
    sharedHeaders:
      row.shared_headers_encrypted === null
        ? null
        : (JSON.parse(
            decryptEnvironmentValue(requireKey(key), row.shared_headers_encrypted),
          ) as Record<string, string>),
    oauthRefresh: oauth
      ? {
          tokenUrl: oauth.tokenUrl,
          clientId: oauth.clientId,
          clientSecret:
            oauth.clientSecretEncrypted === undefined
              ? null
              : decryptEnvironmentValue(requireKey(key), oauth.clientSecretEncrypted),
        }
      : null,
  };
}

export async function readOrgToolServersWithSecrets(
  tx: Database,
  input: {
    accountId: string;
    keys: readonly string[];
    encryptionKey: EnvironmentsEncryptionKey | null;
  },
): Promise<OrgToolServerWithSecrets[]> {
  if (input.keys.length === 0) return [];
  const rows = await rawRows<ToolServerRow>(
    tx,
    sql`select ${TOOL_SERVER_COLUMNS} from organization_tool_servers
      where account_id = ${input.accountId}::uuid and server_key = any(${pgArray([...input.keys])}::text[])`,
  );
  return rows.map((row) => ({
    server: mapToolServer(row),
    ...decodeOrgToolServerSecrets(input.encryptionKey, row),
  }));
}

export async function getOrgToolServerWithSecrets(
  db: Database,
  input: { accountId: string; key: string; encryptionKey: EnvironmentsEncryptionKey | null },
): Promise<OrgToolServerWithSecrets | null> {
  const [server] = await withAccountRls(db, input.accountId, (tx) =>
    readOrgToolServersWithSecrets(tx, { ...input, keys: [input.key] }),
  );
  return server ?? null;
}

// ---------------------------------------------------------------------------
// End users' tool logins

/** The decrypted shape of `end_user_tool_credentials.material_encrypted`. */
export type EndUserToolCredentialMaterial =
  | { kind: "headers"; headers: Record<string, string> }
  | { kind: "oauth"; accessToken: string; refreshToken?: string; tokenType: string };
