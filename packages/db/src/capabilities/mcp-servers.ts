import type {
  CapabilityCatalogItem,
  McpServerConnectionRef,
  SessionMcpApprovalPolicy,
} from "@opengeni/contracts";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { effectiveCapabilityOwnerSql } from "../capability-components";
import {
  type Database,
  rawRows,
  withRlsContext,
  withWorkspaceRls,
  readInWorkspace,
} from "../database";
import { decryptEnvironmentValue } from "../environment-crypto";
import {
  type OrganizationConnectorRow,
  organizationConnectorLogin,
} from "../organization-connectors";
import {
  catalogExposureState,
  mapCapabilityCatalogItem,
  mcpServerIdForCapability,
  registryCapabilitySource,
} from "./catalog";
import {
  booleanConfig,
  connectionRefConfig,
  encryptedHeadersConfig,
  mcpConnectivityOk,
  positiveIntegerConfig,
  previousEndpointUrls,
  PREVIOUS_ENDPOINT_URLS_KEY,
  resolveMcpApprovalRecommendation,
  sessionMcpApprovalPolicyConfig,
  stringArrayConfig,
} from "./mcp-config";

export type EnabledMcpCapabilityServer = {
  capabilityId: string;
  id: string;
  name: string;
  /** The catalog item's category ("communication", "files"), naming the need it serves. */
  category?: string;
  url: string;
  /**
   * The connector's first address, once an admin has changed it in place.
   * Tool choices of a connector without a connection are keyed by it, so they
   * survive the change (`mcpServerApprovalConnectionId` in the runtime).
   */
  approvalIdentityUrl?: string;
  allowedTools?: string[];
  timeoutMs?: number;
  cacheToolsList?: boolean;
  requireApproval?: SessionMcpApprovalPolicy;
  approvalFloor?: SessionMcpApprovalPolicy;
  /**
   * Credential request headers stored encrypted at enable time
   * (AES-256-GCM under the workspace encryption key). Decrypted only at
   * the runtime boundary that builds the MCP client; never exposed by the
   * capability API surface.
   */
  headersEncrypted?: Record<string, string>;
  connectionRef?: McpServerConnectionRef;
};

/** Drizzle expands a bare JS array into a parameter list, never a text[]. */
function capabilityTextArray(values: readonly string[]) {
  return values.length === 0
    ? sql`ARRAY[]::text[]`
    : sql`ARRAY[${sql.join(
        values.map((value) => sql`${value}::text`),
        sql`, `,
      )}]::text[]`;
}

export async function listEnabledMcpCapabilityServers(
  db: Database,
  workspaceId: string,
  /**
   * Restrict the read to installations of these capabilities plus any catalog
   * item whose explicit `mcpServerId` mentions one of `serverIds`. Server ids
   * are computed below, so callers still filter the result by exact id.
   */
  only?: { capabilityIds: readonly string[]; serverIds: readonly string[] },
): Promise<EnabledMcpCapabilityServer[]> {
  return (await listEnabledMcpCapabilityRows(db, workspaceId, only)).flatMap(
    ({ item, installation }) => {
      const server = enabledMcpCapabilityServerFromRow(item, installation, "installation");
      return server ? [server] : [];
    },
  );
}

/**
 * A connector enabled in an origin workspace, as the definition its members'
 * own (subject-scoped) connections can carry into their Personal workspace.
 *
 * Never carries workspace-held credential headers: only the connection
 * reference, which the caller narrows to the person's own accounts. A curated
 * (global catalog) connector is projected from its catalog definition alone,
 * so the origin workspace's per-installation configuration is not copied; a
 * custom connector defined by the origin workspace keeps its enabled
 * definition. This is a read of `originWorkspaceId`'s enabled set, NOT an
 * authorization: the caller must already have established that the person
 * still holds authority in the origin workspace.
 */
