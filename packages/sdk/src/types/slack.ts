import type { ConnectionMetadata, ConnectionStatus } from "./connections";
import type { Permission } from "./permissions";

export type OpenGeniSlackBotInstallRequest = {
  /** Existing Opengeni Slack bot connection to reinstall in place. */
  connectionId?: string | undefined;
};

export type AvailableOpenGeniSlackBots = {
  connections: ConnectionMetadata[];
  organizationSharedConnectionIds: string[];
};

/** "Create Slack app" for a self-hosted install's admins; `open` only while
 * the deployment has no Slack app and opted in. */
export type OpenGeniSlackAppSetup = {
  open: boolean;
  /** Slack's create-from-manifest page with this deployment's manifest. */
  createUrl: string | null;
  /** The same manifest as JSON text, to paste into Slack by hand. */
  manifest: string | null;
  /** Deployment settings still to set, such as OPENGENI_SLACK_CLIENT_ID. */
  missingSettings: string[];
};

export type UpdateOpenGeniSlackBotOrganizationAccess = {
  enabled: boolean;
  workspaceIds?: string[] | null;
};

export type OpenGeniSlackBotOrganizationAccess = {
  enabled: boolean;
  generation: number;
  workspaceIds?: string[] | null;
};

export type OpenGeniSlackBotInstallStart = {
  authorizationUrl: string;
  expiresAt: string;
};

export type SlackInstallationBindingState = "active" | "quarantined";

export type SlackInstallationBinding = {
  id: string;
  accountId: string;
  accountName: string;
  workspaceId: string;
  workspaceName: string;
  connectionId: string;
  connectionStatus: ConnectionStatus;
  connectionVersion: number;
  slackTeamId: string;
  slackTeamName: string;
  botId: string;
  botUserId: string;
  botDisplayName: "Opengeni" | "Opengeni Staging" | "OpenGeni" | "OpenGeni Staging";
  state: SlackInstallationBindingState;
  quarantineReason: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type ListSlackInstallationBindingsResponse = {
  bindings: SlackInstallationBinding[];
};

export type SlackReactionChannel = {
  id: string;
  name: string | null;
  isPrivate: boolean;
};

export type SlackReactionChannelListResponse = {
  channels: SlackReactionChannel[];
  nextCursor: string | null;
};

export type SlackChannelRoute = {
  slackChannelId: string;
  targetWorkspaceId: string;
  targetWorkspaceName: string | null;
  /** Set when a Slack agent answers in this channel. */
  slackAgentId?: string | null | undefined;
  slackAgentName?: string | null | undefined;
  source: "picker" | "admin";
  updatedAt: string;
};

export type SlackChannelRouteListResponse = {
  routes: SlackChannelRoute[];
  routingEnabled: boolean;
};

export type UpdateSlackChannelRoutesRequest = {
  connectionId: string;
  routes: Array<{
    slackChannelId: string;
    targetWorkspaceId: string | null;
    /** A Slack agent working in `targetWorkspaceId`; omitted or null is plain Opengeni. */
    slackAgentId?: string | null | undefined;
  }>;
};

export type SlackUserLinkAccessRequestStatus =
  | "prepared"
  | "pending"
  | "completed"
  | "denied"
  | "cancelled"
  | "expired";

/** Token-free durable projection of one signed Slack identity-link intent. */
export type SlackUserLinkAccessRequest = {
  id: string;
  workspaceId: string;
  workspaceDisplayName: string | null;
  subjectLabel: string | null;
  status: SlackUserLinkAccessRequestStatus;
  version: number;
  expiresAt: string;
  requestedAt: string | null;
  decidedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * The Slack account this request links, shown to the person linking while
   * it is prepared so they see whose account it is, when Slack says who it is.
   */
  slackAccountLabel?: string | null | undefined;
  /**
   * Whether the person linking may link this Slack account now by confirming
   * it (`linkSlackUserAsOrganizationMember` with this request's `version`).
   * Preparing a request never links it.
   */
  canLink?: boolean | undefined;
  /**
   * @deprecated Use `canLink` and `slackAccountLabel`. Set when `canLink` is
   * true because the person is a member of the organization without access
   * to the workspace.
   */
  organizationMemberLink?: { slackAccountLabel: string | null } | null | undefined;
};

export type PrepareSlackUserLinkAccessRequest = {
  linkToken: string;
};

export type SlackUserLinkAccessMutationRequest = {
  expectedVersion: number;
  idempotencyKey: string;
};

export type ApproveSlackUserLinkAccessRequest = SlackUserLinkAccessMutationRequest & {
  role?: string | undefined;
  permissions: Permission[];
};

export type ListSlackUserLinkAccessRequestsResponse = {
  requests: SlackUserLinkAccessRequest[];
};
