import {
  type ConnectionMetadata,
  type ConnectionOwnership,
  OrganizationIntegrationDeniedError,
} from "@opengeni/contracts";
import {
  builtInIntegrationDuplicatedByEndpoint,
  builtInIntegrationTurnedOffMessage,
} from "@opengeni/core";
import type { Database } from "@opengeni/db";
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

export function ownershipForConnection(
  subjectId: string | null,
  authenticatingSubjectId: string,
): ConnectionOwnership {
  if (subjectId === null) return "workspace";
  if (subjectId === authenticatingSubjectId) return "personal";
  throw new HTTPException(404, { message: "connection not found" });
}
