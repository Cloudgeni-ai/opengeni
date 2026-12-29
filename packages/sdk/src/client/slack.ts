import type {
  CreateSlackAgentRequest,
  SlackAgentChannelListResponse,
  SlackAgentIntroRequest,
  SlackAgentIntroResponse,
  SlackAgentListResponse,
  SlackAgentResponse,
  SlackAgentUpdatePreviewRequest,
  SlackAgentUpdatePreviewResponse,
  SlackAgentUpdateSettings,
  UpdateSlackAgentRequest,
  UpdateSlackAgentUpdateSettingsRequest,
} from "@opengeni/contracts";
import type {
  ApproveSlackUserLinkAccessRequest,
  AvailableOpenGeniSlackBots,
  ListSlackInstallationBindingsResponse,
  ListSlackUserLinkAccessRequestsResponse,
  OpenGeniSlackAppSetup,
  OpenGeniSlackBotInstallRequest,
  OpenGeniSlackBotInstallStart,
  OpenGeniSlackBotOrganizationAccess,
  PrepareSlackUserLinkAccessRequest,
  SlackChannelRouteListResponse,
  SlackInstallationBinding,
  SlackReactionChannelListResponse,
  SlackUserLinkAccessMutationRequest,
  SlackUserLinkAccessRequest,
  UpdateOpenGeniSlackBotOrganizationAccess,
  UpdateSlackChannelRoutesRequest,
} from "../types";
import { SkillsApi } from "./skills";

/**
 * Which Slack installation a legacy Slack agent call is for. The Slack agent
 * list shows an agent once per installation; pass that record's
 * `connectionId`. Channels and intros of an agent in several installations
 * need it (`slack_agent_installation_required`) unless exactly one of them
 * belongs to the path workspace; other calls act on the
 * agent itself and only use it to pick which record they return.
 */
export type SlackAgentInstallationOptions = {
  connectionId?: string;
};

function slackAgentInstallationQuery(
  options: SlackAgentInstallationOptions,
  extra: Record<string, string> = {},
): string {
  const query = new URLSearchParams(extra);
  if (options.connectionId) query.set("connectionId", options.connectionId);
  const text = query.toString();
  return text ? `?${text}` : "";
}