export type OriginMcpCapabilityServer = Omit<EnabledMcpCapabilityServer, "headersEncrypted"> & {
  connectionRef: McpServerConnectionRef;
  /** `global`: a curated/registry catalog row; `workspace`: the origin's own definition. */
  catalogScope: "global" | "workspace";
};

export async function listOriginMcpCapabilityServersForPersonalExtension(
  db: Database,
  originWorkspaceId: string,
): Promise<OriginMcpCapabilityServer[]> {
  return (await listEnabledMcpCapabilityRows(db, originWorkspaceId)).flatMap(
    ({ item, installation }) => {
      const catalogScope = item.workspaceId === null ? "global" : "workspace";
      const server = enabledMcpCapabilityServerFromRow(
        item,
        installation,
        catalogScope === "global" ? "catalog" : "installation",
      );
      const connectionRef = server?.connectionRef;
      if (!server || !connectionRef || connectionRef.authoritySource === "host") return [];
      const { headersEncrypted: _workspaceHeaders, ...definition } = server;
      return [{ ...definition, connectionRef, catalogScope }];
    },
  );
}

type EnabledMcpCapabilityRow = {
  item: typeof schema.capabilityCatalogItems.$inferSelect;
  installation: typeof schema.capabilityInstallations.$inferSelect;
};

async function listEnabledMcpCapabilityRows(
  db: Database,
  workspaceId: string,
  only?: { capabilityIds: readonly string[]; serverIds: readonly string[] },
): Promise<EnabledMcpCapabilityRow[]> {
  if (only && only.capabilityIds.length === 0 && only.serverIds.length === 0) return [];
  return await readInWorkspace(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        item: schema.capabilityCatalogItems,
        installation: schema.capabilityInstallations,
      })
      .from(schema.capabilityInstallations)
      .innerJoin(
        schema.capabilityCatalogItems,
        and(
          or(
            eq(
              schema.capabilityInstallations.workspaceId,
              schema.capabilityCatalogItems.workspaceId,
            ),
            isNull(schema.capabilityCatalogItems.workspaceId),
          ),
          eq(schema.capabilityInstallations.capabilityId, schema.capabilityCatalogItems.id),
        ),
      )
      .where(
        and(
          eq(schema.capabilityInstallations.workspaceId, workspaceId),
          eq(schema.capabilityInstallations.kind, "mcp"),
          eq(schema.capabilityInstallations.status, "active"),
          eq(schema.capabilityCatalogItems.stale, false),
          only
            ? sql`(${schema.capabilityInstallations.capabilityId} = any(${capabilityTextArray(only.capabilityIds)})
                  or exists (
                    select 1 from unnest(${capabilityTextArray(only.serverIds)}) as target(id)
                    where strpos(coalesce(${schema.capabilityCatalogItems.metadata} ->> 'mcpServerId', ''), target.id) > 0
                  ))`
            : undefined,
          sql`(
              ${schema.capabilityInstallations.metadata} ->> 'facetInstallationId' is null
              or exists (
                select 1
                from ${schema.capabilityComponentOwners} owner
                where owner.facet_installation_id::text = ${schema.capabilityInstallations.metadata} ->> 'facetInstallationId'
                  and ${effectiveCapabilityOwnerSql(sql`owner.owner_kind`, sql`owner.owner_id`)}
              )
            )`,
        ),
      )
      .orderBy(asc(schema.capabilityCatalogItems.name));

    // A workspace-scoped catalog row and a global registry row can share the
    // same capability id; the join then matches one installation twice. Keep
    // one row per installation, preferring the workspace-scoped catalog row
    // (same precedence as getCapabilityCatalogItem).
    const preferredByInstallation = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      const existing = preferredByInstallation.get(row.installation.id);
      if (!existing || (existing.item.workspaceId === null && row.item.workspaceId !== null)) {
        preferredByInstallation.set(row.installation.id, row);
      }
    }
    const own = [...preferredByInstallation.values()];
    const organization = (await organizationConnectorCapabilityRows(scopedDb, workspaceId)).filter(
      ({ item }) => !only || capabilityRowMatchesOnly(item, only),
    );
    if (organization.length === 0) return own;
    return await inCatalogNameOrder(scopedDb, [...own, ...organization]);
  });
}

