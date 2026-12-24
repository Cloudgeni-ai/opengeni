import type { McpServerConnectionRef } from "@opengeni/contracts";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import type { ConnectionOAuthClient } from "../connection-oauth-client";
import {
  canonicalHttpUrl,
  destinationHostMatchesProvider,
} from "../connection-token-resolver/destinations";
import { type UpdateConnectionInput, updateConnectionInScope } from "../connections/connections";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import { listOrganizationConnectorsReachingWorkspace } from "../organization-connectors";
import * as schema from "../schema";
import {
  connectionRefConfig,
  endpointUrlsAfterLeaving,
  encryptedHeadersConfig,
  previousEndpointUrls,
  PREVIOUS_ENDPOINT_URLS_KEY,
} from "./mcp-config";

/** A workspace-owned connection a connector signs in with, as stored. */
export type McpAddressConnection = {
  id: string;
  version: number;
  kind: string;
  providerDomain: string;
  metadata: Record<string, unknown>;
  credentialEncrypted: string;
  oauthClient: ConnectionOAuthClient | null;
};

/** Everywhere a workspace's custom MCP connector stores its address and sign-in. */
export type WorkspaceMcpAddressState = {
  endpointUrl: string;
  installation: {
    config: Record<string, unknown>;
    metadata: Record<string, unknown>;
    connectionRef: McpServerConnectionRef | null;
    headersEncrypted: Record<string, string> | null;
  } | null;
  /** The shared connections it uses; people's own ones are never read here. */
  connections: McpAddressConnection[];
  /** Another connector in the workspace signs in with one of `connections`. */
  connectionUsedElsewhere: boolean;
};

/** The connector changed since {@link readWorkspaceMcpAddress}; nothing was saved. */
export class ConnectorAddressConflictError extends Error {
  constructor() {
    super("This connector changed since it was loaded; reload before changing its address");
    this.name = "ConnectorAddressConflictError";
  }
}

/** The address a connection's credential may be sent to, or null for its provider's host. */
function boundUrl(connection: Pick<McpAddressConnection, "metadata">): string | null {
  const url = connection.metadata.mcpUrl;
  return typeof url === "string" && url ? canonicalHttpUrl(url) : null;
}

function reaches(
  connection: Pick<McpAddressConnection, "metadata" | "providerDomain">,
  endpointUrl: string,
): boolean {
  const bound = boundUrl(connection);
  if (bound) return bound === canonicalHttpUrl(endpointUrl);
  return (
    canonicalHttpUrl(endpointUrl) !== null &&
    destinationHostMatchesProvider(endpointUrl, connection.providerDomain)
  );
}

/** Whether a stored sign-in reference uses this shared connection at this address. */
function refUsesConnection(
  ref: McpServerConnectionRef,
  connection: McpAddressConnection,
  endpointUrl: string | null,
): boolean {
  if (ref.authoritySource === "host" || ref.subjectScope === "subject") return false;
  if (ref.connectionId) return ref.connectionId === connection.id;
  return (
    ref.providerDomain.toLowerCase() === connection.providerDomain.toLowerCase() &&
    (!ref.kind || ref.kind === connection.kind) &&
    (endpointUrl === null || reaches(connection, endpointUrl))
  );
}

