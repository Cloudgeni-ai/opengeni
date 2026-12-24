import type { McpServerConnectionRef } from "@opengeni/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceRls } from "../database";
import { integrationRuntimeKey } from "../integration-bindings";
import {
  organizationApiIntegrationDefinition,
  organizationConnectorLogin,
} from "../organization-connectors";
import { storedRevision, stringArray } from "./stored-revision";
import {
  type ApiIntegrationRuntime,
  ORGANIZATION_API_INTEGRATION_INSTANCE_KEY,
  type OrganizationApiCredentialPlacement,
  type StoredApiIntegrationRevision,
} from "./types";
import { recordOrEmpty, nonEmptyText } from "@opengeni/contracts/values";

/**
 * The organization's active API integrations that reach this workspace and
 * that this workspace turned off (its turned-off override installation, the
 * `organizationOverride` marker of ORGANIZATION_CONNECTOR_OVERRIDE_METADATA_KEY),
 * so the workspace can list each as off here and turn it back on.
 */
export async function listOrganizationApiIntegrationsTurnedOffHere(
  db: Database,
  workspaceId: string,
): Promise<ApiIntegrationRuntime[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
    (
      await scopedDb
        .select()
        .from(schema.organizationConnectors)
        .where(
          and(
            eq(schema.organizationConnectors.kind, "api"),
            eq(schema.organizationConnectors.status, "active"),
            sql`exists (
              select 1 from ${schema.capabilityInstallations} installation
              where installation.workspace_id = ${workspaceId}::uuid
                and installation.capability_id = ${schema.organizationConnectors.capabilityId}
                and installation.status = 'disabled'
                and installation.metadata -> 'organizationOverride' = 'true'::jsonb
            )`,
          ),
        )
        .orderBy(asc(schema.organizationConnectors.capabilityId))
    ).flatMap(organizationApiIntegrationRuntime),
  );
}

/**
 * An organization API integration as the runtime a workspace installation of
 * it would be, under the "organization" instance key. "Each person signs in"
 * is a per-person selector (no connection id): each turn attaches the
 * initiating person's own account for that provider, exactly as for an
 * organization MCP connector. An organization key carries its encrypted
 * placements; "none" calls the API without credentials.
 */
export function organizationApiIntegrationRuntime(
  row: typeof schema.organizationConnectors.$inferSelect,
): ApiIntegrationRuntime[] {
  const definition = organizationApiIntegrationDefinition(row);
  if (!definition) return [];
  let revision: StoredApiIntegrationRevision;
  try {
    revision = storedRevision(definition.revision as unknown as Record<string, unknown>);
  } catch {
    return [];
  }
  if (revision.protocol !== definition.protocol) return [];
  const login = organizationConnectorLogin(row.config);
  const ref = recordOrEmpty(row.config.connectionRef);
  const kind = nonEmptyText(ref.kind);
  const connectionRef: McpServerConnectionRef | null =
    login === "each_person"
      ? {
          providerDomain: definition.providerDomain,
          ...(definition.provider ? { provider: definition.provider } : {}),
          ...(kind === "oauth2" || kind === "api_key" ? { kind } : {}),
          ...(definition.requiredScopes.length > 0
            ? { scopes: [...definition.requiredScopes] }
            : {}),
          subjectScope: "subject",
        }
      : null;
  const placements = organizationApiCredentialPlacements(row.config);
  const allowedTools =
    stringArray(row.config.allowedTools) ?? revision.tools.map((tool) => tool.id);
  return [
    {
      capabilityId: row.capabilityId,
      pluginKey: definition.pluginKey,
      pluginInstallationId: row.id,
      installationVersion: row.generation,
      instanceId: row.id,
      instanceKey: ORGANIZATION_API_INTEGRATION_INSTANCE_KEY,
      displayName: definition.name,
      instanceVersion: row.generation,
      serverId: integrationRuntimeKey(
        definition.serverId,
        ORGANIZATION_API_INTEGRATION_INSTANCE_KEY,
      ),
      name: definition.name,
      description: definition.description,
      protocol: revision.protocol,
      definitionId: definition.definitionId,
      definitionProvenance: definition.definitionProvenance,
      baseUrl: definition.baseUrl,
      sourceUrl: definition.sourceUrl,
      providerDomain: definition.providerDomain,
      authScheme: recordOrEmpty(definition.authScheme),
      connectionRef,
      connectionStatus: null,
      connectionLastUsedAt: null,
      connectionAuthorityGeneration: null,
      allowedTools,
      requireApproval: revision.tools
        .filter((tool) => tool.approvalMode === "ask" && allowedTools.includes(tool.id))
        .map((tool) => tool.id),
      revision,
      organizationConnector: {
        id: row.id,
        generation: row.generation,
        // API connectors never connect people automatically.
        login: login === "auto_connect" ? "each_person" : login,
        auth: definition.auth,
      },
      ...(login === "organization_key" && placements.length > 0
        ? { organizationCredential: { placements } }
        : {}),
    },
  ];
}

/** The encrypted placements of an organization key, as stored on an API organization connector. */
export function organizationApiCredentialPlacements(
  config: Record<string, unknown>,
): OrganizationApiCredentialPlacement[] {
  const placements = config.placementsEncrypted;
  if (!Array.isArray(placements)) return [];
  return placements.flatMap((entry): OrganizationApiCredentialPlacement[] => {
    const value = recordOrEmpty(entry);
    const carrier = value.carrier;
    const name = nonEmptyText(value.name);
    const valueEncrypted = nonEmptyText(value.valueEncrypted);
    if (
      (carrier !== "header" && carrier !== "query" && carrier !== "cookie") ||
      !name ||
      !valueEncrypted
    )
      return [];
    const prefix = nonEmptyText(value.prefix);
    return [{ carrier, name, valueEncrypted, ...(prefix ? { prefix } : {}) }];
  });
}
