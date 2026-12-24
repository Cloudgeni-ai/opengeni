import type { McpServerConnectionRef } from "@opengeni/contracts";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { effectiveCapabilityOwnerSql } from "../capability-components";
import { type Database, withWorkspaceRls, withWorkspaceSubjectRls } from "../database";
import { organizationApiIntegrationRuntime } from "./organization";
import { storedRevision, stringArray } from "./stored-revision";
import type { ApiIntegrationRuntime } from "./types";
import { recordOrEmpty, nonEmptyText } from "@opengeni/contracts/values";

export async function listInstalledApiIntegrations(
  db: Database,
  workspaceId: string,
  subjectId?: string,
  /** Only bindings with these runtime server ids (a live target fence). */
  serverIds?: readonly string[],
): Promise<ApiIntegrationRuntime[]> {
  if (serverIds && serverIds.length === 0) return [];
  return subjectId
    ? await withWorkspaceSubjectRls(
        db,
        workspaceId,
        subjectId,
        async (scopedDb) =>
          await listInstalledApiIntegrationsInRlsContext(
            scopedDb,
            workspaceId,
            subjectId,
            serverIds,
          ),
        { sharedRead: true, planFamily: "integration-list" },
      )
    : await withWorkspaceRls(
        db,
        workspaceId,
        async (scopedDb) =>
          await listInstalledApiIntegrationsInRlsContext(
            scopedDb,
            workspaceId,
            undefined,
            serverIds,
          ),
        { sharedRead: true, planFamily: "integration-list" },
      );
}

type ApiIntegrationServerAuthorityMetadata = {
  serverId: string;
  connectionId: string | null;
  providerDomain: string;
  connectionKind: string | null;
  subjectScope: "workspace" | "subject";
};

async function listInstalledApiIntegrationServerAuthorityMetadataInRlsContext(
  scopedDb: Database,
  workspaceId: string,
  subjectId?: string,
): Promise<ApiIntegrationServerAuthorityMetadata[]> {
  const rows = await scopedDb
    .select({
      serverId: schema.integrationFacetBindings.runtimeKey,
      connectionId: schema.integrationFacetBindings.connectionId,
      providerDomain: schema.capabilityIntegrationFacets.providerDomain,
      connectionKind: sql<
        string | null
      >`${schema.integrationFacetBindings.config} ->> 'connectionKind'`,
      subjectScope: sql<
        string | null
      >`${schema.integrationFacetBindings.config} ->> 'subjectScope'`,
    })
    .from(schema.integrationFacetBindings)
    .innerJoin(
      schema.integrationFacetDefinitions,
      eq(schema.integrationFacetDefinitions.id, schema.integrationFacetBindings.facetDefinitionId),
    )
    .innerJoin(
      schema.capabilityIntegrationFacets,
      eq(
        schema.capabilityIntegrationFacets.facetId,
        schema.integrationFacetDefinitions.integrationFacetId,
      ),
    )
    .innerJoin(
      schema.capabilityFacetInstallations,
      eq(
        schema.capabilityFacetInstallations.id,
        schema.integrationFacetBindings.integrationFacetInstallationId,
      ),
    )
    .innerJoin(
      schema.capabilityPluginInstallations,
      eq(
        schema.capabilityPluginInstallations.id,
        schema.capabilityFacetInstallations.pluginInstallationId,
      ),
    )
    .innerJoin(
      schema.capabilityApiFacets,
      eq(schema.capabilityApiFacets.integrationFacetId, schema.capabilityIntegrationFacets.facetId),
    )
    .where(
      and(
        eq(schema.capabilityPluginInstallations.workspaceId, workspaceId),
        eq(schema.capabilityPluginInstallations.status, "active"),
        eq(schema.capabilityFacetInstallations.status, "active"),
        eq(schema.integrationFacetDefinitions.kind, "tools"),
        eq(schema.integrationFacetBindings.status, "active"),
        sql`${schema.integrationFacetBindings.runtimeKey} is not null`,
        sql`exists (
          select 1 from ${schema.capabilityComponentOwners} owner
          where owner.facet_installation_id = ${schema.capabilityFacetInstallations.id}
            and ${effectiveCapabilityOwnerSql(sql`owner.owner_kind`, sql`owner.owner_id`)}
        )`,
        sql`exists (
          select 1 from ${schema.integrationFacetBindingOwners} owner
          where owner.binding_id = ${schema.integrationFacetBindings.id}
            and ${effectiveCapabilityOwnerSql(sql`owner.owner_kind`, sql`owner.owner_id`)}
        )`,
        sql`exists (
          select 1 from ${schema.capabilityFacetInstallations} api_installation
          where api_installation.plugin_installation_id = ${schema.capabilityPluginInstallations.id}
            and api_installation.facet_id = ${schema.capabilityApiFacets.facetId}
            and api_installation.status = 'active'
        )`,
        subjectId
          ? sql`(
              ${schema.integrationFacetBindings.connectionId} is null
              or exists (
                select 1 from ${schema.connections} connection
                where connection.id = ${schema.integrationFacetBindings.connectionId}
                  and (connection.subject_id is null or connection.subject_id = ${subjectId})
              )
            )`
          : sql`(
              ${schema.integrationFacetBindings.connectionId} is null
              or exists (
                select 1 from ${schema.connections} connection
                where connection.id = ${schema.integrationFacetBindings.connectionId}
                  and connection.subject_id is null
              )
            )`,
      ),
    );
  return rows.flatMap((row) =>
    row.serverId
      ? [
          {
            serverId: row.serverId,
            connectionId: row.connectionId,
            providerDomain: row.providerDomain,
            connectionKind: row.connectionKind,
            subjectScope: row.subjectScope === "subject" ? "subject" : "workspace",
          },
        ]
      : [],
  );
}

