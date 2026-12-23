import { registrableHostDomain } from "@opengeni/capabilities";
import { CODEX_APPS_MCP_SERVER_ID } from "@opengeni/codex";
import { type Settings, parseSocialOauthClientsJson } from "@opengeni/config";
import {
  CapabilityCatalogItem,
  type ConnectionMetadata,
  type EffectiveNangoIntegration,
  FIKEN_PROVIDER_DOMAIN,
  FIRST_PARTY_MCP_TOOL_NAMES,
  NANGO_REPLACEABLE_NATIVE_SOCIAL_PROVIDERS,
  type SocialConnection,
  nangoToolsMcpUrl,
  nativeNangoIntegrationForMcpUrl,
} from "@opengeni/contracts";
import { isFikenConnection, preferredFikenConnection } from "../fiken";
import { type NangoBackends, nangoReplacedSocialProviders } from "../nango-integrations";
import {
  isOnePasswordConnection,
  onePasswordConnectionMetadata,
} from "../vaults/provider-registry";
import { installationConnectionRef, uniqueTags } from "./catalog-values";
import { excelAddin, excelAddinCatalogItem } from "./user-setup";

const firstPartyMcpServerIds = new Set(["opengeni", "files", "docs"]);

export function configuredMcpCatalogItems(
  settings: Settings,
  nangoBackends: NangoBackends = new Map(),
): CapabilityCatalogItem[] {
  const nangoByServerUrl = new Map(
    [...nangoBackends.values()]
      .filter((integration) => !integration.native)
      .map((integration) => [nangoToolsMcpUrl(integration.integrationKey), integration] as const),
  );
  return (
    settings.mcpServers
      // Opengeni, Files, and Document Search are native runtime surfaces. They
      // remain available to sessions through configuration, but are not things a
      // user installs, connects, or enables in the Capabilities control center.
      .filter(
        (server) =>
          server.id !== CODEX_APPS_MCP_SERVER_ID && !firstPartyMcpServerIds.has(server.id),
      )
      .map((server) =>
        nangoConfiguredCatalogItem(
          CapabilityCatalogItem.parse({
            id: `mcp:${server.id}`,
            kind: "mcp",
            source: "configured",
            name: server.name ?? server.id,
            description: null,
            category: "configured",
            tags: ["mcp", ...(server.allowedTools?.length ? ["limited-tools"] : [])],
            endpointUrl: server.url,
            authKind:
              server.connectionRef?.authoritySource !== "host" &&
              server.connectionRef?.kind === "oauth2"
                ? "oauth2"
                : null,
            // Deployment-managed personal selectors need the same account picker
            // as installed connectors. Fixed bindings remain server-resolved.
            connectionRef:
              server.connectionRef?.subjectScope === "subject" && !server.connectionRef.connectionId
                ? installationConnectionRef({ connectionRef: server.connectionRef })
                : null,
            tools: [{ kind: "mcp", id: server.id }],
            runtime: {
              available: true,
              mcpServerId: server.id,
              transport: "streamable-http",
              notes: "Managed by this Opengeni deployment through OPENGENI_MCP_SERVERS.",
            },
            metadata: {
              mcpServerId: server.id,
              allowedTools: server.allowedTools ?? [],
              cacheToolsList: server.cacheToolsList,
            },
          }),
          nangoByServerUrl.get(server.url),
        ),
      )
  );
}

/**
 * A config-only Nango integration's catalog entry: its operator definition
 * names it, and its sign-in is the Nango Connect card of the ordinary flow.
 */
function nangoConfiguredCatalogItem(
  item: CapabilityCatalogItem,
  integration: EffectiveNangoIntegration | undefined,
): CapabilityCatalogItem {
  if (!integration) return item;
  const definition = integration.definition;
  const serviceDomain = nangoServiceDomain(integration);
  return CapabilityCatalogItem.parse({
    ...item,
    name: definition.displayName ?? item.name,
    description: definition.description ?? null,
    category: "integrations",
    tags: uniqueTags(["mcp", "nango", integration.integrationKey]),
    mcpUrl: item.endpointUrl,
    providerDomain: integration.providerDomain,
    authKind: "oauth2",
    runtime: {
      ...item.runtime,
      notes: "Signs in through Nango; tools run through this deployment's Nango integration.",
    },
    metadata: {
      ...item.metadata,
      integrationBackend: "nango",
      nangoIntegrationKey: integration.integrationKey,
      personalOnly: true,
      ...(serviceDomain ? { serviceDomain } : {}),
      ...(definition.logoUrl ? { logoUrl: definition.logoUrl } : {}),
    },
  });
}

