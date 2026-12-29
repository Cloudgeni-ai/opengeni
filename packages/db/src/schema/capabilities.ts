import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { importBatches } from "./audit";
import { connections } from "./connections";
import { workspaces } from "./workspaces";

export const capabilityCatalogItems = pgTable(
  "capability_catalog_items",
  {
    id: text("id").notNull(),
    accountId: uuid("account_id").references(() => managedAccounts.id, {
      onDelete: "cascade",
    }),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, {
      onDelete: "cascade",
    }),
    kind: text("kind").notNull(),
    source: text("source").notNull().default("manual"),
    name: text("name").notNull(),
    description: text("description"),
    category: text("category").notNull().default("custom"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    homepageUrl: text("homepage_url"),
    endpointUrl: text("endpoint_url"),
    installUrl: text("install_url"),
    authModel: text("auth_model"),
    providerDomain: text("provider_domain"),
    surfaceType: text("surface_type"),
    transport: text("transport"),
    mcpUrl: text("mcp_url"),
    authKind: text("auth_kind"),
    credentialFacts: jsonb("credential_facts")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default([]),
    tier: text("tier"),
    provenance: text("provenance"),
    logoAssetPath: text("logo_asset_path"),
    importBatchId: uuid("import_batch_id").references(() => importBatches.id, {
      onDelete: "set null",
    }),
    stale: boolean("stale").notNull().default(false),
    staleAt: timestamp("stale_at", { withTimezone: true }),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    kindAuthority: check("capability_catalog_items_kind_authority_chk", sql`${table.kind} = 'mcp'`),
    workspaceCapability: uniqueIndex("capability_catalog_items_workspace_capability_idx").on(
      table.workspaceId,
      table.id,
    ),
    registrySurface: uniqueIndex("capability_catalog_items_registry_surface_idx").on(
      table.source,
      table.providerDomain,
      table.mcpUrl,
    ),
    globalCapability: uniqueIndex("capability_catalog_items_global_capability_idx")
      .on(table.id)
      .where(sql`${table.workspaceId} is null`),
    kind: index("capability_catalog_items_workspace_kind_idx").on(table.workspaceId, table.kind),
    category: index("capability_catalog_items_workspace_category_idx").on(
      table.workspaceId,
      table.category,
    ),
    source: index("capability_catalog_items_workspace_source_idx").on(
      table.workspaceId,
      table.source,
    ),
    providerDomain: index("capability_catalog_items_provider_domain_idx").on(table.providerDomain),
    importBatch: index("capability_catalog_items_import_batch_idx").on(table.importBatchId),
    stale: index("capability_catalog_items_source_stale_idx").on(table.source, table.stale),
  }),
);

export const capabilityInstallations = pgTable(
  "capability_installations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    capabilityId: text("capability_id").notNull(),
    kind: text("kind").notNull(),
    status: text("status").notNull().default("active"),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    enabledAt: timestamp("enabled_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Who turned it on or last changed it; null (every row from before 1228)
     * counts as installed by an admin. A member removes only their own. */
    installedBySubjectId: text("installed_by_subject_id"),
  },
  (table) => ({
    kindAuthority: check("capability_installations_kind_authority_chk", sql`${table.kind} = 'mcp'`),
    workspaceCapability: uniqueIndex("capability_installations_workspace_capability_idx").on(
      table.workspaceId,
      table.capabilityId,
    ),
    kind: index("capability_installations_workspace_kind_idx").on(table.workspaceId, table.kind),
    status: index("capability_installations_workspace_status_idx").on(
      table.workspaceId,
      table.status,
    ),
  }),
);

// --- Capabilities platform ---------------------------------------------------
// Authoritative Plugin, immutable Version, Facet, installation, and ownership
// state. The generic catalog/installations ledger is reserved for MCP.

export const capabilityPlugins = pgTable(
  "capability_plugins",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pluginKey: text("plugin_key").notNull(),
    accountId: uuid("account_id").references(() => managedAccounts.id, {
      onDelete: "cascade",
    }),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, {
      onDelete: "cascade",
    }),
    name: text("name").notNull(),
    description: text("description"),
    category: text("category").notNull(),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    provenance: text("provenance").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    globalKey: uniqueIndex("capability_plugins_global_key_idx")
      .on(table.pluginKey)
      .where(sql`${table.workspaceId} is null`),
    workspaceKey: uniqueIndex("capability_plugins_workspace_key_idx").on(
      table.workspaceId,
      table.pluginKey,
    ),
    scope: index("capability_plugins_scope_idx").on(table.workspaceId, table.category),
  }),
);