/**
 * Exact runnable API-integration server ids for a scheduled service run.
 * Only runtime ids and the minimum delegation-matching metadata are selected;
 * no integration definition, credential, token, endpoint, or tool schema is
 * materialized before incident admission.
 */
export async function listInstalledApiIntegrationServerIdsForDelegations(
  db: Database,
  workspaceId: string,
  delegations: readonly {
    serverId: string;
    connectionId: string;
    providerDomain: string;
    ownerSubjectId: string;
    kind?: string | undefined;
  }[],
): Promise<string[]> {
  const workspace = await withWorkspaceRls(
    db,
    workspaceId,
    async (scopedDb) =>
      await listInstalledApiIntegrationServerAuthorityMetadataInRlsContext(scopedDb, workspaceId),
  );
  const byServerId = new Set(workspace.map((entry) => entry.serverId));
  // The organization's API integrations here: an organization key or no
  // sign-in runs for anyone; "each person signs in" only for a delegated
  // person's own account to that provider.
  const organization = await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
    (await organizationApiIntegrationRows(scopedDb, workspaceId)).flatMap(
      organizationApiIntegrationRuntime,
    ),
  );
  for (const integration of organization) {
    if (byServerId.has(integration.serverId)) continue;
    if (
      !integration.connectionRef ||
      delegations.some(
        (delegation) =>
          delegation.serverId === integration.serverId &&
          delegation.providerDomain.toLowerCase() === integration.providerDomain.toLowerCase(),
      )
    )
      byServerId.add(integration.serverId);
  }
  const owners = [...new Set(delegations.map((delegation) => delegation.ownerSubjectId))];
  for (const ownerSubjectId of owners) {
    const ownerEntries = await withWorkspaceSubjectRls(
      db,
      workspaceId,
      ownerSubjectId,
      async (scopedDb) =>
        await listInstalledApiIntegrationServerAuthorityMetadataInRlsContext(
          scopedDb,
          workspaceId,
          ownerSubjectId,
        ),
    );
    const exact = delegations.filter((delegation) => delegation.ownerSubjectId === ownerSubjectId);
    for (const entry of ownerEntries) {
      if (
        entry.subjectScope === "subject" &&
        entry.connectionId &&
        exact.some(
          (delegation) =>
            delegation.serverId === entry.serverId &&
            delegation.connectionId === entry.connectionId &&
            delegation.providerDomain.toLowerCase() === entry.providerDomain.toLowerCase() &&
            (delegation.kind ?? "") === (entry.connectionKind ?? ""),
        )
      ) {
        byServerId.add(entry.serverId);
      }
    }
  }
  return [...byServerId];
}