/** Null when the workspace has no such MCP connector of its own. */
export async function readWorkspaceMcpAddress(
  db: Database,
  scope: { accountId: string; workspaceId: string; capabilityId: string },
): Promise<WorkspaceMcpAddressState | null> {
  return await withRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (tx) => {
      const [item] = await tx
        .select({ endpointUrl: schema.capabilityCatalogItems.endpointUrl })
        .from(schema.capabilityCatalogItems)
        .where(catalogRow(scope))
        .limit(1);
      if (!item?.endpointUrl) return null;
      const endpointUrl = item.endpointUrl;
      const [installation] = await tx
        .select({
          config: schema.capabilityInstallations.config,
          metadata: schema.capabilityInstallations.metadata,
        })
        .from(schema.capabilityInstallations)
        .where(installationRow(scope))
        .limit(1);
      if (!installation)
        return { endpointUrl, installation: null, connections: [], connectionUsedElsewhere: false };
      const connectionRef = connectionRefConfig(installation.config.connectionRef) ?? null;
      const shared =
        connectionRef &&
        connectionRef.authoritySource !== "host" &&
        connectionRef.subjectScope !== "subject"
          ? await tx
              .select({
                id: schema.connections.id,
                version: schema.connections.version,
                kind: schema.connections.kind,
                providerDomain: schema.connections.providerDomain,
                metadata: schema.connections.metadata,
                credentialEncrypted: schema.connections.credentialEncrypted,
                oauthClient: schema.connections.oauthClient,
              })
              .from(schema.connections)
              .where(
                and(
                  eq(schema.connections.workspaceId, scope.workspaceId),
                  isNull(schema.connections.subjectId),
                  ne(schema.connections.status, "revoked"),
                ),
              )
          : [];
      const connections = shared.filter((connection) =>
        refUsesConnection(connectionRef!, connection, endpointUrl),
      );
      const others = connections.length
        ? await tx
            .select({
              config: schema.capabilityInstallations.config,
              endpointUrl: schema.capabilityCatalogItems.endpointUrl,
            })
            .from(schema.capabilityInstallations)
            .leftJoin(
              schema.capabilityCatalogItems,
              and(
                eq(schema.capabilityCatalogItems.id, schema.capabilityInstallations.capabilityId),
                sql`(${schema.capabilityCatalogItems.workspaceId} = ${scope.workspaceId}::uuid or ${schema.capabilityCatalogItems.workspaceId} is null)`,
              ),
            )
            .where(
              and(
                eq(schema.capabilityInstallations.workspaceId, scope.workspaceId),
                ne(schema.capabilityInstallations.capabilityId, scope.capabilityId),
              ),
            )
        : [];
      return {
        endpointUrl,
        installation: {
          config: installation.config,
          metadata: installation.metadata,
          connectionRef,
          headersEncrypted: encryptedHeadersConfig(installation.config.headersEncrypted) ?? null,
        },
        connections,
        connectionUsedElsewhere: others.some((other) => {
          const ref = connectionRefConfig(other.config.connectionRef);
          return (
            !!ref &&
            connections.some((connection) => refUsesConnection(ref, connection, other.endpointUrl))
          );
        }),
      };
    },
  );
}

/**
 * Moves a connector from `expected` to `endpointUrl` in the caller's
 * transaction: its catalog entry, its installation and the shared connections
 * it signs in with. Its capability id, installation, installer, on/off state
 * and connection ids stay. Any difference from `expected` is a
 * {@link ConnectorAddressConflictError}.
 */