/** Slack bots, their channels and routes, and links between Slack users and members. @internal */
export class SlackApi extends SkillsApi {
  /** Exchange one signed Slack bearer for durable, token-free continuation state. */
  async prepareSlackUserLinkAccess(
    workspaceId: string,
    request: PrepareSlackUserLinkAccessRequest,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/user-link-intents`,
      request,
    );
  }

  async getSlackUserLinkAccess(
    workspaceId: string,
    requestId: string,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/slack/user-link-intents/${requestId}`,
    );
  }

  async requestSlackUserLinkWorkspaceAccess(
    workspaceId: string,
    requestId: string,
    request: SlackUserLinkAccessMutationRequest,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/user-link-intents/${requestId}/request-access`,
      request,
    );
  }

  /**
   * Link the request's Slack account once the person confirmed it (offered as
   * `canLink`, naming the account in `slackAccountLabel`). Preparing a request
   * never links it; this confirmation is required for every link.
   */
  async linkSlackUserAsOrganizationMember(
    workspaceId: string,
    requestId: string,
    request: SlackUserLinkAccessMutationRequest,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/user-link-intents/${requestId}/link`,
      request,
    );
  }

  async cancelSlackUserLinkAccess(
    workspaceId: string,
    requestId: string,
    request: SlackUserLinkAccessMutationRequest,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/user-link-intents/${requestId}/cancel`,
      request,
    );
  }

  async listSlackUserLinkAccessRequests(
    workspaceId: string,
  ): Promise<SlackUserLinkAccessRequest[]> {
    const response = await this.requestJson<ListSlackUserLinkAccessRequestsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/members/access-requests/slack`,
    );
    return response.requests;
  }

  async approveSlackUserLinkAccessRequest(
    workspaceId: string,
    requestId: string,
    request: ApproveSlackUserLinkAccessRequest,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "POST",
      `/v1/workspaces/${workspaceId}/members/access-requests/slack/${requestId}/approve`,
      request,
    );
  }

  async denySlackUserLinkAccessRequest(
    workspaceId: string,
    requestId: string,
    request: SlackUserLinkAccessMutationRequest,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "POST",
      `/v1/workspaces/${workspaceId}/members/access-requests/slack/${requestId}/deny`,
      request,
    );
  }

  /** List the secret-free Slack team -> Opengeni tenant routing authority. */
  async listSlackInstallationBindings(workspaceId: string): Promise<SlackInstallationBinding[]> {
    const response = await this.requestJson<ListSlackInstallationBindingsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/connections/slack-bot/bindings`,
    );
    return response.bindings;
  }

  /** List verified local and explicitly organization-shared bots, excluding personal accounts. */
  async listAvailableOpenGeniSlackBots(workspaceId: string): Promise<AvailableOpenGeniSlackBots> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/connections/slack-bot/available`);
  }

  /** For an admin of a self-hosted install without a Slack app: how to create one. */
  async getOpenGeniSlackAppSetup(workspaceId: string): Promise<OpenGeniSlackAppSetup> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/connections/slack-bot/app-setup`);
  }

  /** Read configured sharing independently of installation credential health. */
  async getOpenGeniSlackBotOrganizationAccess(
    workspaceId: string,
    connectionId: string,
  ): Promise<OpenGeniSlackBotOrganizationAccess> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/slack-bot/organization-access`,
    );
  }

  /** An organization administrator may share an installed bot with authorized workspaces. */
  async setOpenGeniSlackBotOrganizationAccess(
    workspaceId: string,
    connectionId: string,
    request: UpdateOpenGeniSlackBotOrganizationAccess,
  ): Promise<OpenGeniSlackBotOrganizationAccess> {
    return this.requestJson(
      "PUT",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/slack-bot/organization-access`,
      request,
    );
  }

  /** Start the public Slack installation flow for the workspace-shared Opengeni bot. */
  async startOpenGeniSlackBotInstall(
    workspaceId: string,
    request: OpenGeniSlackBotInstallRequest = {},
  ): Promise<OpenGeniSlackBotInstallStart> {
    return await this.requestJson<OpenGeniSlackBotInstallStart>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/slack-bot/install`,
      request,
    );
  }

  async listOpenGeniSlackReactionChannels(
    workspaceId: string,
    connectionId: string,
    cursor?: string,
  ): Promise<SlackReactionChannelListResponse> {
    const query = new URLSearchParams({ connectionId });
    if (cursor) query.set("cursor", cursor);
    return await this.requestJson<SlackReactionChannelListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/slack/reaction-channels?${query}`,
    );
  }

  async listOpenGeniSlackChannelRoutes(
    workspaceId: string,
    connectionId: string,
  ): Promise<SlackChannelRouteListResponse> {
    const query = new URLSearchParams({ connectionId });
    return await this.requestJson<SlackChannelRouteListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/slack/channel-routes?${query}`,
    );
  }

  async updateOpenGeniSlackChannelRoutes(
    workspaceId: string,
    request: UpdateSlackChannelRoutesRequest,
  ): Promise<void> {
    await this.requestJson<{ ok: boolean }>(
      "PUT",
      `/v1/workspaces/${workspaceId}/integrations/slack/channel-routes`,
      request,
    );
  }

  /** Every Slack agent in the workspace's organization. Any member may read them. */
  async listOpenGeniSlackAgents(workspaceId: string): Promise<SlackAgentListResponse> {
    return await this.requestJson<SlackAgentListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/slack/agents`,
    );
  }

  /** Create a Slack agent that always works in `workspaceId`. */
  async createOpenGeniSlackAgent(
    workspaceId: string,
    request: CreateSlackAgentRequest,
  ): Promise<SlackAgentResponse> {
    return await this.requestJson<SlackAgentResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/agents`,
      request,
    );
  }

  /** Change a Slack agent; `workspaceId` is the workspace the agent works in. */
  async updateOpenGeniSlackAgent(
    workspaceId: string,
    agentId: string,
    request: UpdateSlackAgentRequest,
    options: SlackAgentInstallationOptions = {},
  ): Promise<SlackAgentResponse> {
    return await this.requestJson<SlackAgentResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/integrations/slack/agents/${encodeURIComponent(agentId)}${slackAgentInstallationQuery(options)}`,
      request,
    );
  }

  /** Delete a Slack agent; `workspaceId` is the workspace the agent works in. */
  async deleteOpenGeniSlackAgent(
    workspaceId: string,
    agentId: string,
    options: SlackAgentInstallationOptions = {},
  ): Promise<{ deleted: boolean }> {
    return await this.requestJson<{ deleted: boolean }>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/integrations/slack/agents/${encodeURIComponent(agentId)}${slackAgentInstallationQuery(options)}`,
    );
  }

  /** Slack channels the Opengeni app is already in, where the agent can be introduced. */
  async listOpenGeniSlackAgentChannels(
    workspaceId: string,
    agentId: string,
    cursor?: string,
    options: SlackAgentInstallationOptions = {},
  ): Promise<SlackAgentChannelListResponse> {
    const query = slackAgentInstallationQuery(options, cursor ? { cursor } : {});
    return await this.requestJson<SlackAgentChannelListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/slack/agents/${encodeURIComponent(agentId)}/channels${query}`,
    );
  }

  /** Post a short intro of the agent in each chosen channel. */
  async postOpenGeniSlackAgentIntro(
    workspaceId: string,
    agentId: string,
    request: SlackAgentIntroRequest,
    options: SlackAgentInstallationOptions = {},
  ): Promise<SlackAgentIntroResponse> {
    return await this.requestJson<SlackAgentIntroResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/agents/${encodeURIComponent(agentId)}/intro${slackAgentInstallationQuery(options)}`,
      request,
    );
  }

  /** Update messages about Slack agents for one Slack installation. */
  async getOpenGeniSlackAgentUpdateSettings(
    workspaceId: string,
    connectionId: string,
  ): Promise<SlackAgentUpdateSettings> {
    return await this.requestJson<SlackAgentUpdateSettings>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/slack/agent-updates?connectionId=${encodeURIComponent(connectionId)}`,
    );
  }

  /** An organization admin turns update messages on or off, or limits them to channel posts. */
  async setOpenGeniSlackAgentUpdateSettings(
    workspaceId: string,
    request: UpdateSlackAgentUpdateSettingsRequest,
  ): Promise<SlackAgentUpdateSettings> {
    return await this.requestJson<SlackAgentUpdateSettings>(
      "PUT",
      `/v1/workspaces/${workspaceId}/integrations/slack/agent-updates`,
      request,
    );
  }

  /** An organization admin sends one update message to their own linked Slack account now. */
  async previewOpenGeniSlackAgentUpdate(
    workspaceId: string,
    request: SlackAgentUpdatePreviewRequest,
  ): Promise<SlackAgentUpdatePreviewResponse> {
    return await this.requestJson<SlackAgentUpdatePreviewResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/agent-updates/preview`,
      request,
    );
  }
}