/**
 * The API integrations that run in this workspace for the reading subject:
 * the workspace's own installations it can see (shared ones, plus its own
 * "Only me" ones), then the organization's API integrations that reach the
 * workspace. A workspace's own setup of the same integration wins: an
 * organization one is left out when the reader already has an instance of
 * the same capability here, or when the workspace turned it off.
 */
export async function listInstalledApiIntegrationsInRlsContext(
  scopedDb: Database,
  workspaceId: string,
  subjectId?: string,
  serverIds?: readonly string[],
): Promise<ApiIntegrationRuntime[]> {
  if (serverIds && serverIds.length === 0) return [];
  const own = await listOwnApiIntegrationsInRlsContext(scopedDb, workspaceId, subjectId, serverIds);
  const organization = (await organizationApiIntegrationRows(scopedDb, workspaceId))
    .flatMap(organizationApiIntegrationRuntime)
    .filter((integration) => !serverIds || serverIds.includes(integration.serverId));
  if (organization.length === 0) return own;
  const ownCapabilityIds = new Set(
    (serverIds
      ? await listOwnApiIntegrationsInRlsContext(scopedDb, workspaceId, subjectId)
      : own
    ).map((integration) => integration.capabilityId),
  );
  const served = organization.filter(
    (integration) => !ownCapabilityIds.has(integration.capabilityId),
  );
  return served.length === 0 ? own : [...own, ...served];
}

/**
 * The organization's active API integrations that reach this workspace (row
 * security decides reach) and that this workspace has not turned off: a
 * turned-off installation row of the same capability is how a workspace
 * turns an organization connector off, for MCP servers and APIs alike.
 */
async function organizationApiIntegrationRows(
  scopedDb: Database,
  workspaceId: string,
): Promise<(typeof schema.organizationConnectors.$inferSelect)[]> {
  return await scopedDb
    .select()
    .from(schema.organizationConnectors)
    .where(
      and(
        eq(schema.organizationConnectors.kind, "api"),
        eq(schema.organizationConnectors.status, "active"),
        sql`not exists (
          select 1 from ${schema.capabilityInstallations} installation
          where installation.workspace_id = ${workspaceId}::uuid
            and installation.capability_id = ${schema.organizationConnectors.capabilityId}
        )`,
      ),
    )
    .orderBy(asc(schema.organizationConnectors.capabilityId));
}