export async function moveWorkspaceMcpAddress(
  tx: Database,
  scope: { accountId: string; workspaceId: string; capabilityId: string },
  change: {
    expected: WorkspaceMcpAddressState;
    endpointUrl: string;
    /** The complete new config, and the new address's connectivity result. */
    installation: {
      config: Record<string, unknown>;
      connectivity: Record<string, unknown>;
    } | null;
    connections: readonly (Omit<UpdateConnectionInput, "workspaceId" | "expectedVersion"> & {
      credentialEncrypted: string;
      expectedVersion: number;
    })[];
  },
): Promise<void> {
  const now = new Date();
  // Installation before catalog entry, as every other writer of the two.
  const [installation] = await tx
    .select({
      config: schema.capabilityInstallations.config,
      metadata: schema.capabilityInstallations.metadata,
    })
    .from(schema.capabilityInstallations)
    .where(installationRow(scope))
    .limit(1)
    .for("update");
  if (
    (installation === undefined) !== (change.expected.installation === null) ||
    (installation === undefined) !== (change.installation === null) ||
    (installation && !isDeepStrictEqual(installation.config, change.expected.installation!.config))
  )
    throw new ConnectorAddressConflictError();
  const [item] = await tx
    .select({
      endpointUrl: schema.capabilityCatalogItems.endpointUrl,
      metadata: schema.capabilityCatalogItems.metadata,
    })
    .from(schema.capabilityCatalogItems)
    .where(catalogRow(scope))
    .limit(1)
    .for("update");
  if (!item || item.endpointUrl !== change.expected.endpointUrl)
    throw new ConnectorAddressConflictError();
  await tx
    .update(schema.capabilityCatalogItems)
    .set({
      endpointUrl: change.endpointUrl,
      metadata: {
        ...item.metadata,
        [PREVIOUS_ENDPOINT_URLS_KEY]: endpointUrlsAfterLeaving(
          previousEndpointUrls(item.metadata),
          item.endpointUrl,
        ),
      },
      updatedAt: now,
    })
    .where(catalogRow(scope));
  if (installation && change.installation)
    await tx
      .update(schema.capabilityInstallations)
      .set({
        config: change.installation.config,
        metadata: { ...installation.metadata, ...change.installation.connectivity },
        updatedAt: now,
      })
      .where(installationRow(scope));
  for (const connection of change.connections)
    if (!(await updateConnectionInScope(tx, { ...connection, workspaceId: scope.workspaceId })))
      throw new ConnectorAddressConflictError();
}

/**
 * The addresses connectors in this workspace have left for `endpointUrl`,
 * canonical: a person's sign-in bound to one of them belongs to the connector
 * now served there. An address another connector here still uses is left out,
 * since a sign-in at it is still in use.
 */
export async function listMcpAddressesMovedTo(
  db: Database,
  workspaceId: string,
  endpointUrl: string,
): Promise<string[]> {
  const target = canonicalHttpUrl(endpointUrl);
  if (!target) return [];
  const items = await withWorkspaceRls(db, workspaceId, async (tx) =>
    tx
      .select({
        endpointUrl: schema.capabilityCatalogItems.endpointUrl,
        metadata: schema.capabilityCatalogItems.metadata,
      })
      .from(schema.capabilityCatalogItems)
      .where(
        and(
          eq(schema.capabilityCatalogItems.workspaceId, workspaceId),
          eq(schema.capabilityCatalogItems.kind, "mcp"),
        ),
      ),
  );
  const servers = [
    ...items.map((item) => ({ url: item.endpointUrl, previous: item.metadata })),
    ...(await listOrganizationConnectorsReachingWorkspace(db, workspaceId)).map((connector) => ({
      url: connector.customDefinition
        ? (connector.customDefinition as schema.OrganizationMcpServerDefinition).endpointUrl
        : null,
      previous: connector.customDefinition,
    })),
  ].map((server) => ({
    url: server.url ? canonicalHttpUrl(server.url) : null,
    previous: previousEndpointUrls(server.previous),
  }));
  const inUse = new Set(servers.map((server) => server.url));
  return [
    ...new Set(
      servers
        .filter((server) => server.url === target)
        .flatMap((server) => server.previous.map(canonicalHttpUrl)),
    ),
  ].filter((url): url is string => url !== null && !inUse.has(url));
}

function catalogRow(scope: { workspaceId: string; capabilityId: string }) {
  return and(
    eq(schema.capabilityCatalogItems.workspaceId, scope.workspaceId),
    eq(schema.capabilityCatalogItems.id, scope.capabilityId),
    eq(schema.capabilityCatalogItems.kind, "mcp"),
  );
}

function installationRow(scope: { workspaceId: string; capabilityId: string }) {
  return and(
    eq(schema.capabilityInstallations.workspaceId, scope.workspaceId),
    eq(schema.capabilityInstallations.capabilityId, scope.capabilityId),
  );
}
