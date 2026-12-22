import type {
  ActivateAgentSetupRequest,
  ActivateAgentSetupResponse,
  Agent,
  AgentChatsFilter,
  AgentListFilter,
  AgentReadinessListResponse,
  AgentResponse,
  AgentSetup,
  AgentSetupResponse,
  AgentSlackAvailabilityResponse,
  AgentSlackChannelListResponse,
  AgentSlackIntroRequest,
  AgentSlackIntroResponse,
  AgentSummary,
  AgentTemplate,
  AutomationTemplateResponse,
  BotTemplateResponse,
  CreateAgentFromTemplateRequest,
  CreateAgentRequest,
  CreateAutomationTemplateRequest,
  CreateBotTemplateRequest,
  DeleteAgentResponse,
  ListAgentChatsResponse,
  ListAgentCloudIdentitiesResponse,
  ListAgentRevisionsResponse,
  ListAgentSlackInstallsResponse,
  ListAgentTemplatesResponse,
  ListAgentsResponse,
  ListAutomationTemplatesResponse,
  ListBotTemplatesResponse,
  PutAgentSlackAvailabilityRequest,
  SetupConnectionRequest,
  SetupConnectionRequestResponse,
  SetupReadiness,
  SetupReadinessResponse,
  UpdateAgentRequest,
  UpdateAgentSetupRequest,
  UpdateAutomationTemplateRequest,
  UpdateBotTemplateRequest,
  WorkspaceAutomationTemplate,
  WorkspaceBotTemplate,
} from "@opengeni/contracts";
import { AccountApi } from "./account";

/** Agents, with their templates, revisions, chats and Slack availability, and automation and bot templates. @internal */
export class AgentsApi extends AccountApi {
  // Templates saved in a workspace, for anyone in it to start an automation
  // from. Using one fills the automation form; nothing is created until the
  // automation is saved. Whoever saved one, or an admin, can change it.

