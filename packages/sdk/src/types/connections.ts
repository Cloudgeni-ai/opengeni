import type { OrganizationAccessPolicy } from "./api-keys";
import type { ConnectedModelListPrice } from "./model-providers";
import type { Permission } from "./permissions";

export type ConnectionKind = "oauth2" | "api_key" | "app_install" | "delegated";

export type ConnectionStatus = "active" | "needs_reauth" | "revoked" | "error";

export type UserResourceDelegation = {
  authorityId: string;
  grantId: string;
  organizationId: string;
  workspaceId: string;
  sessionId: string | null;
  action: string;
  mode: "once" | "session" | "always";
  context: "user_private" | "workspace_shared";
  authorityEpoch: number | null;
  authorityGeneration: number;
  grantGeneration: number;
  resourceVersionId?: string | null | undefined;
};

export type McpConnectionAccountSelection = {
  serverId: string;
  connectionId: string;
};

export type McpServerConnectionRef = {
  connectionId?: string | undefined;
  accountSelection?: "all_eligible" | undefined;
  authoritySource?: "host" | undefined;
  /** accepted_turn is configuration-only; each accepted owner must select a grant. */
  hostBinding?:
    | { bindingId: string; generation: number }
    | { selection: "accepted_turn" }
    | undefined;
  provider?: string | undefined;
  providerDomain: string;
  kind?: ConnectionKind | undefined;
  scopes?: string[] | undefined;
  resource?: string | undefined;
  selectedResources?:
    | Array<{
        id: string;
        kind: "repository";
      }>
    | undefined;
  subjectScope?: "workspace" | "subject" | undefined;
};

export type McpPersonalConnectionDelegation = {
  serverId: string;
  connectionId: string;
  ownerSubjectId: string;
  providerDomain: string;
  kind?: ConnectionKind | undefined;
};

export type McpPersonalConnectionSummary = Pick<
  McpPersonalConnectionDelegation,
  "serverId" | "providerDomain"
>;

export type ConnectionMetadata = {
  id: string;
  authorityId?: string | undefined;
  accountId: string;
  workspaceId: string;
  subjectId: string | null;
  providerDomain: string;
  kind: ConnectionKind;
  status: ConnectionStatus;
  grantedScopes: string[];
  expiresAt: string | null;
  lastRefreshAt: string | null;
  lastUsedAt: string | null;
  lastError: string | null;
  version: number;
  verifiedInstallAt?: string | null;
  verifiedInstallVersion?: number | null;
  metadata: Record<string, unknown>;
  /**
   * The name the person gave this connection. Shown when the provider doesn't
   * say which account it is (an API key); a provider identity such as an
   * email always comes first. Absent when unnamed and from older servers.
   */
  label?: string | null | undefined;
  /**
   * Who this connection is signed in as: the account's email or name (and its
   * team or workspace, where one is named), read from the connection's
   * metadata: sign-ins record it from the provider, and connections created
   * through the API carry what their creator supplied. Null when no user is
   * named. Display only, not proof of identity. Absent from older servers.
   */
  accountLabel?: string | null | undefined;
  /**
   * Whether this OAuth MCP account can be told apart from another account of
   * the same service: `verified` (its account is known), `reconnect` (sign in
   * again once before adding another), or `single` (the service doesn't say
   * which account it is, so each person can connect one). Absent for other
   * connections and from older servers.
   */
  accountIdentity?: "verified" | "reconnect" | "single" | undefined;
  /**
   * A workspace's own OpenAI, Azure OpenAI or OpenAI-compatible model key
   * only (those providers report no cost): the price its model was given, or
   * null. Absent for other connections and from older servers.
   */
  listPrice?: ConnectedModelListPrice | null | undefined;
  /**
   * A workspace's own model key only, in workspace connection lists: whether
   * its model's usage gets a cost estimate. False means its calls are
   * recorded as unpriced and spend limits can't count them.
   */
  listPriceKnown?: boolean | undefined;
  createdBySubjectId: string | null;
  updatedBySubjectId: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Your own login only: whether it works for your messages in the workspace
   * this list was read from. It does in your Personal workspace and in each
   * shared workspace where it is turned on; it starts on where it was added.
   */
  turnedOnHere?: boolean | undefined;
  /**
   * The standing grant that turns your own login on here; revoke it with
   * `revokeUserResourceGrant` to stop using the login here. Null in your
   * Personal workspace, which needs none.
   */
  turnedOnHereGrantId?: string | null | undefined;
};

/** Where a brokered credential is written on each outbound provider request. */
export type ConnectionCredentialPlacement = {
  carrier: "header" | "query" | "cookie";
  name: string;
  value: string;
  /** Prepended to `value`, for example `"Bearer "` or `"Token "`. */
  prefix?: string | undefined;
};

