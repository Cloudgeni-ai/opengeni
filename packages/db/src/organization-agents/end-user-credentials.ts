import type { EnvironmentsEncryptionKey } from "@opengeni/config";
import type { EndUserToolCredential, PutEndUserToolCredentialRequest } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import { decryptEnvironmentValue, encryptEnvironmentValue } from "../environment-crypto";
import { nestedPostgresSqlState } from "../persistence-errors";
import { type OrgAgentActor, OrgAgentError } from "./errors";
import { audit, iso, isoOrNull } from "./scope";
import {
  type EndUserToolCredentialMaterial,
  type ToolServerRow,
  requireKey,
  selectToolServer,
  toolServerNotFound,
} from "./tool-servers";

export function encodeEndUserToolCredentialMaterial(
  key: EnvironmentsEncryptionKey | null,
  material: EndUserToolCredentialMaterial,
): string {
  return encryptEnvironmentValue(requireKey(key), JSON.stringify(material));
}

export function decodeEndUserToolCredentialMaterial(
  key: EnvironmentsEncryptionKey | null,
  stored: string,
): EndUserToolCredentialMaterial {
  return JSON.parse(
    decryptEnvironmentValue(requireKey(key), stored),
  ) as EndUserToolCredentialMaterial;
}

type CredentialRow = {
  kind: "headers" | "oauth";
  expires_at: Date | string | null;
  refresh_failed_at: Date | string | null;
  updated_at: Date | string;
  last_used_at: Date | string | null;
};

function mapCredential(toolServerKey: string, row: CredentialRow): EndUserToolCredential {
  return {
    toolServerKey,
    kind: row.kind,
    expiresAt: isoOrNull(row.expires_at),
    refreshFailedAt: isoOrNull(row.refresh_failed_at),
    updatedAt: iso(row.updated_at),
    lastUsedAt: isoOrNull(row.last_used_at),
  };
}

function workspaceNotManaged(): OrgAgentError {
  return new OrgAgentError(
    422,
    "workspace_not_managed",
    "End users' tool logins are stored only in workspaces the organization manages.",
  );
}

type CredentialTarget = {
  accountId: string;
  workspaceId: string;
  endUserSubjectId: string;
  toolServerKey: string;
};

/**
 * The workspace must be managed by the organization, and the server must
 * exist. A write holds the server row (FOR SHARE) so a concurrent change of
 * its URL either sees this login and deletes it, or happens first.
 */
async function credentialServer(
  tx: Database,
  input: CredentialTarget,
  options: { forWrite?: boolean } = {},
): Promise<ToolServerRow> {
  const [managed] = await rawRows<{ found: number }>(
    tx,
    sql`select 1 as found from organization_managed_workspaces
      where account_id = ${input.accountId}::uuid and workspace_id = ${input.workspaceId}::uuid`,
  );
  if (!managed) throw workspaceNotManaged();
  const server = await selectToolServer(tx, input.accountId, input.toolServerKey, {
    forShare: options.forWrite === true,
  });
  if (!server) throw toolServerNotFound(input.toolServerKey);
  return server;
}

export async function putEndUserToolCredential(
  db: Database,
  input: CredentialTarget & {
    actor: OrgAgentActor;
    credential: PutEndUserToolCredentialRequest;
    encryptionKey: EnvironmentsEncryptionKey | null;
  },
): Promise<EndUserToolCredential> {
  const credential = input.credential;
  const material: EndUserToolCredentialMaterial =
    credential.kind === "headers"
      ? { kind: "headers", headers: credential.headers }
      : {
          kind: "oauth",
          accessToken: credential.accessToken,
          ...(credential.refreshToken !== undefined
            ? { refreshToken: credential.refreshToken }
            : {}),
          tokenType: credential.tokenType ?? "Bearer",
        };
  const encrypted = encodeEndUserToolCredentialMaterial(input.encryptionKey, material);
  const expiresAt = credential.kind === "oauth" ? (credential.expiresAt ?? null) : null;
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const server = await credentialServer(tx, input, { forWrite: true });
      // The workspace's managed marker is the foreign key's target: if it is
      // removed after the check above, the insert's foreign key fails, which
      // is a refusal, never a server error. (A row lock here would need an
      // UPDATE policy the workspace context doesn't have.)
      const [row] = await rawRows<CredentialRow>(
        tx,
        sql`insert into end_user_tool_credentials (account_id, workspace_id, end_user_subject_id,
            tool_server_id, kind, material_encrypted, expires_at)
          values (${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.endUserSubjectId},
            ${server.id}::uuid, ${credential.kind}, ${encrypted}, ${expiresAt}::timestamptz)
          on conflict (account_id, workspace_id, end_user_subject_id, tool_server_id) do update set
            kind = excluded.kind, material_encrypted = excluded.material_encrypted,
            expires_at = excluded.expires_at, refresh_failed_at = null,
            version = end_user_tool_credentials.version + 1, updated_at = now()
          returning kind, expires_at, refresh_failed_at, updated_at, last_used_at`,
      ).catch((error: unknown) => {
        if (nestedPostgresSqlState(error) === "23503") throw workspaceNotManaged();
        throw error;
      });
      await audit(tx, {
        accountId: input.accountId,
        actor: input.actor,
        action: "tool_credential.written",
        workspaceId: input.workspaceId,
        detail: {
          toolServerKey: input.toolServerKey,
          endUserSubjectId: input.endUserSubjectId,
          kind: credential.kind,
        },
      });
      return mapCredential(input.toolServerKey, row!);
    },
  );
}

/** The stored login's metadata (never its material), or null. */
export async function getEndUserToolCredential(
  db: Database,
  input: CredentialTarget,
): Promise<EndUserToolCredential | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const server = await credentialServer(tx, input);
      const [row] = await rawRows<CredentialRow>(
        tx,
        sql`select kind, expires_at, refresh_failed_at, updated_at, last_used_at
          from end_user_tool_credentials
          where account_id = ${input.accountId}::uuid and workspace_id = ${input.workspaceId}::uuid
            and end_user_subject_id = ${input.endUserSubjectId} and tool_server_id = ${server.id}::uuid`,
      );
      return row ? mapCredential(input.toolServerKey, row) : null;
    },
  );
}

export async function deleteEndUserToolCredential(
  db: Database,
  input: CredentialTarget & { actor: OrgAgentActor },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const server = await credentialServer(tx, input);
      const deleted = await rawRows<{ id: string }>(
        tx,
        sql`delete from end_user_tool_credentials
          where account_id = ${input.accountId}::uuid and workspace_id = ${input.workspaceId}::uuid
            and end_user_subject_id = ${input.endUserSubjectId} and tool_server_id = ${server.id}::uuid
          returning id::text as id`,
      );
      if (deleted.length === 0) return false;
      await audit(tx, {
        accountId: input.accountId,
        actor: input.actor,
        action: "tool_credential.deleted",
        workspaceId: input.workspaceId,
        detail: { toolServerKey: input.toolServerKey, endUserSubjectId: input.endUserSubjectId },
      });
      return true;
    },
  );
}