/**
 * The provider domain of the service a config-only Nango integration
 * connects, so a registry entry for that service is known to duplicate it:
 * the native connector's domain when Nango replaces one (X), else the domain
 * of the read-only call that names the connected account when that call goes
 * to the domain itself or its api. host; null otherwise.
 */
function nangoServiceDomain(integration: EffectiveNangoIntegration): string | null {
  const replaced = NANGO_REPLACEABLE_NATIVE_SOCIAL_PROVIDERS[integration.integrationKey];
  const social = SOCIAL_PROVIDER_INTEGRATIONS.find(
    (definition) => definition.provider === replaced,
  );
  if (social) return social.providerDomain;
  const identityUrl = integration.definition.accountIdentity?.url;
  if (!identityUrl) return null;
  try {
    const host = new URL(identityUrl).hostname.toLowerCase();
    const domain = registrableHostDomain(host);
    // Only a host that is the service's own domain, or its api. host, names
    // the service: shared API hosts (graph.microsoft.com, www.googleapis.com)
    // serve many unrelated products under one domain.
    return domain && (host === domain || host === `api.${domain}`) ? domain : null;
  } catch {
    return null;
  }
}

/** Whether Nango serves this reviewed Google connector here (docs/nango.md). */
export function servedByNango(item: CapabilityCatalogItem, nangoBackends: NangoBackends): boolean {
  if (item.kind !== "mcp") return false;
  const native = nativeNangoIntegrationForMcpUrl(item.mcpUrl ?? item.endpointUrl);
  return !!native && nangoBackends.has(native.integrationKey);
}

export function withoutNangoReplacedSocialItems(
  items: CapabilityCatalogItem[],
  nangoBackends: NangoBackends,
): CapabilityCatalogItem[] {
  const hidden = nangoReplacedSocialProviders(nangoBackends);
  if (hidden.size === 0) return items;
  return items.filter(
    (item) =>
      !(
        item.metadata.providerAdapter === "social" &&
        typeof item.metadata.provider === "string" &&
        hidden.has(item.metadata.provider)
      ),
  );
}

type SocialProviderIntegrationDefinition = {
  provider: "x" | "reddit";
  name: string;
  description: string;
  providerDomain: string;
  homepageUrl: string;
  tags: string[];
};

const SOCIAL_PROVIDER_INTEGRATIONS: readonly SocialProviderIntegrationDefinition[] = [
  {
    provider: "x",
    name: "X",
    description:
      "Connect one or more X accounts for live search, mentions, thread context, post sync, and permission-controlled replies.",
    providerDomain: "x.com",
    homepageUrl: "https://x.com",
    tags: ["api", "x", "twitter", "social", "marketing"],
  },
  {
    provider: "reddit",
    name: "Reddit",
    description:
      "Connect one or more Reddit accounts for search, mentions, thread context, account sync, and permission-controlled replies.",
    providerDomain: "reddit.com",
    homepageUrl: "https://www.reddit.com",
    tags: ["api", "reddit", "social", "community", "marketing"],
  },
];

const SOCIAL_PROVIDER_TOOL_NAMES = {
  x: [
    "x_accounts_list",
    "x_search_live",
    "x_mentions_live",
    "x_thread_fetch",
    "x_posts_sync",
    "x_post_reply",
  ],
  reddit: [
    "reddit_accounts_list",
    "reddit_search_live",
    "reddit_mentions_live",
    "reddit_thread_fetch",
    "reddit_posts_sync",
    "reddit_post_reply",
  ],
} as const;

/**
 * Opengeni's own connector rows. No registry import supplies them, so each
 * needs a mark bundled with the shared UI (see capability-logo-source); a
 * test fails when one is added without it. Codex Apps is the other built-in
 * connector (codexAppsCatalogItem); deployment-configured MCP servers are the
 * operator's own and carry no known brand.
 */
