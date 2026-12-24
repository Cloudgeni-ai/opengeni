import type { McpServerConnectionRef } from "./connections";
import type { ToolRef } from "./session-tools";

// --- Capabilities ---------------------------------------------------------------

export type CapabilityKind = "mcp" | "api" | "skill" | "plugin";

export type CapabilitySource =
  | "built_in"
  | "library"
  | "configured"
  | "public_registry"
  | "registry"
  | "manual";

export type CapabilityInstallationStatus = "active" | "disabled";

export type CapabilityCatalogAuthKind = "oauth2" | "api_key" | "none" | "unknown";

export type CapabilityCatalogTier = "verified" | "community";

export type CapabilityLifecycleStatus =
  | "available"
  | "installed"
  | "connected"
  | "ready"
  | "needs_attention"
  | "unavailable"
  | "managed";

export type CapabilityReadiness = "ready" | "setup_required" | "attention" | "unavailable";

export type CapabilityAction =
  | "install"
  | "connect"
  | "configure"
  | "update"
  | "repair"
  | "disconnect"
  | "uninstall"
  | "inspect";

export type CapabilityLifecycle = {
  status: CapabilityLifecycleStatus;
  readiness: CapabilityReadiness;
  detail: string | null;
  managedBy: "deployment" | "platform" | "workspace" | "organization" | null;
};

export type CapabilityRuntime = {
  available: boolean;
  mcpServerId?: string | undefined;
  transport?: string | undefined;
  notes: string | null;
  /** Secret-safe server-derived registry exposure state. */
  catalogTrust?:
    | {
        state: "trusted" | "legacy_active" | "unverified";
        reason:
          | "trusted_source"
          | "verified_probe"
          | "active_installation_compatibility"
          | "missing_verification";
      }
    | undefined;
  /**
   * Present when connecting needs an operator-registered OAuth client because
   * the provider refuses self-registration; `configured` is whether this
   * deployment has one. Connector surfaces offer the row only when true.
   */
  operatorOAuthClient?: { configured: boolean } | undefined;
};

export type CapabilityCatalogItem = {
  id: string;
  accountId?: string | undefined;
  workspaceId?: string | undefined;
  kind: CapabilityKind;
  source: CapabilitySource;
  name: string;
  description: string | null;
  category: string;
  tags: string[];
  homepageUrl: string | null;
  endpointUrl: string | null;
  installUrl: string | null;
  authModel: string | null;
  providerDomain: string | null;
  surfaceType: string | null;
  transport: string | null;
  mcpUrl: string | null;
  authKind: CapabilityCatalogAuthKind | null;
  credentialFacts: Record<string, unknown>[];
  tier: CapabilityCatalogTier | null;
  provenance: string | null;
  logoAssetPath: string | null;
  importBatchId: string | null;
  stale: boolean;
  staleAt: string | null;
  tools: ToolRef[];
  runtime: CapabilityRuntime;
  lifecycle: CapabilityLifecycle;
  actions: CapabilityAction[];
  /** @deprecated Use lifecycle and actions. */
  enabled: boolean;
  /** @deprecated Use lifecycle.detail. */
  enabledReason: string | null;
  /** The connection backing this enabled installation, or null when none is involved. */
  connectionRef: {
    connectionId?: string | undefined;
    accountSelection?: "all_eligible" | undefined;
    authoritySource?: "host" | undefined;
    providerDomain: string;
    kind: string;
    subjectScope?: "subject" | "workspace" | undefined;
  } | null;
  metadata: Record<string, unknown>;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
  /**
   * Whether the viewer may remove this custom MCP server from the workspace
   * (`removeCapabilityInstallation` on the client): integration admins
   * remove any, a member only one they turned on, while it is on. One that
   * is not on, such as a server that never connected, is deleted by
   * integration admins (`deleteCustomMcpServer`). Older servers omit it.
   */
  canRemove?: boolean | undefined;
};

export type CapabilityInstallation = {
  id: string;
  accountId: string;
  workspaceId: string;
  capabilityId: string;
  kind: CapabilityKind;
  status: CapabilityInstallationStatus;
  config: Record<string, unknown>;
  metadata: Record<string, unknown>;
  enabledAt: string;
  updatedAt: string;
};

/** Moves a custom MCP server to another address in place. */
export type ChangeConnectorAddressRequest = {
  /** Where it is now, as the caller saw it; a different one is refused (409). */
  currentEndpointUrl: string;
  endpointUrl: string;
  /**
   * Send the saved sign-in to the new address. An OAuth sign-in is kept only
   * when this is true; a key also when only the path changed. A new host never
   * gets a saved key or sign-in without it.
   */
  keepSavedSignIn?: boolean | undefined;
  /** A new key for the new address, replacing the saved one. Never returned. */
  headers?: Record<string, string> | undefined;
};

/**
 * What happened to a moved connector's sign-in: it has none, the saved one
 * works at the new address, the new key replaced it, or the shared account
 * (or each person) signs in once more.
 */
export type ConnectorAddressSignIn = "none" | "kept" | "replaced" | "sign_in_again";

export type ChangeConnectorAddressResponse = {
  capabilityId: string;
  endpointUrl: string;
  signIn: ConnectorAddressSignIn;
};

export type RemoveCapabilityInstallationResponse = {
  /** The installation that was removed. */
  removed: CapabilityInstallation;
};

export type CapabilityCatalogResponse = {
  items: CapabilityCatalogItem[];
  installations: CapabilityInstallation[];
  /**
   * Who the organization lets turn integrations on: members (the default) or
   * only integration admins. Older servers omit it; treat that as members.
   */
  memberIntegrationSetup?: "members" | "admins" | undefined;
};

export type CreateCapabilityCatalogItemRequest = {
  id?: string | undefined;
  kind: "mcp";
  source?: CapabilitySource | undefined;
  name: string;
  description?: string | undefined;
  category?: string | undefined;
  tags?: string[] | undefined;
  homepageUrl?: string | undefined;
  endpointUrl?: string | undefined;
  installUrl?: string | undefined;
  authModel?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  /** The catalog entry whose Connect card asked for this connection's inputs. */
  connectFor?: string | undefined;
  /** With `connectFor`: the values the person entered on that card, by input id. */
  connectInputs?: Record<string, string> | undefined;
};

export type EnableCapabilityRequest = {
  onlyIfUninstalled?: boolean | undefined;
  config?: Record<string, unknown> | undefined;
  metadata?: Record<string, unknown> | undefined;
  connectionRef?: McpServerConnectionRef | undefined;
  /**
   * Credential headers for remote MCP capabilities. Write-only: encrypted at
   * rest, injected only into the runtime MCP client, never returned by the
   * API (responses expose header names only).
   */
  headers?: Record<string, string> | undefined;
};

export type DiscoverMcpCapabilitiesResponse = {
  items: CapabilityCatalogItem[];
  source: "official_mcp_registry";
  sourceUrl: string;
};