/** The same narrowing as the installation query's `only` filter, for an organization row. */
function capabilityRowMatchesOnly(
  item: EnabledMcpCapabilityRow["item"],
  only: { capabilityIds: readonly string[]; serverIds: readonly string[] },
): boolean {
  if (only.capabilityIds.includes(item.id)) return true;
  const explicit = typeof item.metadata.mcpServerId === "string" ? item.metadata.mcpServerId : "";
  return only.serverIds.some((id) => explicit.includes(id));
}

/**
 * Rows in the order the installation query gives (`order by name`, ties kept
 * as listed), so a connector the organization serves sits where the
 * workspace's own setup of it would. The database sorts, with its collation.
 */
async function inCatalogNameOrder(
  scopedDb: Database,
  rows: readonly EnabledMcpCapabilityRow[],
): Promise<EnabledMcpCapabilityRow[]> {
  const order = await rawRows<{ position: number }>(
    scopedDb,
    sql`select (entry.position - 1)::int as position
      from unnest(${capabilityTextArray(rows.map(({ item }) => item.name))}) with ordinality as entry(name, position)
      order by entry.name, entry.position`,
  );
  return order.map(({ position }) => rows[position]!);
}

/**
 * The organization's connectors that reach this workspace (row security
 * decides reach), as the rows a workspace installation of each would give:
 * the global catalog item for a catalog connector, or a definition of this
 * workspace's own for a custom server, so a custom server gets no catalog
 * approval floor, exactly like a workspace's custom server. Any installation
 * of the same capability in this workspace, on or off, wins: a turned-off
 * row is how a workspace turns the organization's connector off.
 */
async function organizationConnectorCapabilityRows(
  scopedDb: Database,
  workspaceId: string,
): Promise<EnabledMcpCapabilityRow[]> {
  const connectors = await scopedDb
    .select()
    .from(schema.organizationConnectors)
    .where(
      and(
        eq(schema.organizationConnectors.status, "active"),
        eq(schema.organizationConnectors.kind, "mcp"),
        sql`not exists (
          select 1 from ${schema.capabilityInstallations} installation
          where installation.workspace_id = ${workspaceId}::uuid
            and installation.capability_id = ${schema.organizationConnectors.capabilityId}
        )`,
      ),
    )
    .orderBy(asc(schema.organizationConnectors.capabilityId));
  if (connectors.length === 0) return [];
  const catalogIds = connectors
    .filter((connector) => connector.customDefinition === null)
    .map((connector) => connector.capabilityId);
  const catalogItems =
    catalogIds.length === 0
      ? []
      : await scopedDb
          .select()
          .from(schema.capabilityCatalogItems)
          .where(
            and(
              isNull(schema.capabilityCatalogItems.workspaceId),
              eq(schema.capabilityCatalogItems.kind, "mcp"),
              eq(schema.capabilityCatalogItems.stale, false),
              inArray(schema.capabilityCatalogItems.id, catalogIds),
            ),
          );
  const catalogItemById = new Map(catalogItems.map((item) => [item.id, item]));
  return connectors.flatMap((connector) => {
    const item = connector.customDefinition
      ? organizationCustomCatalogItem(connector, workspaceId)
      : catalogItemById.get(connector.capabilityId);
    if (!item) return [];
    return [
      {
        item,
        installation: {
          id: connector.id,
          accountId: connector.accountId,
          workspaceId,
          capabilityId: connector.capabilityId,
          kind: "mcp",
          status: "active",
          config: connector.config,
          metadata: connector.metadata,
          installedBySubjectId: null,
          enabledAt: connector.updatedAt,
          updatedAt: connector.updatedAt,
        },
      },
    ];
  });
}