/**
 * Write-only secret for a brokered `api_key` Connection (API Integrations and
 * MCP servers). The broker never infers a location: use exact `headers`, or
 * `placements` when the provider expects a query parameter or cookie (API
 * Integrations only) or a prefixed value. Match the carrier/name reported by
 * `previewApiIntegration().auth`. A bare `{ apiKey }` is rejected with 422.
 *
 * @example { headers: { Authorization: "Token abc123" } }
 * @example { placements: [{ carrier: "header", name: "X-Api-Key", value: "abc123" }] }
 */
export type ApiKeyConnectionCredential =
  | { headers: Record<string, string>; placements?: never }
  | { placements: ConnectionCredentialPlacement[]; headers?: never };

type CreateConnectionRequestBase = {
  providerDomain: string;
  ownership?: ConnectionOwnership | undefined;
  /** @deprecated use ownership */
  subjectId?: string | null | undefined;
  grantedScopes?: string[] | undefined;
  expiresAt?: string | null | undefined;
  operationId?: string | undefined;
  /** Direct OpenAI/Azure keys only: verify the provider/model before saving. */
  verifyModelAccess?: boolean | undefined;
  /** A name for the connection (at most 80 characters), shown when the provider gives no account identity. */
  label?: string | null | undefined;
};

export type CreateConnectionRequest = CreateConnectionRequestBase &
  (
    | {
        kind: "api_key";
        credential: ApiKeyConnectionCredential;
        metadata?: Record<string, unknown> | undefined;
      }
    | {
        /**
         * Workspace model-provider key lane (Vercel AI Gateway / OpenRouter),
         * selected by `metadata.credentialRole`; not usable by integrations.
         */
        kind: "api_key";
        credential: { apiKey: string };
        metadata: { credentialRole: string } & Record<string, unknown>;
      }
    | {
        kind: Exclude<ConnectionKind, "api_key">;
        credential: Record<string, unknown>;
        metadata?: Record<string, unknown> | undefined;
      }
  );

export type FikenInstallRequest = {
  apiToken: string;
  defaultCompanySlug?: string | undefined;
  /** Existing Fiken connection to rewrite in place (reconnect). */
  connectionId?: string | undefined;
};

export type FikenOAuthStartRequest = {
  returnPath?: string | undefined;
  /** Existing Fiken connection to re-authorize in place (reconnect). */
  connectionId?: string | undefined;
};

export type FikenOAuthStartResponse = {
  authorizationUrl: string;
  expiresAt: string;
};

export type UpdateConnectionRequest = {
  providerDomain?: string | undefined;
  subjectId?: string | null | undefined;
  kind?: ConnectionKind | undefined;
  status?: ConnectionStatus | undefined;
  credential?: Record<string, unknown> | undefined;
  grantedScopes?: string[] | undefined;
  expiresAt?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
  /**
   * Rename the connection (at most 80 characters); null or blank removes the
   * name. Send it on its own: a rename never changes the credential, its
   * version or the account already-accepted work uses.
   */
  label?: string | null | undefined;
  expectedVersion?: number | undefined;
  operationId?: string | undefined;
};

export type ConnectionResponse = {
  connection: ConnectionMetadata;
};

export type ListConnectionsResponse = {
  connections: ConnectionMetadata[];
};

export type ConnectionOwnership = "workspace" | "personal";

export type OAuthStartRequest = {
  providerDomain?: string | undefined;
  mcpUrl?: string | undefined;
  resource?: string | undefined;
  requestedScopes?: string[] | undefined;
  returnPath?: string | undefined;
  /** Exact trusted-host destination; requires verified external-user mode. */
  returnUrl?: string | undefined;
  connectionId?: string | undefined;
  /** Sign in a further account instead of refreshing your existing active one.
   * Never combined with connectionId. */
  newAccount?: true | undefined;
  ownership?: ConnectionOwnership | undefined;
  /** The catalog capability this sign-in is for; the callback turns it on
   * with the new account, so setup finishes even if no page loads afterwards. */
  capabilityId?: string | undefined;
  oauthClient?:
    | {
        clientId: string;
        clientSecret?: string | undefined;
        tokenEndpointAuthMethod?: "none" | "client_secret_post" | "client_secret_basic" | undefined;
      }
    | undefined;
};

export type OAuthStartResponse = {
  state: string;
  authorizationUrl: string | null;
  expiresAt: string;
};

export type SocialProvider =
  | "x"
  | "reddit"
  | "linkedin"
  | "instagram"
  | "facebook"
  | "tiktok"
  | "youtube"
  | "custom";

export type SocialConnectionStatus = "connected" | "needs_reauth" | "disabled";