export function builtInConnectorCatalogItems(input: {
  settings: Parameters<typeof excelAddin>[0] & { socialOauthClientsJson?: string | undefined };
  socialConnections: SocialConnection[];
  workspaceConnections: ConnectionMetadata[];
}): CapabilityCatalogItem[] {
  return [
    ...providerIntegrationCatalogItems(
      input.socialConnections,
      socialOAuthClientConfigured(input.settings),
    ),
    fikenCatalogItem(input.workspaceConnections.filter(isFikenConnection)),
    onePasswordCatalogItem(input.workspaceConnections.filter(isOnePasswordConnection)),
    excelAddinCatalogItem(excelAddin(input.settings)),
  ];
}

/**
 * The first-party Fiken accounting connector tile. Enablement is derived from
 * the workspace-shared verified Fiken connection (either lane), mirroring how
 * the social provider tiles derive theirs from social connections.
 */
function fikenCatalogItem(fikenConnections: ConnectionMetadata[]): CapabilityCatalogItem {
  const fikenConnection = preferredFikenConnection(fikenConnections);
  const fikenEnabled =
    fikenConnection?.status === "active" || fikenConnection?.status === "needs_reauth";
  return CapabilityCatalogItem.parse({
    id: "api:fiken",
    kind: "api",
    source: "built_in",
    name: "Fiken",
    description:
      "Connect Fiken accounting for contacts, products, invoices, invoice drafts, purchases, sales, and bank accounts.",
    category: "finance",
    tags: ["api", "fiken", "accounting", "invoicing", "norway"],
    homepageUrl: "https://fiken.no",
    authModel: "personal_api_token",
    providerDomain: FIKEN_PROVIDER_DOMAIN,
    surfaceType: "first_party_fiken",
    authKind: "api_key",
    tools: [{ kind: "mcp", id: "opengeni" }],
    runtime: {
      available: true,
      mcpServerId: "opengeni",
      notes: "Fiken access is provided through Opengeni's first-party fiken tools.",
    },
    enabled: fikenEnabled,
    enabledReason: fikenEnabled
      ? fikenConnection.status === "active"
        ? "workspace Fiken connection active"
        : "workspace Fiken connection needs reconnection"
      : null,
    metadata: {
      connectorMode: "first_party_fiken",
      ownership: "workspace",
      connectionStatus: fikenConnection?.status ?? null,
      // Derived from the contracts catalog so a new fiken_* tool cannot be
      // registered without also appearing on the capability tile.
      firstPartyMcpTools: FIRST_PARTY_MCP_TOOL_NAMES.filter((name) => name.startsWith("fiken_")),
    },
  });
}

/**
 * The 1Password tile (design §10.9). Connecting a service account happens in
 * Settings > Secrets (`POST /connections/1password/install`); its vaults are
 * then reached through secret references and the secrets tools, not MCP.
 * Enabled while a workspace-shared 1Password connection is active.
 */
function onePasswordCatalogItem(connections: ConnectionMetadata[]): CapabilityCatalogItem {
  const active = connections.filter((connection) => connection.status === "active");
  const enabled = active.length > 0;
  return CapabilityCatalogItem.parse({
    id: "api:1password",
    kind: "api",
    source: "built_in",
    name: "1Password",
    description:
      "Connect a 1Password service account so its vaults appear as read-only or read-write secret vaults.",
    category: "security",
    tags: ["api", "1password", "password-manager", "secrets", "vaults"],
    homepageUrl: "https://1password.com",
    authModel: "service_account_token",
    providerDomain: "1password.com",
    surfaceType: "first_party_onepassword",
    authKind: "api_key",
    tools: [],
    runtime: {
      available: true,
      notes: "1Password vaults are used through secret references and the secrets tools.",
    },
    enabled,
    enabledReason: enabled
      ? `${active.length === 1 ? "1Password connection" : `${active.length} 1Password connections`} active`
      : null,
    metadata: {
      connectorMode: "first_party_onepassword",
      connectionCount: connections.length,
      planTiers: [
        ...new Set(
          connections.map(
            (connection) => onePasswordConnectionMetadata(connection.metadata)?.planTier,
          ),
        ),
      ].filter(Boolean),
    },
  });
}

/**
 * X and Reddit connect through Opengeni's own OAuth client, which the operator
 * registers in `OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON`. Without it the OAuth
 * start fails with 503, so the catalog says so instead of offering a Connect.
 */