/** A custom organization MCP server's definition; an API integration's has no MCP endpoint. */
function organizationMcpServerDefinition(
  definition: OrganizationConnectorRow["customDefinition"],
): {
  name: string;
  description?: string | null;
  endpointUrl: string;
  previousEndpointUrls?: string[];
} {
  if (!definition || "kind" in definition)
    return { name: definition?.name ?? "", description: null, endpointUrl: "" };
  return definition;
}

/** A custom organization server, defined for the reading workspace. */
function organizationCustomCatalogItem(
  connector: Pick<
    OrganizationConnectorRow,
    "capabilityId" | "accountId" | "customDefinition" | "config" | "createdAt" | "updatedAt"
  >,
  workspaceId: string | null,
): EnabledMcpCapabilityRow["item"] {
  const definition = organizationMcpServerDefinition(connector.customDefinition);
  const previousUrls = previousEndpointUrls(definition);
  return {
    id: connector.capabilityId,
    accountId: connector.accountId,
    workspaceId,
    kind: "mcp",
    source: "manual",
    name: definition.name,
    description: definition.description ?? null,
    category: "custom",
    tags: [],
    homepageUrl: null,
    endpointUrl: definition.endpointUrl,
    installUrl: null,
    authModel: null,
    providerDomain: null,
    surfaceType: null,
    transport: null,
    mcpUrl: null,
    authKind: ["each_person", "auto_connect"].includes(organizationConnectorLogin(connector.config))
      ? "oauth2"
      : null,
    credentialFacts: [],
    tier: null,
    provenance: null,
    logoAssetPath: null,
    importBatchId: null,
    stale: false,
    staleAt: null,
    metadata: previousUrls.length ? { [PREVIOUS_ENDPOINT_URLS_KEY]: previousUrls } : {},
    createdAt: connector.createdAt,
    updatedAt: connector.updatedAt,
  };
}

/**
 * The catalog item a custom organization server is listed as in
 * `workspaceId`, or as the organization defines it (`null`, for
 * administration and checks before it is saved).
 */
export function organizationConnectorCatalogItem(
  connector: Pick<
    OrganizationConnectorRow,
    "capabilityId" | "accountId" | "customDefinition" | "config" | "createdAt" | "updatedAt"
  >,
  workspaceId: string | null,
): CapabilityCatalogItem {
  return mapCapabilityCatalogItem(organizationCustomCatalogItem(connector, workspaceId), "trusted");
}

/**
 * Curated and registry catalog connectors (no workspace) trusted for
 * exposure, by id: the catalog an organization can add connectors from.
 */
export async function listTrustedGlobalMcpCatalogItems(
  db: Database,
  accountId: string,
  ids: readonly string[],
): Promise<CapabilityCatalogItem[]> {
  if (ids.length === 0) return [];
  const rows = await withRlsContext(db, { accountId, workspaceId: null }, async (scopedDb) =>
    scopedDb
      .select()
      .from(schema.capabilityCatalogItems)
      .where(
        and(
          isNull(schema.capabilityCatalogItems.workspaceId),
          eq(schema.capabilityCatalogItems.kind, "mcp"),
          eq(schema.capabilityCatalogItems.stale, false),
          inArray(schema.capabilityCatalogItems.id, [...ids]),
        ),
      ),
  );
  return rows.flatMap((row) =>
    catalogExposureState(row, null) === "trusted" ? [mapCapabilityCatalogItem(row, "trusted")] : [],
  );
}

/**
 * `definition: "installation"` is the workspace's own enabled server: catalog
 * defaults overlaid with the installation's configuration and stored
 * credentials. `"catalog"` projects the catalog definition alone (no
 * installation configuration, no stored headers) and keeps only the
 * installation's connection reference.
 */