export type SocialConnection = {
  id: string;
  accountId: string;
  workspaceId: string;
  provider: SocialProvider;
  accountHandle: string;
  accountName: string | null;
  externalAccountId: string | null;
  ownership: "workspace" | "personal";
  status: SocialConnectionStatus;
  scopes: string[];
  credentialRef: string | null;
  tokenMetadata: Record<string, unknown>;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type SocialOAuthStartRequest = {
  provider: "x" | "reddit";
  ownership?: "workspace" | "personal" | undefined;
  scopes?: string[] | undefined;
  returnPath?: string | undefined;
};

// --- Connected agents (organization MCP server) ------------------------------------------------

/** An outside agent a person connected to the organization MCP server. */
export type OrganizationMcpConnection = {
  id: string;
  /** The name the client registered with ("Claude Code"). */
  clientName: string;
  /** Where its sign-in returned to ("127.0.0.1:4567", "cursor.com"). */
  clientHost: string | null;
  /** Signed-in agents act as the person who connected them. */
  actor: "user";
  connectedBy: { subjectId: string; name: string };
  /** What it can do and where. The person's own live access still caps it. */
  policy: OrganizationAccessPolicy;
  /**
   * App data: "viewer" (the default) reads and writes like a viewer of each
   * app; "manager" manages it. Only the person, in a browser, sets manager.
   */
  appDataAccess?: "viewer" | "manager";
  /** The workspace its tools use when a call names none, or null. */
  defaultWorkspaceId?: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  revokedAt: null;
  /**
   * Set when it connected automatically, through an issuer the organization
   * trusts (auto-connect). Its access is that issuer's, changed by an admin.
   */
  autoConnect?: { trustedIssuerId: string; issuerName: string } | null;
  /**
   * Listed agents: whether the caller can disconnect this one. Everyone
   * disconnects their own; owners and admins anyone's, except only an owner an
   * owner's.
   */
  canDisconnect?: boolean;
};

export type OrganizationMcpConnectionList = {
  connections: OrganizationMcpConnection[];
  /** Owners and admins see and can disconnect everyone's agents. */
  canManageAll: boolean;
};

export type UpdateOrganizationMcpConnectionRequest = {
  access?: OrganizationAccessPolicy;
  appDataAccess?: "viewer" | "manager";
  defaultWorkspaceId?: string | null;
};

/** A pending agent sign-in, as the web app's sign-in page shows it. */
export type McpConnectionRequest = {
  client: { name: string; host: string | null };
  person: { name: string | null };
  organizations: Array<{
    id: string;
    name: string;
    workspaces: Array<{ id: string; name: string; personal: boolean }>;
    /** Everything the person can do there; the most an agent can get. */
    grantable: Permission[];
  }>;
  defaultOrganizationId: string | null;
};

export type McpConnectionDecision =
  | { decision: "deny" }
  | {
      decision: "approve";
      organizationId: string;
      access: OrganizationAccessPolicy;
    };

export type ConnectorToolPermission = "allow" | "ask" | "block";

export type ConnectorToolPermissionEntry = {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  group: "read" | "write" | "other";
  permission: ConnectorToolPermission;
  inherited: boolean;
  approvalRequired: boolean;
  source?: "recommended" | "connector_default" | "tool" | "action" | "conflict";
  conditional?: boolean;
  actionPermissions?: Array<{
    actionName: string;
    permission: ConnectorToolPermission;
  }>;
};

export type ConnectorToolPermissionsResponse = {
  connectionId: string;
  serverId: string;
  defaultPermission: ConnectorToolPermission | null;
  tools: ConnectorToolPermissionEntry[];
  discoveryError: string | null;
  canManage: boolean;
  appliesTo?: "next_attempt";
  revision?: string;
  accountLabel?: string;
  instanceKey?: string;
  accounts?: Array<{
    connectionId: string;
    label: string;
    scope: "personal" | "workspace" | "none";
    instanceKey?: string;
  }>;
};

export type UpdateConnectorToolPermissionsRequest = {
  connectionId: string;
  permission: ConnectorToolPermission | null;
  expectedRevision?: string;
  instanceKey?: string;
} & (
  | { target: "default" }
  | { target: "tools"; toolNames: string[] }
  | { target: "action"; toolName: string; actionName: string }
);

/** Saved Allow/Ask/Block rules for a session MCP server the host attaches.
 * Tools without a rule follow `defaultPermission`, then the attaching session's
 * `requireApproval` recommendation (Ask), then Allow. */
export type SessionMcpToolPermissionsResponse = {
  connectionId: string;
  serverId: string;
  defaultPermission: ConnectorToolPermission | null;
  tools: Array<{ toolName: string; permission: ConnectorToolPermission }>;
  revision: string;
  canManage: boolean;
  appliesTo: "next_attempt";
};

/** `url` is the exact URL attached to sessions; `permission: null` resets. */
export type UpdateSessionMcpToolPermissionsRequest = {
  serverId: string;
  url: string;
  permission: ConnectorToolPermission | null;
  expectedRevision?: string;
} & ({ target: "default" } | { target: "tools"; toolNames: string[] });
