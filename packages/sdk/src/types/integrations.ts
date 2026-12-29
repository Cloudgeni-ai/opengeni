import type { ConnectionOwnership } from "./connections";
import type { CapabilityComponentOwner } from "./skills";

export type ApiIntegrationProtocol = "openapi" | "graphql";

export type IntegrationDefinitionProvenance = "curated" | "workspace";

export type IntegrationFacetKind =
  | "tools"
  | "knowledge_source"
  | "inbound_trigger"
  | "delivery_destination"
  | "identity_link";

export type IntegrationFacetStatus = "active" | "paused" | "needs_attention" | "disabled";

export type IntegrationFacetDefinitionSummary = {
  facetKey: string;
  kind: Exclude<IntegrationFacetKind, "tools">;
  configSchema: Record<string, unknown>;
  capabilities: Record<string, unknown>;
};

export type IntegrationFacetBindingSummary = {
  id: string;
  facetKey: string;
  kind: Exclude<IntegrationFacetKind, "tools">;
  bindingKey: string;
  displayName: string;
  connectionId: string | null;
  status: IntegrationFacetStatus;
  config: Record<string, unknown>;
  version: number;
  hasCursor: boolean;
  lastSuccessAt: string | null;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
  directlyOwned: boolean;
  owners: CapabilityComponentOwner[];
  /**
   * Whether the caller may remove it: admins remove anything, a member only
   * what they added. Older servers omit it.
   */
  canRemove?: boolean | undefined;
};

export type IntegrationInstanceFacetsResponse = {
  capabilityId: string;
  instanceKey: string;
  providerDomain: string;
  connectionId: string | null;
  facets: {
    definition: IntegrationFacetDefinitionSummary;
    binding: IntegrationFacetBindingSummary | null;
  }[];
};

export type UpsertIntegrationFacetRequest = {
  displayName: string;
  config?: Record<string, unknown> | undefined;
  expectedVersion?: number | undefined;
  idempotencyKey: string;
};

export type MutateIntegrationFacetRequest = {
  expectedVersion: number;
  idempotencyKey: string;
};

export type IntegrationFacetMutationResult = {
  capabilityId: string;
  instanceKey: string;
  facetKey: string;
  status: "configured" | "paused" | "active";
  binding: IntegrationFacetBindingSummary;
};

export type IntegrationFacetRemovalResult = {
  capabilityId: string;
  instanceKey: string;
  facetKey: string;
  status: "not_configured" | "removed" | "retained_by_other_owners";
  binding: IntegrationFacetBindingSummary | null;
  remainingOwners: CapabilityComponentOwner[];
};

/**
 * Presentation-only consent copy served with an integration or connector.
 * Never grants a scope or replaces server-side authorization; the UI keeps a
 * generic fallback for any omitted field.
 */
export type IntegrationPresentation = {
  providerName?: string | undefined;
  icon?: "calendar" | "cloud" | "contacts" | "files" | "mail" | undefined;
  introduction?: string | undefined;
  capabilities?: { title: string; description: string }[] | undefined;
  permissionSummary?: string | undefined;
  scopeLabels?: Record<string, { label: string; description: string }> | undefined;
};

export type IntegrationDefinitionSummary = {
  id: string;
  name: string;
  summary: string;
  protocol: "openapi";
  provider: {
    id: "google" | "microsoft";
    domain: string;
  };
  authentication: {
    kind: "oauth2";
    scopes: string[];
  };
  presentation?: IntegrationPresentation | undefined;
  facets: IntegrationFacetDefinitionSummary[];
};

export type ListIntegrationDefinitionsResponse = {
  definitions: IntegrationDefinitionSummary[];
};

export type IntegrationSource =
  | { kind: "definition"; definitionId: string }
  | { kind: "openapi"; url: string; baseUrl?: string | undefined }
  | { kind: "graphql"; endpoint: string; name?: string | undefined }
  | { kind: "auto"; url: string; baseUrl?: string | undefined };