/** This workspace's own installations the reader can see; never the organization's. */
export async function listOwnApiIntegrationsInRlsContext(
  scopedDb: Database,
  workspaceId: string,
  subjectId?: string,
  serverIds?: readonly string[],
): Promise<ApiIntegrationRuntime[]> {
  if (serverIds && serverIds.length === 0) return [];
  // Most workspaces install no capability plugin. The join below spans eleven
  // row-secured tables and costs tens of milliseconds to plan (the plan cache
  // keeps re-planning it) to return nothing, on every session create and
  // response projection. Its rows all need an active plugin installation in
  // this workspace, so one index probe of the same table and predicates
  // answers the empty case.
  const [installed] = await scopedDb
    .select({ id: schema.capabilityPluginInstallations.id })
    .from(schema.capabilityPluginInstallations)
    .where(
      and(
        eq(schema.capabilityPluginInstallations.workspaceId, workspaceId),
        eq(schema.capabilityPluginInstallations.status, "active"),
      ),
    )
    .limit(1);
  if (!installed) return [];
  const rows = await scopedDb
    .select({
      pluginKey: schema.capabilityPlugins.pluginKey,
      pluginName: schema.capabilityPlugins.name,
      pluginDescription: schema.capabilityPlugins.description,
      manifest: schema.capabilityPluginVersions.manifest,
      pluginInstallationId: schema.capabilityPluginInstallations.id,
      installationVersion: schema.capabilityPluginInstallations.version,
      apiFacetId: schema.capabilityApiFacets.facetId,
      protocol: schema.capabilityApiFacets.protocol,
      baseUrl: schema.capabilityApiFacets.baseUrl,
      sourceUrl: schema.capabilityApiFacets.specSourceUrl,
      authScheme: schema.capabilityApiFacets.authScheme,
      providerDomain: schema.capabilityIntegrationFacets.providerDomain,
      requiredScopes: schema.capabilityIntegrationFacets.requiredScopes,
      instanceId: schema.integrationFacetBindings.id,
      instanceKey: schema.integrationFacetBindings.bindingKey,
      displayName: schema.integrationFacetBindings.displayName,
      instanceVersion: schema.integrationFacetBindings.version,
      runtimeKey: schema.integrationFacetBindings.runtimeKey,
      bindingConfig: schema.integrationFacetBindings.config,
      instanceCreatedBySubjectId: schema.integrationFacetBindings.createdBySubjectId,
      connectionId: schema.integrationFacetBindings.connectionId,
      connectionAuthorityGeneration: schema.connections.authorityGeneration,
      connectionStatus: schema.connections.status,
      connectionLastUsedAt: schema.connections.lastUsedAt,
      revision: schema.integrationSpecRevisions.spec,
    })
    .from(schema.integrationFacetBindings)
    .innerJoin(
      schema.integrationFacetDefinitions,
      eq(schema.integrationFacetDefinitions.id, schema.integrationFacetBindings.facetDefinitionId),
    )
    .innerJoin(
      schema.capabilityIntegrationFacets,
      eq(
        schema.capabilityIntegrationFacets.facetId,
        schema.integrationFacetDefinitions.integrationFacetId,
      ),
    )
    .innerJoin(
      schema.capabilityFacetInstallations,
      eq(
        schema.capabilityFacetInstallations.id,
        schema.integrationFacetBindings.integrationFacetInstallationId,
      ),
    )
    .innerJoin(
      schema.capabilityPluginInstallations,
      eq(
        schema.capabilityPluginInstallations.id,
        schema.capabilityFacetInstallations.pluginInstallationId,
      ),
    )
    .innerJoin(
      schema.capabilityPlugins,
      eq(schema.capabilityPlugins.id, schema.capabilityPluginInstallations.pluginId),
    )
    .innerJoin(
      schema.capabilityPluginVersions,
      eq(schema.capabilityPluginVersions.id, schema.capabilityPluginInstallations.pluginVersionId),
    )
    .innerJoin(
      schema.capabilityApiFacets,
      eq(schema.capabilityApiFacets.integrationFacetId, schema.capabilityIntegrationFacets.facetId),
    )
    .innerJoin(
      schema.integrationSpecRevisions,
      and(
        eq(schema.integrationSpecRevisions.apiFacetId, schema.capabilityApiFacets.facetId),
        eq(schema.integrationSpecRevisions.status, "active"),
      ),
    )
    .leftJoin(
      schema.connections,
      eq(schema.connections.id, schema.integrationFacetBindings.connectionId),
    )
    .where(
      and(
        eq(schema.capabilityPluginInstallations.workspaceId, workspaceId),
        eq(schema.capabilityPluginInstallations.status, "active"),
        eq(schema.capabilityFacetInstallations.status, "active"),
        eq(schema.integrationFacetDefinitions.kind, "tools"),
        eq(schema.integrationFacetBindings.status, "active"),
        sql`${schema.integrationFacetBindings.runtimeKey} is not null`,
        serverIds ? inArray(schema.integrationFacetBindings.runtimeKey, [...serverIds]) : undefined,
        sql`exists (
            select 1 from ${schema.capabilityComponentOwners} owner
            where owner.facet_installation_id = ${schema.capabilityFacetInstallations.id}
              and ${effectiveCapabilityOwnerSql(sql`owner.owner_kind`, sql`owner.owner_id`)}
          )`,
        sql`exists (
            select 1 from ${schema.integrationFacetBindingOwners} owner
            where owner.binding_id = ${schema.integrationFacetBindings.id}
              and ${effectiveCapabilityOwnerSql(sql`owner.owner_kind`, sql`owner.owner_id`)}
          )`,
        sql`exists (
            select 1 from ${schema.capabilityFacetInstallations} api_installation
            where api_installation.plugin_installation_id = ${schema.capabilityPluginInstallations.id}
              and api_installation.facet_id = ${schema.capabilityApiFacets.facetId}
              and api_installation.status = 'active'
          )`,
        subjectId
          ? sql`(
              ${schema.integrationFacetBindings.connectionId} is null
              or exists (
                select 1 from ${schema.connections} connection
                where connection.id = ${schema.integrationFacetBindings.connectionId}
                  and (connection.subject_id is null or connection.subject_id = ${subjectId})
              )
            )`
          : sql`(
              ${schema.integrationFacetBindings.connectionId} is null
              or exists (
                select 1 from ${schema.connections} connection
                where connection.id = ${schema.integrationFacetBindings.connectionId}
                  and connection.subject_id is null
              )
            )`,
      ),
    )
    .orderBy(
      asc(schema.capabilityPlugins.name),
      asc(schema.integrationFacetBindings.displayName),
      asc(schema.integrationFacetBindings.bindingKey),
    );

  return rows.flatMap((row): ApiIntegrationRuntime[] => {
    const revision = storedRevision(row.revision);
    const config = recordOrEmpty(row.bindingConfig);
    const manifest = recordOrEmpty(row.manifest);
    const capabilityId = nonEmptyText(manifest.capabilityId);
    const definitionId = nonEmptyText(manifest.definitionId);
    const definitionProvenance = nonEmptyText(manifest.definitionProvenance);
    const serverId = row.runtimeKey;
    if (
      !capabilityId ||
      !definitionId ||
      (definitionProvenance !== "curated" && definitionProvenance !== "workspace") ||
      !serverId ||
      row.protocol !== revision.protocol
    ) {
      throw new Error(`Installed API Integration ${row.pluginKey} has invalid immutable metadata`);
    }
    const allowedTools = stringArray(config.allowedTools) ?? revision.tools.map((tool) => tool.id);
    const requireApproval =
      stringArray(config.requireApproval) ??
      revision.tools.filter((tool) => tool.approvalMode === "ask").map((tool) => tool.id);
    const connectionKind = nonEmptyText(config.connectionKind);
    const subjectScope = nonEmptyText(config.subjectScope);
    const connectionRef: McpServerConnectionRef | null = row.connectionId
      ? {
          connectionId: row.connectionId,
          providerDomain: row.providerDomain,
          ...(nonEmptyText(manifest.provider)
            ? { provider: nonEmptyText(manifest.provider)! }
            : {}),
          ...(connectionKind === "oauth2" ||
          connectionKind === "api_key" ||
          connectionKind === "app_install" ||
          connectionKind === "delegated"
            ? { kind: connectionKind }
            : {}),
          ...(row.requiredScopes.length > 0 ? { scopes: [...row.requiredScopes] } : {}),
          subjectScope: subjectScope === "subject" ? "subject" : "workspace",
        }
      : null;
    return [
      {
        capabilityId,
        pluginKey: row.pluginKey,
        pluginInstallationId: row.pluginInstallationId,
        installationVersion: row.installationVersion,
        instanceId: row.instanceId,
        instanceKey: row.instanceKey,
        displayName: row.displayName,
        instanceVersion: row.instanceVersion,
        serverId,
        name: row.displayName,
        description: row.pluginDescription,
        protocol: revision.protocol,
        definitionId,
        definitionProvenance,
        baseUrl: row.baseUrl,
        sourceUrl: row.sourceUrl,
        providerDomain: row.providerDomain,
        authScheme: recordOrEmpty(row.authScheme),
        connectionRef,
        connectionStatus: row.connectionId ? row.connectionStatus : null,
        connectionLastUsedAt:
          row.connectionId && row.connectionLastUsedAt
            ? new Date(row.connectionLastUsedAt).toISOString()
            : null,
        connectionAuthorityGeneration: row.connectionAuthorityGeneration,
        allowedTools,
        requireApproval,
        revision,
        instanceCreatedBySubjectId: row.instanceCreatedBySubjectId,
      },
    ];
  });
}

export type InstalledFacetRow = {
  id: string;
  kind: string;
  facetId: string;
};

export async function installedFacetRows(
  db: Database,
  pluginInstallationId: string,
): Promise<InstalledFacetRow[]> {
  return await db
    .select({
      id: schema.capabilityFacetInstallations.id,
      kind: schema.capabilityFacets.kind,
      facetId: schema.capabilityFacets.id,
    })
    .from(schema.capabilityFacetInstallations)
    .innerJoin(
      schema.capabilityFacets,
      eq(schema.capabilityFacets.id, schema.capabilityFacetInstallations.facetId),
    )
    .where(eq(schema.capabilityFacetInstallations.pluginInstallationId, pluginInstallationId));
}