function enabledMcpCapabilityServerFromRow(
  item: EnabledMcpCapabilityRow["item"],
  installation: EnabledMcpCapabilityRow["installation"],
  definition: "installation" | "catalog",
): EnabledMcpCapabilityServer | null {
  if (
    catalogExposureState(item, installation) === "blocked" ||
    !item.endpointUrl ||
    !mcpConnectivityOk(installation.metadata)
  ) {
    return null;
  }
  const headersEncrypted =
    definition === "installation"
      ? encryptedHeadersConfig(installation.config.headersEncrypted)
      : undefined;
  const connectionRef = connectionRefConfig(installation.config.connectionRef);
  if (item.authModel && !headersEncrypted && !connectionRef) {
    // Credential-gated MCPs are runnable only when either legacy static
    // credential headers or the connections broker ref were stored at enable
    // time.
    return null;
  }
  const metadata = item.metadata;
  const config: Record<string, unknown> = definition === "installation" ? installation.config : {};
  const allowedTools = stringArrayConfig(config.allowedTools ?? metadata.allowedTools);
  const timeoutMs = positiveIntegerConfig(config.timeoutMs ?? metadata.timeoutMs);
  const cacheToolsList = booleanConfig(config.cacheToolsList ?? metadata.cacheToolsList);
  const requireApproval = resolveMcpApprovalRecommendation(
    config.requireApproval,
    metadata.requireApproval,
  );
  // Only a server someone added can have moved; a registry row never says so.
  const identityUrl = item.workspaceId === null ? undefined : previousEndpointUrls(metadata)[0];
  return {
    capabilityId: item.id,
    id: mcpServerIdForCapability(item.id, metadata),
    name: item.name,
    ...(item.category ? { category: item.category } : {}),
    url: item.endpointUrl,
    ...(identityUrl && identityUrl !== item.endpointUrl
      ? { approvalIdentityUrl: identityUrl }
      : {}),
    ...(allowedTools ? { allowedTools } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(cacheToolsList !== undefined ? { cacheToolsList } : {}),
    ...(requireApproval !== undefined ? { requireApproval } : {}),
    ...(item.workspaceId === null
      ? { approvalFloor: sessionMcpApprovalPolicyConfig(metadata.requireApproval) ?? false }
      : {}),
    ...(headersEncrypted ? { headersEncrypted } : {}),
    ...(connectionRef ? { connectionRef } : {}),
  };
}

const ecmaScriptTrimCharacters =
  "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

const registryApiKeyContractValidSql = sql<boolean>`coalesce((
  jsonb_typeof(${schema.capabilityCatalogItems.metadata} -> 'authContract') = 'object'
  and jsonb_typeof(${schema.capabilityCatalogItems.metadata} -> 'authContract' -> 'headerName') = 'string'
  and (${schema.capabilityCatalogItems.metadata} -> 'authContract' ->> 'headerName')
    ~ ${"^[A-Za-z0-9!#$%&'*+.^_`|~-]+$"}
  and jsonb_typeof(${schema.capabilityCatalogItems.metadata} -> 'authContract' -> 'scheme') = 'string'
  and length(btrim(
    ${schema.capabilityCatalogItems.metadata} -> 'authContract' ->> 'scheme',
    ${ecmaScriptTrimCharacters}
  )) > 0
), false)`;

/**
 * Metadata-only projection of runnable capability MCP server ids. The query
 * deliberately computes credential-presence booleans in PostgreSQL and never
 * selects stored header ciphertext or connection-reference contents.
 */
export async function listEnabledMcpCapabilityServerIds(
  db: Database,
  workspaceId: string,
): Promise<string[]> {
  const rows = await withWorkspaceRls(
    db,
    workspaceId,
    async (scopedDb) =>
      await scopedDb
        .select({
          installationId: schema.capabilityInstallations.id,
          itemId: schema.capabilityCatalogItems.id,
          itemWorkspaceId: schema.capabilityCatalogItems.workspaceId,
          itemSource: schema.capabilityCatalogItems.source,
          itemAuthKind: schema.capabilityCatalogItems.authKind,
          itemAuthModel: schema.capabilityCatalogItems.authModel,
          itemMcpProbePresent: sql<boolean>`${schema.capabilityCatalogItems.metadata} ? 'mcpProbe'`,
          itemMcpProbeStatus: sql<
            string | null
          >`${schema.capabilityCatalogItems.metadata} -> 'mcpProbe' ->> 'status'`,
          itemRegistryApiKeyContractValid: registryApiKeyContractValidSql,
          itemMcpServerId: sql<
            string | null
          >`${schema.capabilityCatalogItems.metadata} ->> 'mcpServerId'`,
          endpointPresent: sql<boolean>`coalesce(length(${schema.capabilityCatalogItems.endpointUrl}), 0) > 0`,
          mcpConnectivityStatus: sql<
            string | null
          >`${schema.capabilityInstallations.metadata} -> 'mcpConnectivity' ->> 'status'`,
          hasEncryptedHeaders: sql<boolean>`exists (
            select 1
            from jsonb_each_text(
              case
                when jsonb_typeof(${schema.capabilityInstallations.config} -> 'headersEncrypted') = 'object'
                  then ${schema.capabilityInstallations.config} -> 'headersEncrypted'
                else '{}'::jsonb
              end
            ) header
            where length(header.value) > 0
          )`,
          hasConnectionRef: sql<boolean>`(
            jsonb_typeof(${schema.capabilityInstallations.config} -> 'connectionRef') = 'object'
            and jsonb_typeof(${schema.capabilityInstallations.config} -> 'connectionRef' -> 'providerDomain') = 'string'
            and length(${schema.capabilityInstallations.config} -> 'connectionRef' ->> 'providerDomain') > 0
          )`,
        })
        .from(schema.capabilityInstallations)
        .innerJoin(
          schema.capabilityCatalogItems,
          and(
            or(
              eq(
                schema.capabilityInstallations.workspaceId,
                schema.capabilityCatalogItems.workspaceId,
              ),
              isNull(schema.capabilityCatalogItems.workspaceId),
            ),
            eq(schema.capabilityInstallations.capabilityId, schema.capabilityCatalogItems.id),
          ),
        )
        .where(
          and(
            eq(schema.capabilityInstallations.workspaceId, workspaceId),
            eq(schema.capabilityInstallations.kind, "mcp"),
            eq(schema.capabilityInstallations.status, "active"),
            eq(schema.capabilityCatalogItems.stale, false),
            sql`(
              ${schema.capabilityInstallations.metadata} ->> 'facetInstallationId' is null
              or exists (
                select 1
                from ${schema.capabilityComponentOwners} owner
                where owner.facet_installation_id::text = ${schema.capabilityInstallations.metadata} ->> 'facetInstallationId'
                  and ${effectiveCapabilityOwnerSql(sql`owner.owner_kind`, sql`owner.owner_id`)}
              )
            )`,
          ),
        )
        .orderBy(asc(schema.capabilityCatalogItems.name)),
  );

  const preferredByInstallation = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const existing = preferredByInstallation.get(row.installationId);
    if (!existing || (existing.itemWorkspaceId === null && row.itemWorkspaceId !== null)) {
      preferredByInstallation.set(row.installationId, row);
    }
  }

  const own = [...preferredByInstallation.values()].flatMap(runnableMcpServerIdFromMetadata);
  const organization = (await organizationConnectorServerIdRows(db, workspaceId)).flatMap(
    runnableMcpServerIdFromMetadata,
  );
  return organization.length === 0 ? own : [...own, ...organization];
}

type McpServerIdMetadataRow = {
  itemId: string;
  itemSource: string;
  itemAuthKind: string | null;
  itemAuthModel: string | null;
  itemMcpProbePresent: boolean;
  itemMcpProbeStatus: string | null;
  itemRegistryApiKeyContractValid: boolean;
  itemMcpServerId: string | null;
  endpointPresent: boolean;
  mcpConnectivityStatus: string | null;
  hasEncryptedHeaders: boolean;
  hasConnectionRef: boolean;
};

function runnableMcpServerIdFromMetadata(row: McpServerIdMetadataRow): string[] {
  const metadata = row.itemMcpServerId !== null ? { mcpServerId: row.itemMcpServerId } : {};
  const trusted =
    row.itemSource !== registryCapabilitySource ||
    (row.itemMcpProbePresent &&
      row.itemMcpProbeStatus === "real" &&
      row.itemAuthKind !== null &&
      row.itemAuthKind !== "unknown" &&
      (row.itemAuthKind !== "api_key" || row.itemRegistryApiKeyContractValid));
  const connectivityOk =
    row.mcpConnectivityStatus === "ok" || row.mcpConnectivityStatus === "auth_deferred";
  const legacyActive =
    !trusted &&
    row.itemSource === registryCapabilitySource &&
    !row.itemMcpProbePresent &&
    row.itemAuthKind !== null &&
    row.itemAuthKind !== "unknown" &&
    connectivityOk &&
    (!row.itemAuthModel || row.hasEncryptedHeaders || row.hasConnectionRef);
  if (
    (!trusted && !legacyActive) ||
    !row.endpointPresent ||
    !connectivityOk ||
    (row.itemAuthModel && !row.hasEncryptedHeaders && !row.hasConnectionRef)
  ) {
    return [];
  }
  return [mcpServerIdForCapability(row.itemId, metadata)];
}

/**
 * `listEnabledMcpCapabilityServerIds` for the organization's connectors that
 * reach the workspace and that no installation here overrides: the same
 * credential-presence booleans, computed in PostgreSQL, never the stored
 * header ciphertext or connection reference.
 */
async function organizationConnectorServerIdRows(
  db: Database,
  workspaceId: string,
): Promise<McpServerIdMetadataRow[]> {
  const connector = schema.organizationConnectors;
  const rows = await withWorkspaceRls(
    db,
    workspaceId,
    async (scopedDb) =>
      await scopedDb
        .select({
          itemId: connector.capabilityId,
          custom: sql<boolean>`${connector.customDefinition} is not null`,
          customEndpointPresent: sql<boolean>`coalesce(length(${connector.customDefinition} ->> 'endpointUrl'), 0) > 0`,
          catalogItemPresent: sql<boolean>`${schema.capabilityCatalogItems.id} is not null`,
          itemSource: schema.capabilityCatalogItems.source,
          itemAuthKind: schema.capabilityCatalogItems.authKind,
          itemAuthModel: schema.capabilityCatalogItems.authModel,
          itemMcpProbePresent: sql<boolean>`coalesce(${schema.capabilityCatalogItems.metadata} ? 'mcpProbe', false)`,
          itemMcpProbeStatus: sql<
            string | null
          >`${schema.capabilityCatalogItems.metadata} -> 'mcpProbe' ->> 'status'`,
          itemRegistryApiKeyContractValid: registryApiKeyContractValidSql,
          itemMcpServerId: sql<
            string | null
          >`${schema.capabilityCatalogItems.metadata} ->> 'mcpServerId'`,
          catalogEndpointPresent: sql<boolean>`coalesce(length(${schema.capabilityCatalogItems.endpointUrl}), 0) > 0`,
          mcpConnectivityStatus: sql<
            string | null
          >`${connector.metadata} -> 'mcpConnectivity' ->> 'status'`,
          hasEncryptedHeaders: sql<boolean>`exists (
            select 1
            from jsonb_each_text(
              case
                when jsonb_typeof(${connector.config} -> 'headersEncrypted') = 'object'
                  then ${connector.config} -> 'headersEncrypted'
                else '{}'::jsonb
              end
            ) header
            where length(header.value) > 0
          )`,
          hasConnectionRef: sql<boolean>`(
            jsonb_typeof(${connector.config} -> 'connectionRef') = 'object'
            and jsonb_typeof(${connector.config} -> 'connectionRef' -> 'providerDomain') = 'string'
            and length(${connector.config} -> 'connectionRef' ->> 'providerDomain') > 0
          )`,
        })
        .from(connector)
        .leftJoin(
          schema.capabilityCatalogItems,
          and(
            isNull(connector.customDefinition),
            isNull(schema.capabilityCatalogItems.workspaceId),
            eq(schema.capabilityCatalogItems.kind, "mcp"),
            eq(schema.capabilityCatalogItems.stale, false),
            eq(schema.capabilityCatalogItems.id, connector.capabilityId),
          ),
        )
        .where(
          and(
            eq(connector.status, "active"),
            eq(connector.kind, "mcp"),
            sql`not exists (
              select 1 from ${schema.capabilityInstallations} installation
              where installation.workspace_id = ${workspaceId}::uuid
                and installation.capability_id = ${connector.capabilityId}
            )`,
          ),
        )
        .orderBy(asc(connector.capabilityId)),
  );
  return rows.flatMap((row) => {
    if (row.custom)
      // A custom organization server is defined like a workspace's own custom
      // server: a manual source with no catalog credential contract.
      return [
        {
          itemId: row.itemId,
          itemSource: "manual",
          itemAuthKind: null,
          itemAuthModel: null,
          itemMcpProbePresent: false,
          itemMcpProbeStatus: null,
          itemRegistryApiKeyContractValid: false,
          itemMcpServerId: null,
          endpointPresent: row.customEndpointPresent,
          mcpConnectivityStatus: row.mcpConnectivityStatus,
          hasEncryptedHeaders: row.hasEncryptedHeaders,
          hasConnectionRef: row.hasConnectionRef,
        },
      ];
    if (!row.catalogItemPresent || row.itemSource === null) return [];
    return [
      {
        itemId: row.itemId,
        itemSource: row.itemSource,
        itemAuthKind: row.itemAuthKind,
        itemAuthModel: row.itemAuthModel,
        itemMcpProbePresent: row.itemMcpProbePresent,
        itemMcpProbeStatus: row.itemMcpProbeStatus,
        itemRegistryApiKeyContractValid: row.itemRegistryApiKeyContractValid,
        itemMcpServerId: row.itemMcpServerId,
        endpointPresent: row.catalogEndpointPresent,
        mcpConnectivityStatus: row.mcpConnectivityStatus,
        hasEncryptedHeaders: row.hasEncryptedHeaders,
        hasConnectionRef: row.hasConnectionRef,
      },
    ];
  });
}

/**
 * Decrypts an enabled capability MCP's stored credential headers. Returns
 * null when the server has none, and "unavailable" when headers exist but
 * cannot be recovered (missing key or failed decryption) — in which case the
 * server must be skipped rather than connected without credentials.
 */
export function decryptedCapabilityHeaders(
  server: EnabledMcpCapabilityServer,
  encryptionKey: Uint8Array | null,
): Record<string, string> | null | "unavailable" {
  if (!server.headersEncrypted || Object.keys(server.headersEncrypted).length === 0) {
    return null;
  }
  if (!encryptionKey) {
    return "unavailable";
  }
  try {
    return Object.fromEntries(
      Object.entries(server.headersEncrypted).map(([name, value]) => [
        name,
        decryptEnvironmentValue(encryptionKey, value),
      ]),
    );
  } catch {
    return "unavailable";
  }
}

/**
 * Returns the encrypted credential-header map stored on a capability
 * installation, or null when none is stored. This is the only read path for
 * the ciphertext besides listEnabledMcpCapabilityServers; the generic
 * installation mapping projects it to header names.
 */
export async function getStoredCapabilityHeaderCiphertext(
  db: Database,
  workspaceId: string,
  capabilityId: string,
): Promise<Record<string, string> | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ config: schema.capabilityInstallations.config })
      .from(schema.capabilityInstallations)
      .where(
        and(
          eq(schema.capabilityInstallations.workspaceId, workspaceId),
          eq(schema.capabilityInstallations.capabilityId, capabilityId),
        ),
      )
      .limit(1);
    return row ? (encryptedHeadersConfig(row.config.headersEncrypted) ?? null) : null;
  });
}