/**
 * OpenAPI 3.x text (JSON or YAML, at most 8 MiB) sent in the request instead
 * of a URL. `sourceKey` is your stable identity for the Integration: reuse it
 * to update the same installation. Server URLs must be absolute or `baseUrl`
 * given. Calls still obey the deployment network policy, so an API on
 * localhost or a private address needs a public tunnel unless the operator
 * enables private targets. Send the same document again on install.
 */
export type InlineOpenApiDocumentSource = {
  kind: "openapi_document";
  sourceKey: string;
  document: string;
  baseUrl?: string | undefined;
};

/** Preview/install input sources. */
export type IntegrationSourceInput = IntegrationSource | InlineOpenApiDocumentSource;

/** Preview echo: an inline document is reported by digest, never its text. */
export type IntegrationSourceProjection =
  | IntegrationSource
  | {
      kind: "openapi_document";
      sourceKey: string;
      documentSha256: string;
      baseUrl?: string | undefined;
    };

export type PreviewApiIntegrationRequest = {
  source: IntegrationSourceInput;
  connectionId?: string | undefined;
  ownership?: ConnectionOwnership | undefined;
};

export type ApiIntegrationOAuthStartRequest = {
  definitionId: string;
  ownership?: ConnectionOwnership | undefined;
  connectionId?: string | undefined;
  returnPath?: string | undefined;
};

/** How a custom API's OAuth app authenticates at its token endpoint. */
export type CustomApiOAuthTokenEndpointAuthMethod =
  | "client_secret_post"
  | "client_secret_basic"
  | "none";

/**
 * A custom API's own OAuth 2.0 authorization-code app, configured by a
 * workspace administrator per API provider domain. The client secret is
 * write-only: responses say only whether one is stored.
 */