export const capabilityPluginVersions = pgTable(
  "capability_plugin_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pluginId: uuid("plugin_id")
      .notNull()
      .references(() => capabilityPlugins.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    manifest: jsonb("manifest").$type<Record<string, unknown>>().notNull().default({}),
    status: text("status").notNull().default("published"),
    importBatchId: uuid("import_batch_id").references(() => importBatches.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pluginVersion: uniqueIndex("capability_plugin_versions_plugin_version_idx").on(
      table.pluginId,
      table.version,
    ),
    pluginDigest: uniqueIndex("capability_plugin_versions_plugin_digest_idx").on(
      table.pluginId,
      table.manifestDigest,
    ),
    pluginIdentity: uniqueIndex("capability_plugin_versions_plugin_identity_idx").on(
      table.pluginId,
      table.id,
    ),
  }),
);

export const capabilityFacets = pgTable(
  "capability_facets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pluginVersionId: uuid("plugin_version_id")
      .notNull()
      .references(() => capabilityPluginVersions.id, { onDelete: "cascade" }),
    facetKey: text("facet_key").notNull(),
    kind: text("kind").notNull(),
    activationMode: text("activation_mode").notNull(),
    required: boolean("required").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    versionKey: uniqueIndex("capability_facets_version_key_idx").on(
      table.pluginVersionId,
      table.facetKey,
    ),
    versionKind: index("capability_facets_version_kind_idx").on(table.pluginVersionId, table.kind),
  }),
);

export const capabilityIntegrationFacets = pgTable("capability_integration_facets", {
  facetId: uuid("facet_id")
    .primaryKey()
    .references(() => capabilityFacets.id, { onDelete: "cascade" }),
  providerDomain: text("provider_domain").notNull(),
  connectionKinds: jsonb("connection_kinds").$type<string[]>().notNull().default([]),
  ownership: text("ownership").notNull(),
  requiredScopes: jsonb("required_scopes").$type<string[]>().notNull().default([]),
  resourceSelection: text("resource_selection").notNull().default("none"),
});

export const capabilityMcpFacets = pgTable(
  "capability_mcp_facets",
  {
    facetId: uuid("facet_id")
      .primaryKey()
      .references(() => capabilityFacets.id, { onDelete: "cascade" }),
    serverId: text("server_id").notNull(),
    endpointUrl: text("endpoint_url").notNull(),
    transport: text("transport").notNull(),
    authKind: text("auth_kind").notNull(),
    integrationFacetId: uuid("integration_facet_id").references(
      () => capabilityIntegrationFacets.facetId,
      { onDelete: "restrict" },
    ),
    allowedTools: jsonb("allowed_tools").$type<string[]>().notNull().default([]),
  },
  (table) => ({
    server: index("capability_mcp_facets_server_idx").on(table.serverId),
  }),
);

export const capabilityApiFacets = pgTable("capability_api_facets", {
  facetId: uuid("facet_id")
    .primaryKey()
    .references(() => capabilityFacets.id, { onDelete: "cascade" }),
  protocol: text("protocol").notNull(),
  baseUrl: text("base_url").notNull(),
  specSourceUrl: text("spec_source_url"),
  authScheme: jsonb("auth_scheme").$type<Record<string, unknown>>().notNull().default({}),
  integrationFacetId: uuid("integration_facet_id").references(
    () => capabilityIntegrationFacets.facetId,
    { onDelete: "restrict" },
  ),
});

export const capabilitySkillFacets = pgTable(
  "capability_skill_facets",
  {
    facetId: uuid("facet_id")
      .primaryKey()
      .references(() => capabilityFacets.id, { onDelete: "cascade" }),
    capabilityId: text("capability_id").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    sourceUrl: text("source_url").notNull(),
    sourceCommit: text("source_commit").notNull(),
    sourcePath: text("source_path").notNull(),
    contentSha256: text("content_sha256").notNull(),
    fileCount: integer("file_count").notNull(),
    totalBytes: integer("total_bytes").notNull(),
    license: text("license"),
  },
  (table) => ({
    content: index("capability_skill_facets_content_idx").on(table.contentSha256),
  }),
);