  async listAutomationTemplates(workspaceId: string): Promise<WorkspaceAutomationTemplate[]> {
    const response = await this.requestJson<ListAutomationTemplatesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/automation-templates`,
    );
    return response.templates;
  }

  async createAutomationTemplate(
    workspaceId: string,
    request: CreateAutomationTemplateRequest,
  ): Promise<WorkspaceAutomationTemplate> {
    const response = await this.requestJson<AutomationTemplateResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/automation-templates`,
      request,
    );
    return response.template;
  }

  async updateAutomationTemplate(
    workspaceId: string,
    templateId: string,
    request: UpdateAutomationTemplateRequest,
  ): Promise<WorkspaceAutomationTemplate> {
    const response = await this.requestJson<AutomationTemplateResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/automation-templates/${templateId}`,
      request,
    );
    return response.template;
  }

  async deleteAutomationTemplate(workspaceId: string, templateId: string): Promise<void> {
    await this.requestJson<unknown>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/automation-templates/${templateId}`,
    );
  }

  // A bot is a long-lived chat with a name, description and avatar. A bot
  // template is a saved starting point for one: starting from it opens a new
  // chat whose first message is the template's setup instructions. Whoever
  // saved one, or an admin, can change it.

  async listBotTemplates(workspaceId: string): Promise<WorkspaceBotTemplate[]> {
    const response = await this.requestJson<ListBotTemplatesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/bot-templates`,
    );
    return response.templates;
  }

  async getBotTemplate(workspaceId: string, templateId: string): Promise<WorkspaceBotTemplate> {
    const response = await this.requestJson<BotTemplateResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/bot-templates/${templateId}`,
    );
    return response.template;
  }

  async createBotTemplate(
    workspaceId: string,
    request: CreateBotTemplateRequest,
  ): Promise<WorkspaceBotTemplate> {
    const response = await this.requestJson<BotTemplateResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/bot-templates`,
      request,
    );
    return response.template;
  }

  async updateBotTemplate(
    workspaceId: string,
    templateId: string,
    request: UpdateBotTemplateRequest,
  ): Promise<WorkspaceBotTemplate> {
    const response = await this.requestJson<BotTemplateResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/bot-templates/${templateId}`,
      request,
    );
    return response.template;
  }

  async deleteBotTemplate(workspaceId: string, templateId: string): Promise<void> {
    await this.requestJson<unknown>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/bot-templates/${templateId}`,
    );
  }

  // An agent is a name, icon and description, standing Instructions every one
  // of its chats follows, an optional First message the app puts in the
  // composer, and an optional Memory. It lives in one workspace, is Only me or
  // shared with that workspace, and can also be available in Slack. Bot
  // templates and Slack agents are agents too (same ids); their endpoints
  // keep working. Start a chat with one through `createSession({ agentId })`.
  // Console (organization) agents are separate: see `organizationAgents`.

  /**
   * The workspace's own agents (made in the app). Console (organization)
   * agents are not listed here: use
   * `organizationAgents(client, organizationId).list()` from
   * `@opengeni/sdk/organization-agents`, and name one with `agent` on
   * `createSession`.
   */
  async listAgents(
    workspaceId: string,
    options: { filter?: AgentListFilter } = {},
  ): Promise<AgentSummary[]> {
    const query = options.filter ? `?${new URLSearchParams({ filter: options.filter })}` : "";
    const response = await this.requestJson<ListAgentsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents${query}`,
    );
    return response.agents;
  }

  /**
   * One of the workspace's own agents. For a Console (organization) agent use
   * `organizationAgents(client, organizationId).get(idOrKey)`.
   */
  async getAgent(workspaceId: string, agentId: string): Promise<Agent> {
    const response = await this.requestJson<AgentResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}`,
    );
    return response.agent;
  }

  async createAgent(workspaceId: string, request: CreateAgentRequest): Promise<Agent> {
    const response = await this.requestJson<AgentResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/agents`,
      request,
    );
    return response.agent;
  }

  /** Changes only what the request names, at `expectedVersion`. */
  async updateAgent(
    workspaceId: string,
    agentId: string,
    request: UpdateAgentRequest,
  ): Promise<Agent> {
    const response = await this.requestJson<AgentResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}`,
      request,
    );
    return response.agent;
  }

  /** Ready-made agents people can add ("Add an agent"). */
  async listAgentTemplates(workspaceId: string): Promise<AgentTemplate[]> {
    const response = await this.requestJson<ListAgentTemplatesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agent-templates`,
    );
    return response.templates;
  }

  /**
   * A guided agent setup kept on its chat: the choice and its revision, and
   * the agent (and trigger) it turns on. 404 `agent_setup_not_found` for
   * any other chat.
   */
  async getAgentSetup(workspaceId: string, sessionId: string): Promise<AgentSetup> {
    const response = await this.requestJson<AgentSetupResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/sessions/${encodeURIComponent(sessionId)}/agent-setup`,
    );
    return response.setup;
  }

  /**
   * Saves a changed choice or plan at `expectedRevision`; a field left out is
   * kept. 409 `agent_setup_revision_conflict` when another view saved first.
   * Only the person who started the setup may.
   */
  async updateAgentSetup(
    workspaceId: string,
    sessionId: string,
    request: UpdateAgentSetupRequest,
  ): Promise<AgentSetup> {
    const response = await this.requestJson<AgentSetupResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/sessions/${encodeURIComponent(sessionId)}/agent-setup`,
      request,
    );
    return response.setup;
  }

  /**
   * Turns a ready-made agent's setup on: its one agent and, when given, its
   * one trigger. Safe to call again, from any view.
   */
  async activateAgentSetup(
    workspaceId: string,
    sessionId: string,
    request: ActivateAgentSetupRequest,
  ): Promise<ActivateAgentSetupResponse> {
    return await this.requestJson<ActivateAgentSetupResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/sessions/${encodeURIComponent(sessionId)}/agent-setup/activate`,
      request,
    );
  }

  /** Add a ready-made agent. Its suggested triggers are not created. */
  async createAgentFromTemplate(
    workspaceId: string,
    templateKey: string,
    request: CreateAgentFromTemplateRequest = {},
  ): Promise<Agent> {
    const response = await this.requestJson<AgentResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/agent-templates/${encodeURIComponent(templateKey)}/agents`,
      request,
    );
    return response.agent;
  }

  /**
   * Readiness of a ready-made agent before it is added: each connection it
   * uses, whether the caller already has it on, whether they may connect it,
   * and what keeps it off, in words. `trigger` names the suggested trigger
   * that will be turned on (default: its first); a trigger on GitHub events
   * needs the workspace's GitHub App.
   */
  async getAgentTemplateReadiness(
    workspaceId: string,
    templateKey: string,
    options: { trigger?: string | undefined } = {},
  ): Promise<SetupReadiness> {
    const query = options.trigger ? `?trigger=${encodeURIComponent(options.trigger)}` : "";
    const response = await this.requestJson<SetupReadinessResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agent-templates/${encodeURIComponent(templateKey)}/readiness${query}`,
    );
    return response.readiness;
  }

  /**
   * Readiness of an agent for the caller. An agent added from a ready-made one
   * needs its required connections before a trigger can be turned on.
   */
  async getAgentReadiness(workspaceId: string, agentId: string): Promise<SetupReadiness> {
    const response = await this.requestJson<SetupReadinessResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/readiness`,
    );
    return response.readiness;
  }

  /**
   * Asks the workspace's admins, in their inbox, to connect something a setup
   * needs ("Ask an admin" on the Enable page). `returnPath` is the Enable step
   * they open. Asking again never asks twice; `unavailable` means no admin
   * could be asked here, so share a link instead.
   */
  async requestSetupConnection(
    workspaceId: string,
    request: SetupConnectionRequest,
  ): Promise<SetupConnectionRequestResponse> {
    return await this.requestJson<SetupConnectionRequestResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/setup-connection-requests`,
      request,
    );
  }

  /**
   * The workspace's cloud identities an agent can choose in its Can use
   * (`cloudIdentities`), by name. Any member can read them.
   */
  async listAgentCloudIdentities(
    workspaceId: string,
  ): Promise<ListAgentCloudIdentitiesResponse["identities"]> {
    const response = await this.requestJson<ListAgentCloudIdentitiesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/cloud-identities`,
    );
    return response.identities;
  }

  /** Readiness of every agent the caller can see, read in one request (the Agents list). */
  async listAgentReadiness(workspaceId: string): Promise<AgentReadinessListResponse["agents"]> {
    const response = await this.requestJson<AgentReadinessListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/readiness`,
    );
    return response.agents;
  }

  /** Deletes the agent. Its chats stay and continue as ordinary chats. */
  async deleteAgent(workspaceId: string, agentId: string): Promise<DeleteAgentResponse> {
    return await this.requestJson<DeleteAgentResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}`,
    );
  }

  /** Saved versions of the agent's Instructions and First message, newest first. */
  async listAgentRevisions(
    workspaceId: string,
    agentId: string,
    options: { cursor?: string; limit?: number } = {},
  ): Promise<ListAgentRevisionsResponse> {
    const query = new URLSearchParams();
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<ListAgentRevisionsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/revisions${suffix}`,
    );
  }

  /** The agent's chats, newest first: the reader's own, or everyone's they can open. */
  async listAgentChats(
    workspaceId: string,
    agentId: string,
    options: {
      filter?: AgentChatsFilter;
      /** Only open chats that are with the agent itself: no Slack threads that only mentioned it, no cancelled chats. */
      direct?: boolean;
      cursor?: string;
      limit?: number;
    } = {},
  ): Promise<ListAgentChatsResponse> {
    const query = new URLSearchParams();
    if (options.filter) query.set("filter", options.filter);
    if (options.direct) query.set("direct", "true");
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<ListAgentChatsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/chats${suffix}`,
    );
  }

  /** The linked Slack workspaces, how the agent is available in each, or why it isn't. */
  async listAgentSlackInstalls(
    workspaceId: string,
    agentId: string,
  ): Promise<ListAgentSlackInstallsResponse> {
    return await this.requestJson<ListAgentSlackInstallsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/slack`,
    );
  }

  /** Change how a shared agent is available in one Slack workspace (open use). */
  async putAgentSlackAvailability(
    workspaceId: string,
    agentId: string,
    connectionId: string,
    request: PutAgentSlackAvailabilityRequest = {},
  ): Promise<AgentSlackAvailabilityResponse> {
    return await this.requestJson<AgentSlackAvailabilityResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/slack/${encodeURIComponent(connectionId)}`,
      request,
    );
  }

  /**
   * @deprecated A shared agent is available in every linked Slack workspace, so
   * this answers 409 `agent_slack_always_available`. Make the agent Only me
   * (`updateAgent`) to take it out of Slack.
   */
  async deleteAgentSlackAvailability(
    workspaceId: string,
    agentId: string,
    connectionId: string,
  ): Promise<AgentSlackAvailabilityResponse> {
    return await this.requestJson<AgentSlackAvailabilityResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/slack/${encodeURIComponent(connectionId)}`,
    );
  }

  /** Slack channels the Opengeni app is in, where the agent can be introduced. */
  async listAgentSlackChannels(
    workspaceId: string,
    agentId: string,
    connectionId: string,
    cursor?: string,
  ): Promise<AgentSlackChannelListResponse> {
    const query = cursor ? `?${new URLSearchParams({ cursor })}` : "";
    return await this.requestJson<AgentSlackChannelListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/slack/${encodeURIComponent(connectionId)}/channels${query}`,
    );
  }

  /** Post a short intro of the agent, under its name, in each chosen channel. */
  async postAgentSlackIntro(
    workspaceId: string,
    agentId: string,
    connectionId: string,
    request: AgentSlackIntroRequest,
  ): Promise<AgentSlackIntroResponse> {
    return await this.requestJson<AgentSlackIntroResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/slack/${encodeURIComponent(connectionId)}/intro`,
      request,
    );
  }
}
