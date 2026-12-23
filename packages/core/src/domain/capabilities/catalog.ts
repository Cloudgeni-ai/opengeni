import {
  type Settings,
  findIntegrationsOauthClient,
  parseIntegrationsOauthClientsJson,
} from "@opengeni/config";
import type {
  CapabilityCatalogItem,
  CapabilityCatalogResponse,
  CapabilityInstallation,
} from "@opengeni/contracts";
import {
  type Database,
  type OrganizationConnectorRow,
  getCapabilityCatalogItem,
  isOrganizationConnectorOverride,
  isTransactionHandle,
  listCapabilityCatalogItems,
  listCapabilityInstallations,
  listConnectionsMetadata,
  listEnabledMcpCapabilityServers,
  listInstalledSkills,
  listOrganizationConnectorsReachingWorkspace,
  listSocialConnections,
  organizationConnectorCatalogItem,
  organizationConnectorLogin,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import {
  type NangoBackends,
  applyNangoBackendsToSettings,
  nangoBackendsFor,
} from "../nango-integrations";
import {
  type PersonalWorkspaceExtensionMcpServer,
  personalWorkspaceExtensionMcpServers,
} from "../personal-workspace-connectors";
import {
  builtInConnectorCatalogItems,
  configuredMcpCatalogItems,
  servedByNango,
  withoutNangoReplacedSocialItems,
} from "./built-in-items";
import { installationConnectionRef } from "./catalog-values";
import {
  codexAppsCatalogItem,
  isReservedCodexAppsCatalogItem,
  resolveCodexAppsDesignationForRun,
} from "./codex-apps";
import { applyCapabilityEnablement, applyCapabilityLifecycle } from "./enablement";
import {
  applyInstalledSkillEnablement,
  discoverCuratedSkillLibraryItems,
  installedSkillCatalogItem,
} from "./skill-items";

export async function buildCapabilityCatalog(input: {
  db: Database;
  workspaceId: string;
  settings: Settings;
  subjectId?: string | null;
  /** The workspace's organization, when the caller knows it (skips a lookup). */
  accountId?: string;
}): Promise<CapabilityCatalogResponse> {
  // The integration backend switch: config-only Nango integrations become
  // deployment connectors, and a Nango-served social provider's native card
  // is hidden, so one service is never listed twice.
  const nangoBackends = await nangoBackendsFor(input.db, input.settings);
  input = { ...input, settings: applyNangoBackendsToSettings(input.settings, nangoBackends) };
  // Scoped readers use savepoints and transaction-local actor settings. They
  // must not overlap on a caller's transaction: one reader can otherwise
  // restore another reader's subject instead of the enclosing caller's.
  // Independent pool reads keep their existing parallel execution.
  const serial = isTransactionHandle(input.db);
  const reads = [
    () => listCapabilityCatalogItems(input.db, input.workspaceId),
    () => listCapabilityInstallations(input.db, input.workspaceId),
    () => listSocialConnections(input.db, input.workspaceId, 500, input.subjectId),
    () => listConnectionsMetadata(input.db, input.workspaceId, null),
    () => discoverCuratedSkillLibraryItems(),
    () => listInstalledSkills(input.db, input.workspaceId),
    () =>
      input.settings.codexConnectedAppsEnabled
        ? resolveCodexAppsDesignationForRun(
            input.db,
            input.workspaceId,
            input.accountId ? { accountId: input.accountId } : {},
          )
        : Promise.resolve(null),
    () => listEnabledMcpCapabilityServers(input.db, input.workspaceId),
    () => listOrganizationConnectorsReachingWorkspace(input.db, input.workspaceId),
  ] as const;
  const [
    persistedItems,
    capabilityInstallations,
    socialConnections,
    workspaceConnections,
    curatedLibrarySkills,
    installedSkills,
    codexAppsDesignation,
    runnableMcpServers,
    organizationConnectors,
  ] = serial
    ? ([
        await reads[0](),
        await reads[1](),
        await reads[2](),
        await reads[3](),
        await reads[4](),
        await reads[5](),
        await reads[6](),
        await reads[7](),
        await reads[8](),
      ] as const)
    : await Promise.all([
        reads[0](),
        reads[1](),
        reads[2](),
        reads[3](),
        reads[4](),
        reads[5](),
        reads[6](),
        reads[7](),
        reads[8](),
      ]);
  const runnableCapabilityIds = new Set(runnableMcpServers.map((server) => server.capabilityId));
  const operatorOAuthClientConfigured = operatorOAuthClientResolver(input.settings);
  const catalogInstallations = capabilityInstallations.filter(
    (installation) => installation.kind === "mcp",
  );
  const capabilityInstallationById = new Map(
    catalogInstallations.map((installation) => [installation.capabilityId, installation]),
  );
  const installedSkillById = new Map(
    installedSkills
      .filter((skill) => skill.owners.some((owner) => owner.kind === "direct"))
      .map((skill) => [skill.capabilityId, skill]),
  );
  const builtIns = [
    ...configuredMcpCatalogItems(input.settings, nangoBackends),
    ...withoutNangoReplacedSocialItems(
      builtInConnectorCatalogItems({
        settings: input.settings,
        socialConnections,
        workspaceConnections,
      }),
      nangoBackends,
    ),
    ...curatedLibrarySkills.filter((item) => installedSkillById.has(item.id)),
    ...installedSkills
      .filter(
        (skill) =>
          skill.source !== "library" && skill.owners.some((owner) => owner.kind === "direct"),
      )
      .map(installedSkillCatalogItem),
  ];
  const codexApps = input.settings.codexConnectedAppsEnabled
    ? codexAppsCatalogItem(codexAppsDesignation !== null)
    : null;
  const mergedItems = dedupeCatalogItems([
    ...builtIns,
    ...persistedItems.filter(
      (item) =>
        item.kind !== "skill" &&
        item.kind !== "api" &&
        item.kind !== "plugin" &&
        !isReservedCodexAppsCatalogItem(item),
    ),
    // Keep the reserved, server-derived item authoritative over any stale
    // legacy catalog row with the same id.
    ...(codexApps ? [codexApps] : []),
  ]);
  const requirementsByHost = oauthClientRequirementsByHost(mergedItems);
  const ownItems = mergedItems.map((item) => {
    const projected =
      item.kind === "skill"
        ? applyInstalledSkillEnablement(item, installedSkillById.get(item.id))
        : applyCapabilityEnablement(item, capabilityInstallationById.get(item.id));
    // An installed connector can become unrunnable after a lifecycle or
    // ownership change. Use the execution registry rather than presenting
    // its stale catalog definition as a selectable tool.
    const runtimeProjected =
      projected.kind === "mcp" &&
      projected.enabled &&
      projected.source !== "configured" &&
      projected.source !== "built_in" &&
      !runnableCapabilityIds.has(projected.id)
        ? {
            ...projected,
            runtime: {
              ...projected.runtime,
              available: false,
              notes: "This installed connection is unavailable. Review its connection settings.",
            },
          }
        : projected;
    return applyCapabilityLifecycle(
      applyConnectorSetupGates(
        runtimeProjected,
        input.settings,
        operatorOAuthClientConfigured,
        nangoBackends,
        requirementsByHost,
      ),
    );
  });
  const items = withOrganizationConnectorItems(ownItems, {
    connectors: organizationConnectors,
    installations: capabilityInstallationById,
    runnableCapabilityIds,
    workspaceId: input.workspaceId,
  }).sort(compareCatalogItems);
  // A Personal workspace also shows the connectors its owner's "Only me"
  // connections carry in from the organization's other workspaces.
  const carried = input.subjectId
    ? await personalWorkspaceExtensionMcpServers(input.db, {
        workspaceId: input.workspaceId,
        subjectId: input.subjectId,
        accountId: input.accountId,
        ownServers: [...input.settings.mcpServers, ...runnableMcpServers],
        // Listed even when the owner's account stopped working, so its
        // connector keeps showing that it needs reconnecting.
        includeLapsed: true,
      })
    : [];
  return {
    items: carried.length
      ? (await withPersonalWorkspaceCarriedItems(input.db, items, carried)).sort(
          compareCatalogItems,
        )
      : items,
    installations: catalogInstallations,
  };
}

/**
 * Organization connectors that reach this workspace (OR-11), listed once and
 * marked as the organization's (`lifecycle.managedBy: "organization"`,
 * `metadata.organizationConnector`). The workspace's own installation of the
 * same connector wins and is listed as usual, except a turned-off override,
 * which shows the organization's connector as off here. Workspace managers
 * can turn it off here (`disconnect`) and back on (`connect`); nobody edits
 * it here. With "each person signs in", people connect their own account
 * through its subject-scoped `connectionRef`, as for a workspace connector.
 */
function withOrganizationConnectorItems(
  items: CapabilityCatalogItem[],
  input: {
    connectors: readonly OrganizationConnectorRow[];
    installations: ReadonlyMap<string, CapabilityInstallation>;
    runnableCapabilityIds: ReadonlySet<string>;
    workspaceId: string;
  },
): CapabilityCatalogItem[] {
  if (input.connectors.length === 0) return items;
  const result = [...items];
  for (const connector of input.connectors) {
    const installation = input.installations.get(connector.capabilityId);
    const turnedOff = !!installation && isOrganizationConnectorOverride(installation);
    if (installation && !turnedOff) continue;
    const index = result.findIndex((item) => item.id === connector.capabilityId);
    const base = connector.customDefinition
      ? organizationConnectorCatalogItem(connector, input.workspaceId)
      : index >= 0
        ? result[index]!
        : null;
    if (!base || base.kind !== "mcp") continue;
    const login = organizationConnectorLogin(connector.config);
    const metadata = {
      ...base.metadata,
      organizationConnector: {
        id: connector.id,
        generation: connector.generation,
        login,
        source: connector.customDefinition ? "custom" : "catalog",
      },
    };
    const ready = !turnedOff && input.runnableCapabilityIds.has(connector.capabilityId);
    const connectionRef = ready ? installationConnectionRef(connector.config) : null;
    const detail = turnedOff
      ? "From your organization. Turned off in this workspace."
      : ready
        ? login === "auto_connect"
          ? "From your organization. Connects you automatically the first time you use it."
          : "From your organization"
        : "Your organization's setup of this connector is unavailable. Ask an organization admin to review it.";
    const projected: CapabilityCatalogItem = {
      ...base,
      authKind: base.authKind ?? (connectionRef?.kind === "oauth2" ? "oauth2" : null),
      enabled: ready,
      enabledReason: ready ? detail : null,
      connectionRef,
      runtime:
        ready || turnedOff ? base.runtime : { ...base.runtime, available: false, notes: detail },
      lifecycle: turnedOff
        ? { status: "available", readiness: "setup_required", detail, managedBy: "organization" }
        : ready
          ? { status: "ready", readiness: "ready", detail, managedBy: "organization" }
          : { status: "unavailable", readiness: "unavailable", detail, managedBy: "organization" },
      actions: turnedOff ? ["connect", "inspect"] : ["disconnect", "inspect"],
      metadata,
    };
    if (index >= 0) result[index] = projected;
    else result.push(projected);
  }
  return result;
}

/**
 * Carried connectors are enabled here but managed where their connection was
 * made: they are labelled with that workspace and offer only inspection, since
 * this workspace has no installation to configure or disconnect.
 */
async function withPersonalWorkspaceCarriedItems(
  db: Database,
  items: CapabilityCatalogItem[],
  carried: readonly PersonalWorkspaceExtensionMcpServer[],
): Promise<CapabilityCatalogItem[]> {
  const result = [...items];
  for (const server of carried) {
    const index = result.findIndex((item) => item.id === server.capabilityId);
    if (index >= 0 && result[index]!.enabled) continue;
    const item =
      index >= 0
        ? result[index]!
        : await getCapabilityCatalogItem(
            db,
            server.personalExtension.originWorkspaceId,
            server.capabilityId,
          );
    if (!item || item.kind !== "mcp") continue;
    const origin = server.personalExtension;
    // Listed so it shows as needing reconnecting, but not runnable: nothing
    // selects it by default or offers it as ready until it is reconnected.
    const lapsed = server.lapsedConnection !== undefined;
    const detail = lapsed
      ? `From ${origin.originWorkspaceName}. Reconnect your account to use it.`
      : `From ${origin.originWorkspaceName}`;
    const projected: CapabilityCatalogItem = {
      ...item,
      enabled: true,
      enabledReason: detail,
      connectionRef: {
        providerDomain: server.connectionRef.providerDomain,
        kind: server.connectionRef.kind ?? "oauth2",
        subjectScope: "subject",
      },
      runtime: lapsed
        ? { ...item.runtime, available: false, mcpServerId: server.id, notes: detail }
        : { ...item.runtime, available: true, mcpServerId: server.id },
      lifecycle: lapsed
        ? { status: "installed", readiness: "attention", detail, managedBy: "workspace" }
        : { status: "ready", readiness: "ready", detail, managedBy: "workspace" },
      actions: ["inspect"],
      metadata: {
        ...item.metadata,
        personalExtension: {
          originWorkspaceId: origin.originWorkspaceId,
          originWorkspaceName: origin.originWorkspaceName,
        },
      },
    };
    if (index >= 0) result[index] = projected;
    else result.push(projected);
  }
  return result;
}

/**
 * `metadata.oauthClientRequirement` is stamped by the catalog import from
 * `data/catalog/oauth-client-requirements.json` for providers that refuse
 * OAuth self-registration. Whether the row can connect here is a deployment
 * fact, so the catalog projects it rather than every surface guessing. The
 * matcher is the one the OAuth start uses to find an operator client.
 */
function operatorOAuthClientResolver(settings: Settings): (issuer: string) => boolean {
  let configured: ReturnType<typeof parseIntegrationsOauthClientsJson> = {};
  try {
    configured = parseIntegrationsOauthClientsJson(settings.integrationsOauthClientsJson);
  } catch {
    // Startup validates this setting; a malformed value can configure nothing.
  }
  return (issuer) =>
    (issuer !== "https://accounts.google.com" || settings.googleConnectorSetupEnabled) &&
    findIntegrationsOauthClient(configured, [issuer]) !== null;
}

/**
 * Whether this deployment can start a new connection to the item: its
 * operator OAuth client and Google setup gates. A Google connector Nango
 * serves signs in through Nango's own app, so neither gate applies to it.
 */
export function applyConnectorSetupGates(
  item: CapabilityCatalogItem,
  settings: Settings,
  operatorOAuthClientConfigured: (issuer: string) => boolean,
  nangoBackends: NangoBackends,
  requirementsByHost?: ReadonlyMap<string, string>,
): CapabilityCatalogItem {
  if (servedByNango(item, nangoBackends)) return item;
  return applyGoogleConnectorSetupAvailability(
    applyOperatorOAuthClientRequirement(item, operatorOAuthClientConfigured, requirementsByHost),
    settings,
  );
}

export function applyGoogleConnectorSetupAvailability(
  item: CapabilityCatalogItem,
  settings: Settings,
): CapabilityCatalogItem {
  const url = item.mcpUrl ?? item.endpointUrl;
  const drive = url === "https://drivemcp.googleapis.com/mcp/v1";
  const gmail = url === "https://gmailmcp.googleapis.com/mcp/v1";
  const calendar = url === "https://calendarmcp.googleapis.com/mcp/v1";
  if (
    item.kind !== "mcp" ||
    (!drive && !gmail && !calendar) ||
    (settings.googleConnectorSetupEnabled &&
      (!drive || settings.googleDriveMcpEnabled) &&
      (!calendar || settings.googleCalendarEnabled))
  )
    return item;
  return {
    ...item,
    runtime: {
      ...item.runtime,
      operatorOAuthClient: { configured: false },
      notes:
        "New connections are unavailable until Google data-access verification and provider setup are complete.",
    },
  };
}

function oauthClientRequirementIssuer(item: CapabilityCatalogItem): string | null {
  const requirement = item.metadata.oauthClientRequirement;
  const issuer =
    requirement && typeof requirement === "object" && !Array.isArray(requirement)
      ? (requirement as Record<string, unknown>).issuer
      : undefined;
  return typeof issuer === "string" && issuer ? issuer : null;
}

function mcpHost(item: Pick<CapabilityCatalogItem, "mcpUrl" | "endpointUrl">): string | null {
  const url = item.mcpUrl ?? item.endpointUrl;
  if (!url) return null;
  try {
    return new URL(url).host.toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * The issuer each MCP host's catalog row records an operator-client
 * requirement for. The requirement is a fact about the provider's
 * authorization server, not about one URL: the same provider is often listed
 * again under another path (a plugin's bundled server, a registry duplicate),
 * and those rows refuse self-registration just the same.
 */
export function oauthClientRequirementsByHost(
  items: readonly CapabilityCatalogItem[],
): ReadonlyMap<string, string> {
  const byHost = new Map<string, string>();
  for (const item of items) {
    if (item.kind !== "mcp") continue;
    const issuer = oauthClientRequirementIssuer(item);
    const host = issuer ? mcpHost(item) : null;
    if (issuer && host && !byHost.has(host)) byHost.set(host, issuer);
  }
  return byHost;
}

export function applyOperatorOAuthClientRequirement(
  item: CapabilityCatalogItem,
  configured: (issuer: string) => boolean,
  requirementsByHost?: ReadonlyMap<string, string>,
): CapabilityCatalogItem {
  if (item.kind !== "mcp") return item;
  const host = mcpHost(item);
  const issuer =
    oauthClientRequirementIssuer(item) ?? (host ? requirementsByHost?.get(host) : undefined);
  if (!issuer) return item;
  const isConfigured = configured(issuer);
  // An installed row keeps its own status note; the setup note is for rows
  // that are not on yet.
  if (isConfigured || item.enabled) {
    return {
      ...item,
      runtime: { ...item.runtime, operatorOAuthClient: { configured: isConfigured } },
    };
  }
  return {
    ...item,
    runtime: {
      ...item.runtime,
      operatorOAuthClient: { configured: false },
      notes:
        "New connections are unavailable until this deployment registers an OAuth client with the provider.",
    },
  };
}

export async function requireCatalogItem(
  db: Database,
  workspaceId: string,
  settings: Settings,
  capabilityId: string,
): Promise<CapabilityCatalogItem> {
  const catalog = await buildCapabilityCatalog({ db, workspaceId, settings });
  const item =
    catalog.items.find((candidate) => candidate.id === capabilityId) ??
    (await getCapabilityCatalogItem(db, workspaceId, capabilityId));
  if (!item) {
    throw new HTTPException(404, { message: "capability not found" });
  }
  return item;
}

function dedupeCatalogItems(items: CapabilityCatalogItem[]): CapabilityCatalogItem[] {
  const byId = new Map<string, CapabilityCatalogItem>();
  for (const item of items) {
    // Curated library entries are runtime-managed and must not be replaced by
    // stale/manual rows with the same reserved skill id. Other catalog sources
    // retain the historical last-write-wins behavior below.
    if (item.kind === "skill" && item.source === "library" && byId.has(item.id)) {
      byId.set(item.id, item);
      continue;
    }
    const existing = byId.get(item.id);
    if (existing?.kind === "skill" && existing.source === "library") {
      continue;
    }
    byId.set(item.id, item);
  }
  return [...byId.values()];
}

function compareCatalogItems(a: CapabilityCatalogItem, b: CapabilityCatalogItem): number {
  return `${a.kind}:${a.category}:${a.name}`.localeCompare(`${b.kind}:${b.category}:${b.name}`);
}