export const capabilitySkillFiles = pgTable(
  "capability_skill_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    skillFacetId: uuid("skill_facet_id")
      .notNull()
      .references(() => capabilitySkillFacets.facetId, { onDelete: "cascade" }),
    path: text("path").notNull(),
    content: text("content").notNull(),
    byteSize: integer("byte_size").notNull(),
    contentSha256: text("content_sha256").notNull(),
  },
  (table) => ({
    skillPath: uniqueIndex("capability_skill_files_skill_path_idx").on(
      table.skillFacetId,
      table.path,
    ),
  }),
);

export const capabilityPluginInstallations = pgTable(
  "capability_plugin_installations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    pluginId: uuid("plugin_id")
      .notNull()
      .references(() => capabilityPlugins.id, { onDelete: "restrict" }),
    pluginVersionId: uuid("plugin_version_id").notNull(),
    status: text("status").notNull().default("active"),
    version: integer("version").notNull().default(1),
    installedBySubjectId: text("installed_by_subject_id").notNull(),
    installedAt: timestamp("installed_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pluginVersion: foreignKey({
      columns: [table.pluginId, table.pluginVersionId],
      foreignColumns: [capabilityPluginVersions.pluginId, capabilityPluginVersions.id],
      name: "capability_plugin_installations_plugin_version_fk",
    }).onDelete("restrict"),
    workspacePlugin: uniqueIndex("capability_plugin_installations_workspace_plugin_idx").on(
      table.workspaceId,
      table.pluginId,
    ),
    workspaceStatus: index("capability_plugin_installations_workspace_status_idx").on(
      table.workspaceId,
      table.status,
    ),
  }),
);

export const capabilityFacetInstallations = pgTable(
  "capability_facet_installations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    pluginInstallationId: uuid("plugin_installation_id")
      .notNull()
      .references(() => capabilityPluginInstallations.id, {
        onDelete: "cascade",
      }),
    facetId: uuid("facet_id")
      .notNull()
      .references(() => capabilityFacets.id, { onDelete: "restrict" }),
    connectionId: uuid("connection_id").references(() => connections.id, {
      onDelete: "restrict",
    }),
    status: text("status").notNull().default("active"),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    version: integer("version").notNull().default(1),
    attentionCode: text("attention_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    installationFacet: uniqueIndex("capability_facet_installations_installation_facet_idx").on(
      table.pluginInstallationId,
      table.facetId,
    ),
    workspaceStatus: index("capability_facet_installations_workspace_status_idx").on(
      table.workspaceId,
      table.status,
    ),
  }),
);

export const capabilityComponentOwners = pgTable(
  "capability_component_owners",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    facetInstallationId: uuid("facet_installation_id")
      .notNull()
      .references(() => capabilityFacetInstallations.id, {
        onDelete: "cascade",
      }),
    ownerKind: text("owner_kind").notNull(),
    ownerId: text("owner_id").notNull(),
    removable: boolean("removable").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    uniqueOwner: uniqueIndex("capability_component_owners_unique_idx").on(
      table.facetInstallationId,
      table.ownerKind,
      table.ownerId,
    ),
    workspaceOwner: index("capability_component_owners_workspace_owner_idx").on(
      table.workspaceId,
      table.ownerKind,
      table.ownerId,
    ),
  }),
);

export const integrationSpecRevisions = pgTable(
  "integration_spec_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    apiFacetId: uuid("api_facet_id")
      .notNull()
      .references(() => capabilityApiFacets.facetId, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    protocol: text("protocol").notNull(),
    sourceUrl: text("source_url"),
    specDigest: text("spec_digest").notNull(),
    spec: jsonb("spec").$type<Record<string, unknown>>().notNull(),
    status: text("status").notNull().default("active"),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    facetRevision: uniqueIndex("integration_spec_revisions_facet_revision_idx").on(
      table.apiFacetId,
      table.revision,
    ),
    facetDigest: uniqueIndex("integration_spec_revisions_facet_digest_idx").on(
      table.apiFacetId,
      table.specDigest,
    ),
  }),
);

