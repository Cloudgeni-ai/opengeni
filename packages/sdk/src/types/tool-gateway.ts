export type ToolGatewayIdentity = {
  serverId: string;
  toolName: string;
};

export type ToolGatewayCatalogEntry = {
  identity: ToolGatewayIdentity;
  modelName: string;
  codemodePath: string[];
  title?: string | undefined;
  description?: string | undefined;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | undefined;
  annotations?: Record<string, unknown> | undefined;
  icons?: Array<Record<string, unknown>> | undefined;
  source: "opengeni" | "files" | "docs" | "mcp" | "codex_apps" | "interaction";
  approval: "none" | "human" | "policy";
  /** The effective permission from tool settings, for a connection-backed tool. */
  permission?: { decision: "allow" | "ask" | "block"; fromSetting: boolean };
};

export type ToolGatewayCatalog = {
  version: 1;
  accountId: string;
  workspaceId: string;
  generation: number;
  digest: string;
  createdAt: string;
  entries: ToolGatewayCatalogEntry[];
  /**
   * An opaque value per server id for the account its tools use. It changes
   * when a different account is connected. Missing from older servers.
   */
  accounts?: Record<string, string> | undefined;
};

export type ToolGatewayResult = {
  content: Array<{ type: string; [key: string]: unknown }>;
  structuredContent?: Record<string, unknown> | undefined;
  isError?: boolean | undefined;
  _meta?: Record<string, unknown> | undefined;
  [key: string]: unknown;
};

export type ToolGatewayCallRequest = {
  operationId?: string | undefined;
  catalogDigest: string;
  identity: ToolGatewayIdentity;
  arguments: Record<string, unknown>;
  siteArtifactId?: string | undefined;
  siteVersionId?: string | undefined;
  approvalToken?: string | undefined;
};

export type ToolGatewayApprovalRequest = {
  operationId: string;
  catalogDigest: string;
  identity: ToolGatewayIdentity;
  arguments: Record<string, unknown>;
};

export type ToolGatewayApprovalResponse = {
  operationId: string;
  catalogDigest: string;
  identity: ToolGatewayIdentity;
  approvalToken: string;
  expiresAt: string;
};

export type ToolGatewayCallResponse = {
  operationId: string;
  catalogDigest: string;
  result: ToolGatewayResult;
};

export type ToolGatewayTarget = { identity: ToolGatewayIdentity } | { path: string[] };

export type ToolGatewayResolvedTool = {
  version: 1;
  definitionDigest: string;
  entry: ToolGatewayCatalogEntry;
};

export type ToolGatewayResolveRequest = {
  target: ToolGatewayTarget;
  siteArtifactId?: string;
  siteVersionId?: string;
};

export type ToolGatewayInvokeRequest = ToolGatewayResolveRequest & {
  operationId: string;
  arguments: Record<string, unknown>;
  expectedDefinitionDigest?: string;
  approvalToken?: string;
};

export type ToolGatewayInvokeResponse = {
  operationId: string;
  tool: ToolGatewayResolvedTool;
  result: ToolGatewayResult;
};

export type ToolGatewayTargetApprovalRequest = {
  identity: ToolGatewayIdentity;
  operationId: string;
  arguments: Record<string, unknown>;
  expectedDefinitionDigest: string;
  /** "Always allow for this Site" (this person, this Site, this tool and connection). Site context only. */
  rememberForSite?: boolean;
  siteArtifactId?: string;
  siteVersionId?: string;
};

export type ToolGatewayTargetApprovalResponse = {
  bindingVersion: 2;
  operationId: string;
  tool: ToolGatewayResolvedTool;
  approvalToken: string;
  expiresAt: string;
};

/** The viewer's own accounts for a Site's declared tool (host code only). */
export type ToolGatewaySiteConsentRequest = {
  identity: ToolGatewayIdentity;
  siteArtifactId: string;
  siteVersionId: string;
  /** The exact arguments, to review what the call would do on the selected account. */
  arguments?: Record<string, unknown>;
};

export type ToolGatewaySiteConsentAccount = {
  identity: ToolGatewayIdentity;
  connector: string;
  account: string;
  /** The viewer's own connection behind the route, for reconnecting it. */
  connectionId?: string;
  /** Changes when a different account is connected to the same connection. */
  connectionGeneration?: number;
  /** The catalog capability that reconnects it, when there is one. */
  capabilityId?: string | null;
  /** The connection is shared with the workspace rather than the viewer's own. */
  shared?: boolean;
};

/** The provider's own reading of the call (for Gmail, the message as it would be sent). */
export type ToolGatewaySiteConsentReview = {
  kind: "generic" | "gmail";
  email?: {
    from: string;
    to: string;
    cc: string;
    bcc: string;
    /** Where replies go instead of `from`, when the message says so. */
    replyTo?: string;
    subject: string;
    attachments: number;
  };
};

