import { isIntegrationDefinitionEnabled } from "@opengeni/capabilities";
import type { Settings } from "@opengeni/config";
import type { McpPersonalConnectionDelegation } from "@opengeni/contracts";
import {
  type ApiIntegrationRuntime,
  type Database,
  listInstalledApiIntegrations,
} from "@opengeni/db";

export function apiIntegrationsMatchingDelegations(
  integrations: readonly ApiIntegrationRuntime[],
  delegations: readonly McpPersonalConnectionDelegation[],
): ApiIntegrationRuntime[] {
  const exact = new Set(
    delegations.map((delegation) =>
      [
        delegation.canonicalServerId ?? delegation.serverId,
        delegation.connectionId,
        delegation.providerDomain.toLowerCase(),
        delegation.kind ?? "",
      ].join("\u0000"),
    ),
  );
  return integrations.filter((integration) => {
    const ref = integration.connectionRef;
    if (!ref || ref.subjectScope !== "subject" || !ref.connectionId) return false;
    return exact.has(
      [
        integration.serverId,
        ref.connectionId,
        ref.providerDomain.toLowerCase(),
        ref.kind ?? "",
      ].join("\u0000"),
    );
  });
}

export async function listInstalledApiIntegrationsForDelegations(
  db: Database,
  workspaceId: string,
  delegations: readonly McpPersonalConnectionDelegation[],
): Promise<ApiIntegrationRuntime[]> {
  const workspace = await listInstalledApiIntegrations(db, workspaceId);
  if (delegations.length === 0) return workspace;
  const owners = [...new Set(delegations.map((delegation) => delegation.ownerSubjectId))];
  const delegatedByOwner = await Promise.all(
    owners.map(async (subjectId) =>
      apiIntegrationsMatchingDelegations(
        await listInstalledApiIntegrations(db, workspaceId, subjectId),
        delegations.filter((delegation) => delegation.ownerSubjectId === subjectId),
      ),
    ),
  );
  const byServerId = new Map(workspace.map((integration) => [integration.serverId, integration]));
  for (const integration of delegatedByOwner.flat())
    byServerId.set(integration.serverId, integration);
  return [...byServerId.values()];
}

export function apiIntegrationIsExecutable(
  integration: ApiIntegrationRuntime,
  settings: Settings,
  workspaceId?: string,
): boolean {
  return (
    isIntegrationDefinitionEnabled(integration.definitionId, {
      teamsEnabled: settings.microsoftTeamsToolsEnabled,
      teamsAllowedWorkspaceIds: settings.microsoftTeamsAllowedWorkspaceIds,
      ...(workspaceId ? { workspaceId } : {}),
    }) &&
    !(integration.definitionProvenance === "curated" && integration.definitionId === "google-drive")
  );
}

export function settingsWithApiIntegrationServers(
  settings: Settings,
  integrations: readonly ApiIntegrationRuntime[],
  workspaceId?: string,
): Settings {
  if (integrations.length === 0) return settings;
  const existingIds = new Set(settings.mcpServers.map((server) => server.id));
  const dynamicServers = integrations
    .filter(
      (integration) =>
        apiIntegrationIsExecutable(integration, settings, workspaceId) &&
        !existingIds.has(integration.serverId),
    )
    .map((integration) => ({
      id: integration.serverId,
      name: integration.name,
      // Local adapters never send MCP traffic to this URL. Keeping the exact
      // provider base URL in Settings preserves destination identity for policy,
      // diagnostics, and the stable session-MCP approval fallback.
      url: integration.baseUrl,
      allowedTools: [...integration.allowedTools],
      cacheToolsList: true,
      requireApproval: integration.requireApproval,
      ...(integration.connectionRef ? { connectionRef: integration.connectionRef } : {}),
    }));
  return dynamicServers.length
    ? { ...settings, mcpServers: [...settings.mcpServers, ...dynamicServers] }
    : settings;
}