export const integrationTools = pgTable(
  "integration_tools",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    facetId: uuid("facet_id")
      .notNull()
      .references(() => capabilityFacets.id, { onDelete: "cascade" }),
    toolKey: text("tool_key").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    inputSchema: jsonb("input_schema").$type<Record<string, unknown>>().notNull().default({}),
    outputSchema: jsonb("output_schema").$type<Record<string, unknown>>(),
    effect: text("effect").notNull().default("read"),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    facetTool: uniqueIndex("integration_tools_facet_tool_idx").on(table.facetId, table.toolKey),
  }),
);

export const integrationFacetDefinitions = pgTable(
  "integration_facet_definitions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    integrationFacetId: uuid("integration_facet_id")
      .notNull()
      .references(() => capabilityIntegrationFacets.facetId, {
        onDelete: "cascade",
      }),
    facetKey: text("facet_key").notNull(),
    kind: text("kind").notNull(),
    configSchema: jsonb("config_schema").$type<Record<string, unknown>>().notNull().default({}),
    capabilities: jsonb("capabilities").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    integrationFacet: uniqueIndex("integration_facet_definitions_integration_facet_idx").on(
      table.integrationFacetId,
      table.facetKey,
    ),
    integrationKind: index("integration_facet_definitions_integration_kind_idx").on(
      table.integrationFacetId,
      table.kind,
    ),
  }),
);

export const integrationFacetBindings = pgTable(
  "integration_facet_bindings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    facetDefinitionId: uuid("facet_definition_id")
      .notNull()
      .references(() => integrationFacetDefinitions.id, {
        onDelete: "restrict",
      }),
    integrationFacetInstallationId: uuid("integration_facet_installation_id")
      .notNull()
      .references(() => capabilityFacetInstallations.id, {
        onDelete: "cascade",
      }),
    bindingKey: text("binding_key").notNull(),
    displayName: text("display_name").notNull(),
    runtimeKey: text("runtime_key"),
    connectionId: uuid("connection_id").references(() => connections.id, {
      onDelete: "restrict",
    }),
    status: text("status").notNull().default("active"),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    cursor: jsonb("cursor").$type<Record<string, unknown>>().notNull().default({}),
    version: integer("version").notNull().default(1),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    lastErrorCode: text("last_error_code"),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    installationFacetKey: uniqueIndex("integration_facet_bindings_installation_facet_key_idx").on(
      table.workspaceId,
      table.integrationFacetInstallationId,
      table.facetDefinitionId,
      table.bindingKey,
    ),
    workspaceRuntime: uniqueIndex("integration_facet_bindings_workspace_runtime_idx")
      .on(table.workspaceId, table.runtimeKey)
      .where(sql`${table.runtimeKey} is not null`),
    workspaceStatus: index("integration_facet_bindings_workspace_status_idx").on(
      table.workspaceId,
      table.status,
    ),
  }),
);

export const integrationFacetBindingOwners = pgTable(
  "integration_facet_binding_owners",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    bindingId: uuid("binding_id")
      .notNull()
      .references(() => integrationFacetBindings.id, { onDelete: "cascade" }),
    ownerKind: text("owner_kind").notNull(),
    ownerId: text("owner_id").notNull(),
    removable: boolean("removable").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    uniqueOwner: uniqueIndex("integration_facet_binding_owners_unique_idx").on(
      table.bindingId,
      table.ownerKind,
      table.ownerId,
    ),
    workspaceOwner: index("integration_facet_binding_owners_workspace_owner_idx").on(
      table.workspaceId,
      table.ownerKind,
      table.ownerId,
    ),
  }),
);

export const capabilityOperations = pgTable(
  "capability_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    idempotencyKey: text("idempotency_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    kind: text("kind").notNull(),
    targetKind: text("target_kind").notNull(),
    targetId: text("target_id").notNull(),
    status: text("status").notNull().default("pending"),
    phase: text("phase").notNull().default("admitted"),
    version: integer("version").notNull().default(1),
    result: jsonb("result").$type<Record<string, unknown>>(),
    errorCode: text("error_code"),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => ({
    workspaceIdempotency: uniqueIndex("capability_operations_workspace_idempotency_idx").on(
      table.workspaceId,
      table.idempotencyKey,
    ),
    workspaceStatus: index("capability_operations_workspace_status_idx").on(
      table.workspaceId,
      table.status,
      table.updatedAt,
    ),
  }),
);
