import {
  CODEX_APPS_MCP_SERVER_ID,
  CODEX_APPS_MCP_SERVER_NAME,
  CODEX_APPS_MCP_URL,
  CODEX_APPS_STARTUP_TIMEOUT_MS,
} from "@opengeni/codex";
import type { Settings } from "@opengeni/config";
import { CapabilityCatalogItem } from "@opengeni/contracts";
import {
  type Database,
  type SubscriptionCoreCodexAppsRequestAuth,
  resolveSubscriptionCoreCodexAppsDesignation,
  rlsContextForWorkspace,
  subscriptionCoreCodexAppsRequestAuth,
} from "@opengeni/db";

/**
 * The workspace's executable Codex Apps designation. Without a Codex cutover
 * row this is the legacy designation (`resolveCodexAppsCredentialIdForRun`).
 * With an enabled cutover it is the core designation, which the database
 * rechecks (designated shared Codex connection, still in the workspace's
 * scope, active). A disabled cutover row designates nothing and reads no
 * legacy Codex table.
 */
export type CodexAppsDesignationForRun = {
  source: "core";
  accountId: string;
  connectionId: string;
};

/**
 * What the caller already knows, so the resolver does not read it again: the
 * workspace's organization (skips the workspace lookup).
 */
export type CodexAppsRunContext = {
  accountId?: string;
};

export async function resolveCodexAppsDesignationForRun(
  db: Database,
  workspaceId: string,
  known: CodexAppsRunContext = {},
): Promise<CodexAppsDesignationForRun | null> {
  const coreAccountId =
    known.accountId ?? (await rlsContextForWorkspace(db, workspaceId)).accountId;
  const designation = await resolveSubscriptionCoreCodexAppsDesignation(db, {
    accountId: coreAccountId,
    workspaceId,
  });
  return designation?.status === "active"
    ? { source: "core", accountId: coreAccountId, connectionId: designation.connectionId }
    : null;
}

/** Runtime Apps authentication for whichever designation `resolveCodexAppsDesignationForRun` returned. */
export function codexAppsRequestAuthForDesignation(
  db: Database,
  settings: Settings,
  workspaceId: string,
  designation: CodexAppsDesignationForRun,
): SubscriptionCoreCodexAppsRequestAuth {
  return subscriptionCoreCodexAppsRequestAuth(db, settings, {
    accountId: designation.accountId,
    workspaceId,
    connectionId: designation.connectionId,
  });
}

/**
 * Resolve the legacy executable Apps authority. Organizations with a Codex
 * cutover row (enabled or disabled) have none here: their designation lives
 * on the core (`resolveCodexAppsDesignationForRun`).
 */
export async function resolveCodexAppsCredentialIdForRun(
  db: Database,
  workspaceId: string,
): Promise<string | null> {
  const designation = await resolveCodexAppsDesignationForRun(db, workspaceId);
  return designation?.connectionId ?? null;
}

/**
 * Register Codex Apps as an optional runtime MCP only when the deployment is
 * enabled and this workspace has an active explicit Apps designation.
 * Registration only makes the server selectable; session policy decides
 * whether the model sees it.
 */
export function settingsWithCodexAppsMcpServer(
  settings: Settings,
  credentialAvailable: boolean,
): Settings {
  const canonicalServer = {
    id: CODEX_APPS_MCP_SERVER_ID,
    name: CODEX_APPS_MCP_SERVER_NAME,
    url: CODEX_APPS_MCP_URL,
    timeoutMs: CODEX_APPS_STARTUP_TIMEOUT_MS,
    // Availability is credential-specific, so discover on every run.
    cacheToolsList: false,
  };
  // The id is a credential-routing trust boundary. Discard every configured or
  // capability-provided claimant before optionally appending the one canonical
  // endpoint; preserving an existing id could send the designated bearer to an
  // attacker-controlled URL.
  const withoutReservedId = settings.mcpServers.filter(
    (server) => server.id !== CODEX_APPS_MCP_SERVER_ID,
  );
  if (!settings.codexConnectedAppsEnabled || !credentialAvailable) {
    return withoutReservedId.length === settings.mcpServers.length
      ? settings
      : { ...settings, mcpServers: withoutReservedId };
  }
  const existing = settings.mcpServers.at(-1);
  if (
    withoutReservedId.length === settings.mcpServers.length - 1 &&
    existing !== undefined &&
    Object.keys(existing).length === Object.keys(canonicalServer).length &&
    Object.entries(canonicalServer).every(
      ([key, value]) => existing[key as keyof typeof existing] === value,
    )
  ) {
    return settings;
  }
  return {
    ...settings,
    mcpServers: [...withoutReservedId, canonicalServer],
  };
}

export function isReservedCodexAppsCatalogItem(item: CapabilityCatalogItem): boolean {
  return (
    item.id === `mcp:${CODEX_APPS_MCP_SERVER_ID}` ||
    (item.kind === "mcp" &&
      (item.runtime.mcpServerId === CODEX_APPS_MCP_SERVER_ID ||
        item.metadata.mcpServerId === CODEX_APPS_MCP_SERVER_ID))
  );
}

/**
 * The Apps MCP is not a configured server and is not a user-installable
 * capability. It is a deployment-gated, workspace-designated runtime surface,
 * so project it into the same catalog the web picker already consumes while
 * keeping its authorization state server-derived and explicit.
 */
export function codexAppsCatalogItem(available: boolean): CapabilityCatalogItem {
  return CapabilityCatalogItem.parse({
    id: `mcp:${CODEX_APPS_MCP_SERVER_ID}`,
    kind: "mcp",
    source: "built_in",
    name: "Codex Apps",
    description:
      "Use the ChatGPT Apps designated for this workspace. Sessions include this surface by default when it is authorized; explicit policies can opt out.",
    category: "productivity",
    tags: ["mcp", "codex", "connected-apps"],
    providerDomain: "chatgpt.com",
    surfaceType: "codex_apps",
    transport: "streamable-http",
    mcpUrl: CODEX_APPS_MCP_URL,
    authKind: "none",
    tools: [{ kind: "mcp", id: CODEX_APPS_MCP_SERVER_ID }],
    runtime: {
      available,
      ...(available ? { mcpServerId: CODEX_APPS_MCP_SERVER_ID } : {}),
      transport: "streamable-http",
      notes: available
        ? "Available through the active workspace Apps designation."
        : "Unavailable until an active Codex Apps credential is designated for this workspace.",
    },
    enabled: available,
    enabledReason: available ? "designated Apps credential" : "no active Apps designation",
    metadata: {
      mcpServerId: CODEX_APPS_MCP_SERVER_ID,
      authorization: "workspace_designation",
    },
  });
}