export type ToolGatewaySiteConsentResponse = {
  version: 1;
  accounts: ToolGatewaySiteConsentAccount[];
  selected: ToolGatewayIdentity | null;
  review: ToolGatewaySiteConsentReview | null;
  connect: { capabilityId: string | null; name: string; providerDomain: string } | null;
};

/**
 * What the current viewer can do with a Site's declared tool, asked before
 * anything runs. Advisory: every call is still checked in full.
 *
 * - `ready`: it runs when called (`confirm` says whether it may still ask).
 * - `confirm`: it runs after the viewer confirms in the Opengeni frame.
 * - `choose_account`: the viewer picks one of several accounts in the frame.
 * - `connect`: the viewer has no account for it yet; the frame offers Connect.
 * - `reconnect`: the viewer's account for it must sign in again.
 * - `grant`: the viewer's account must allow more access (`scopes`) first.
 * - `blocked`: tool permissions block it on this account.
 * - `open_in_opengeni`: it needs the viewer in Opengeni (a published address has no frame).
 * - `unavailable`: it can't run for this viewer on this Site; `unavailableReason`
 *   `account` means the connected account can't run it, whatever it signs in with.
 */
export type ToolGatewaySiteReadinessState =
  | "ready"
  | "confirm"
  | "choose_account"
  | "connect"
  | "reconnect"
  | "grant"
  | "blocked"
  | "open_in_opengeni"
  | "unavailable";

export type ToolGatewaySiteReadinessTool = {
  /** The target as it was asked for. */
  target: ToolGatewayTarget;
  state: ToolGatewaySiteReadinessState;
  /**
   * Whether a call asks first: `never`, `always`, `remembered` (the viewer
   * chose "Always allow" for it on this Site) or `maybe` (it depends on the
   * call or on the provider).
   */
  confirm: "never" | "always" | "remembered" | "maybe";
  /** The account it runs as, when one is known. */
  runsAs: { connector: string; account: string; shared: boolean } | null;
  /** The connector it uses ("Gmail"), when it uses one. */
  connector: string | null;
  /** The access a `grant` asks the account for. */
  scopes?: string[];
  /** `account`: the connected account can't run it (its access is fixed). */
  unavailableReason?: "account";
};

export type ToolGatewaySiteReadinessRequest = {
  targets: ToolGatewayTarget[];
  siteArtifactId: string;
  siteVersionId: string;
};

export type ToolGatewaySiteReadinessResponse = {
  version: 1;
  /** One entry per requested target, in order. */
  tools: ToolGatewaySiteReadinessTool[];
};

/**
 * One item of an App's (Site's) connect card: a connector the viewer has no
 * account for yet (`connect`), or an account of theirs that must sign in
 * again or allow more access (`reconnect`). Host data: Site code receives
 * `OpenGeniSiteConnectionNeed` instead, without ids or addresses.
 */
export type ToolGatewaySiteSetupItem = {
  /** Stable for this viewer, connector and account (the card's dismissal key). */
  key: string;
  action: "connect" | "reconnect";
  connector: string;
  capabilityId: string | null;
  connectionId: string | null;
  account: string | null;
  shared: boolean;
  /**
   * Set on `connect` when the connector takes an API key, not a sign-in: the
   * workspace connects it once with a shared key from a vault. `add`: the
   * viewer is a workspace admin and can add it; `ask_admin`: they can't, so
   * the item only says to ask one.
   */
  sharedKey?: "add" | "ask_admin";
  /** The App's declared tools that wait on it. */
  tools: ToolGatewayIdentity[];
  /** On a published App: the App in Opengeni with this connect dialog open. */
  openUrl: string | null;
};

export type ToolGatewaySiteSetupRequest = { siteArtifactId: string; siteVersionId: string };

export type ToolGatewaySiteSetupResponse = { version: 1; items: ToolGatewaySiteSetupItem[] };

/** Remove every "Always allow for this Site" choice the caller made on one Site (host code only). */
export type ToolGatewaySiteAllowancesResetRequest = {
  siteArtifactId: string;
  siteVersionId: string;
};

export type ToolGatewaySiteAllowancesResetResponse = { version: 1; removed: number };

export type ToolGatewayManifestRequest = {
  identities: ToolGatewayIdentity[];
  siteArtifactId?: string;
  siteVersionId?: string;
};

export type ToolGatewayManifestResponse = {
  version: 1;
  digest: string;
  tools: ToolGatewayResolvedTool[];
};

export type ToolGatewayDeclarationsResponse = {
  catalogDigest: string;
  moduleSpecifier: string;
  source: string;
};