export type CustomApiOAuthApp = {
  providerDomain: string;
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  hasClientSecret: boolean;
  tokenEndpointAuthMethod: CustomApiOAuthTokenEndpointAuthMethod;
  scopes: string[];
  /** Whether sign-in and refresh send the RFC 8707 `resource` parameter. */
  sendResourceParameter: boolean;
  resource: string | null;
  /** The callback URL to register with the authorization server. */
  redirectUri: string;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type ListCustomApiOAuthAppsResponse = {
  apps: CustomApiOAuthApp[];
  /** The callback URL to register with every app's authorization server. */
  redirectUri: string;
};

export type SaveCustomApiOAuthAppRequest = {
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  /** A new client secret. Omit to keep the stored one when editing. */
  clientSecret?: string | undefined;
  tokenEndpointAuthMethod: CustomApiOAuthTokenEndpointAuthMethod;
  scopes: string[];
  sendResourceParameter: boolean;
  /** The RFC 8707 resource indicator; required when it is sent. */
  resource?: string | undefined;
  /** The version read before editing; omit to create a new app only. */
  expectedVersion?: number | undefined;
};

export type CustomApiOAuthStartRequest = {
  providerDomain: string;
  /** Required for a new Connection; a reconnect keeps the existing one's. */
  ownership?: ConnectionOwnership | undefined;
  connectionId?: string | undefined;
  returnPath?: string | undefined;
};

export type ApiIntegrationAuthPreview =
  | { kind: "none" }
  | { kind: "oauth2"; providerDomain: string; scopes: string[] }
  | {
      kind: "api_key";
      providerDomain: string;
      carrier: "header" | "query" | "cookie";
      name: string;
    }
  | { kind: "http"; providerDomain: string; scheme: string };

export type ApiIntegrationToolPreview = {
  id: string;
  operationKey: string;
  name: string;
  description: string;
  safety: "read" | "write" | "destructive";
  approvalMode: "never" | "ask";
  deprecated: boolean;
};

export type ApiIntegrationPreview = {
  source: IntegrationSourceProjection;
  definitionId: string;
  definitionProvenance: IntegrationDefinitionProvenance;
  protocol: ApiIntegrationProtocol;
  capabilityId: string;
  pluginKey: string;
  serverId: string;
  name: string;
  description: string | null;
  provider: string | null;
  providerDomain: string;
  baseUrl: string;
  sourceUrl: string | null;
  revisionId: string;
  contentSha256: string;
  auth: ApiIntegrationAuthPreview;
  connectionId: string | null;
  connectionOwnership: ConnectionOwnership | null;
  tools: ApiIntegrationToolPreview[];
  warnings: string[];
};

export type InstallApiIntegrationRequest = {
  source: IntegrationSourceInput;
  expectedRevisionId: string;
  expectedContentSha256: string;
  connectionId?: string | undefined;
  ownership?: ConnectionOwnership | undefined;
  instanceKey?: string | undefined;
  displayName?: string | undefined;
  expectedInstanceVersion?: number | undefined;
  allowedTools?: string[] | undefined;
  /**
   * Selected tools whose preview `approvalMode` is `"ask"` that should run
   * without per-call human approval (for example in scheduled or other
   * unattended sessions). Needs `capabilities:manage`; a curated definition
   * may forbid exempting specific operations (422). Declarative: omit it and every write tool asks
   * again. Connector Block and session approval policies still apply.
   */
  autoApprovedTools?: string[] | undefined;
};

export type InstalledApiIntegration = {
  capabilityId: string;
  pluginId: string;
  pluginVersionId: string;
  integrationFacetId: string;
  apiFacetId: string;
  pluginInstallationId: string;
  integrationFacetInstallationId: string;
  apiFacetInstallationId: string;
  installationVersion: number;
  instanceId: string;
  instanceKey: string;
  displayName: string;
  instanceVersion: number;
  revisionId: string;
  serverId: string;
  status: "installed";
};

export type ApiIntegrationInstallationSummary = {
  capabilityId: string;
  pluginKey: string;
  installationVersion: number;
  instanceId: string;
  instanceKey: string;
  displayName: string;
  instanceVersion: number;
  serverId: string;
  name: string;
  description: string | null;
  protocol: ApiIntegrationProtocol;
  definitionId: string;
  definitionProvenance: IntegrationDefinitionProvenance;
  providerDomain: string;
  baseUrl: string;
  sourceUrl: string | null;
  connected: boolean;
  requiresConnection: boolean;
  connectionId: string | null;
  /** True when the bound connection was revoked. */
  connectionRevoked?: true;
  /** When the bound connection was last used, or null when never or unbound. */
  connectionLastUsedAt?: string | null;
  ownership: "workspace" | "personal" | "none";
  allowedTools: string[];
  toolCount: number;
  approvalRequiredToolCount: number;
  revisionId: string;
  contentSha256: string;
  /**
   * Set on an instance a Personal workspace carries for its owner from another
   * workspace where they connected it "Only me"; it is managed there.
   */
  personalExtension?: { originWorkspaceId: string; originWorkspaceName: string };
  /**
   * Set when the organization serves it here (organization settings manage
   * it); `enabledHere` is false while this workspace turned it off.
   */
  organizationConnector?: {
    connectorId: string;
    login: "each_person" | "organization_key" | "none";
    /** How the API authenticates: what a person adds when each person signs in. */
    auth: ApiIntegrationAuthPreview;
    enabledHere: boolean;
  };
  /**
   * Whether the caller may remove this instance: admins remove any, a member
   * only one they added. Older servers omit it.
   */
  canRemove?: boolean | undefined;
};

export type ListApiIntegrationsResponse = {
  integrations: ApiIntegrationInstallationSummary[];
};

export type ApiIntegrationUninstallPreview = {
  capabilityId: string;
  instanceKey: string;
  displayName: string | null;
  installed: boolean;
  installationVersion: number | null;
  instanceVersion: number | null;
  directOwner: CapabilityComponentOwner | null;
  remainingOwners: CapabilityComponentOwner[];
  removesRuntimeIntegration: boolean;
  removesDefinition: boolean;
};

export type UninstallApiIntegrationRequest = {
  expectedInstallationVersion: number;
  expectedInstanceVersion: number;
};

export type UninstallApiIntegrationResult = {
  capabilityId: string;
  instanceKey: string;
  status: "not_installed" | "uninstalled" | "retained_by_other_owners";
  remainingOwners: CapabilityComponentOwner[];
  definitionStatus: "retained" | "disabled";
};
