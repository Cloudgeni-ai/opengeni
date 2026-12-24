import {
  type ConnectionMetadata,
  type ConnectionOwnership,
  OrganizationIntegrationDeniedError,
} from "@opengeni/contracts";
import {
  builtInIntegrationDuplicatedByEndpoint,
  builtInIntegrationTurnedOffMessage,
  listOwnConnectionMetadata,
} from "@opengeni/core";
import { canonicalHttpUrl, type Database, listMcpAddressesMovedTo } from "@opengeni/db";
import { withOrganizationIntegrationAcquisition } from "@opengeni/db/organization-integration-policy";
import { HTTPException } from "hono/http-exception";

/**
 * Refuses a custom sign-in to a built-in integration's own endpoint (Gmail's,
 * for example) while the organization turned that built-in off, with the same
 * message the capability catalog gives. Every other endpoint is unaffected.
 * Exported for tests.
 */
export async function assertDuplicatedBuiltInIntegrationAllowed(
  db: Database,
  scope: Parameters<typeof withOrganizationIntegrationAcquisition>[1],
  mcpUrl: string | null | undefined,
  integrationKey: string | null | undefined,
  acquire: typeof withOrganizationIntegrationAcquisition = withOrganizationIntegrationAcquisition,
): Promise<void> {
  const duplicated = builtInIntegrationDuplicatedByEndpoint(mcpUrl, integrationKey);
  if (!duplicated) return;
  try {
    await acquire(db, scope, [duplicated.key], async () => {});
  } catch (error) {
    if (!(error instanceof OrganizationIntegrationDeniedError)) throw error;
    throw new HTTPException(403, { message: builtInIntegrationTurnedOffMessage(duplicated.label) });
  }
}

/**
 * The connection an explicit OAuth Reconnect signs in to again, or null when
 * the named row cannot be reconnected here. Only explicit Reconnect may
 * replace a credential; plain Connect and Add resolve the returned identity
 * through the atomic persistence policy instead.
 *
 * The exact row is the authority: an OAuth row for this same MCP endpoint is
 * reconnected under the provider domain it was saved with. A caller's domain
 * hint does not decide it, because the same server is named two ways (a
 * catalog entry names its vendor, sentry.io or stripe.com, while Connect
 * saves the server's host, mcp.sentry.dev or mcp.stripe.com), and either can
 * be saved on the row. Only a built-in profile that fixes the domain still
 * requires it.
 */
export function mcpOAuthReconnectConnection<
  Connection extends Pick<ConnectionMetadata, "kind" | "subjectId" | "providerDomain" | "metadata">,
>(
  connection: Connection | null,
  input: {
    mcpUrl: string;
    subjectId: string;
    requestedOwnership?: ConnectionOwnership | undefined;
    /** The domain a built-in profile fixes for this endpoint, if any. */
    profileProviderDomain?: string | undefined;
  },
): Connection | null {
  if (!connection || connection.kind !== "oauth2") return null;
  const ownership = ownershipForConnection(connection.subjectId, input.subjectId);
  if (input.requestedOwnership && input.requestedOwnership !== ownership) {
    throw new HTTPException(409, {
      message: "connection ownership cannot be changed during OAuth reconnect",
    });
  }
  if (connection.metadata.mcpUrl !== input.mcpUrl) return null;
  if (input.profileProviderDomain && connection.providerDomain !== input.profileProviderDomain)
    return null;
  return connection;
}

/**
 * The person's own login that a sign-in at `mcpUrl` renews because the
 * connector it was made for moved there (an admin changed its address): the
 * same connection continues, so tool choices, bindings and tool names stay.
 * Its old credential is never sent to the new address; the new sign-in
 * replaces it. Null when they already have a login there, or when more than
 * one could be meant.
 */
export async function ownLoginMovedTo(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    mcpUrl: string;
    /** Reconnect named this exact login. */
    connectionId?: string | undefined;
  },
): Promise<ConnectionMetadata | null> {
  const left = await listMcpAddressesMovedTo(db, input.workspaceId, input.mcpUrl);
  if (!left.length) return null;
  const urlOf = (connection: ConnectionMetadata) =>
    typeof connection.metadata.mcpUrl === "string"
      ? canonicalHttpUrl(connection.metadata.mcpUrl)
      : null;
  const own = (
    await listOwnConnectionMetadata(db, { ...input, reach: "anywhere", includeInactive: true })
  ).filter((connection) => connection.kind === "oauth2" && connection.status !== "revoked");
  if (own.some((connection) => urlOf(connection) === canonicalHttpUrl(input.mcpUrl))) return null;
  const moved = own.filter(
    (connection) =>
      connection.workspaceId === input.workspaceId &&
      (!input.connectionId || connection.id === input.connectionId) &&
      left.includes(urlOf(connection) ?? ""),
  );
  return moved.length === 1 ? moved[0]! : null;
}

/** A moved login as the account decision reads it: already at the new address. */
export function loginAtNewAddress(
  connection: ConnectionMetadata,
  at: { providerDomain: string; mcpUrl: string; issuer: string },
): ConnectionMetadata {
  return {
    ...connection,
    providerDomain: at.providerDomain,
    metadata: {
      ...connection.metadata,
      mcpUrl: at.mcpUrl,
      authorizationServerIssuer: at.issuer,
    },
  };
}

export function ownershipForConnection(
  subjectId: string | null,
  authenticatingSubjectId: string,
): ConnectionOwnership {
  if (subjectId === null) return "workspace";
  if (subjectId === authenticatingSubjectId) return "personal";
  throw new HTTPException(404, { message: "connection not found" });
}