function socialOAuthClientConfigured(settings: {
  socialOauthClientsJson?: string | undefined;
}): (provider: SocialProviderIntegrationDefinition["provider"]) => boolean {
  let configured: ReturnType<typeof parseSocialOauthClientsJson> = {};
  try {
    configured = parseSocialOauthClientsJson(settings.socialOauthClientsJson);
  } catch {
    // Startup validates this setting; a malformed value can configure nothing.
  }
  return (provider) => configured[provider] !== undefined;
}

function providerIntegrationCatalogItems(
  socialConnections: SocialConnection[],
  oauthClientConfigured: (provider: SocialProviderIntegrationDefinition["provider"]) => boolean,
): CapabilityCatalogItem[] {
  return SOCIAL_PROVIDER_INTEGRATIONS.map((definition) => {
    const counts = socialConnectionCounts(socialConnections, definition.provider);
    const enabled = counts.connected + counts.needsReauth > 0;
    const clientConfigured = oauthClientConfigured(definition.provider);
    return CapabilityCatalogItem.parse({
      id: `api:${definition.provider}`,
      kind: "api",
      source: "built_in",
      name: definition.name,
      description: definition.description,
      category: "social-media",
      tags: definition.tags,
      homepageUrl: definition.homepageUrl,
      authModel: "oauth2_authorization_code_pkce",
      providerDomain: definition.providerDomain,
      surfaceType: "provider_integration",
      authKind: "oauth2",
      tools: [{ kind: "mcp", id: "opengeni" }],
      runtime: {
        available: true,
        mcpServerId: "opengeni",
        operatorOAuthClient: { configured: clientConfigured },
        // Existing accounts keep their status note; the setup note is for a
        // provider nobody here has connected yet.
        notes:
          clientConfigured || counts.total > 0
            ? "Opengeni's social provider adapter routes every call through an exact visible account Connection."
            : "New connections are unavailable until this deployment registers an OAuth client with the provider.",
      },
      enabled,
      enabledReason: socialConnectionSummary(counts),
      provenance: "Opengeni provider adapter",
      metadata: {
        providerAdapter: "social",
        provider: definition.provider,
        connectionCounts: counts,
        runtimeNamespace: "social",
        firstPartyMcpTools: SOCIAL_PROVIDER_TOOL_NAMES[definition.provider],
      },
    });
  });
}

function socialConnectionCounts(
  connections: SocialConnection[],
  provider: "x" | "reddit",
): { connected: number; needsReauth: number; disabled: number; total: number } {
  const matching = connections.filter((connection) => connection.provider === provider);
  return {
    connected: matching.filter((connection) => connection.status === "connected").length,
    needsReauth: matching.filter((connection) => connection.status === "needs_reauth").length,
    disabled: matching.filter((connection) => connection.status === "disabled").length,
    total: matching.length,
  };
}

function socialConnectionSummary(counts: ReturnType<typeof socialConnectionCounts>): string | null {
  const parts: string[] = [];
  if (counts.connected > 0) {
    parts.push(`${counts.connected} connected account${counts.connected === 1 ? "" : "s"}`);
  }
  if (counts.needsReauth > 0) {
    parts.push(
      `${counts.needsReauth} account${counts.needsReauth === 1 ? "" : "s"} need${
        counts.needsReauth === 1 ? "s" : ""
      } reconnection`,
    );
  }
  if (counts.disabled > 0) {
    parts.push(`${counts.disabled} disconnected account${counts.disabled === 1 ? "" : "s"}`);
  }
  return parts.length > 0 ? parts.join("; ") : null;
}

export function isSocialProviderIntegration(item: CapabilityCatalogItem): boolean {
  return (
    item.surfaceType === "first_party_social" ||
    (item.surfaceType === "provider_integration" && item.metadata.providerAdapter === "social")
  );
}

export function socialProviderConnectionCounts(item: CapabilityCatalogItem): {
  connected: number;
  needsReauth: number;
} {
  const value = item.metadata.connectionCounts;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      connected: item.enabled && !item.enabledReason?.includes("reconnection") ? 1 : 0,
      needsReauth: item.enabledReason?.includes("reconnection") ? 1 : 0,
    };
  }
  const record = value as Record<string, unknown>;
  return {
    connected:
      typeof record.connected === "number" && Number.isInteger(record.connected)
        ? Math.max(0, record.connected)
        : 0,
    needsReauth:
      typeof record.needsReauth === "number" && Number.isInteger(record.needsReauth)
        ? Math.max(0, record.needsReauth)
        : 0,
  };
}
