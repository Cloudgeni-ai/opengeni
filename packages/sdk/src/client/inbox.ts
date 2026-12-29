import type {
  InboxItem,
  InboxSettings,
  ListInboxResponse,
  McpConnectionDecision,
  McpConnectionRequest,
  MemberNotificationsSetting,
  SessionInboxMute,
  UpdateInboxItemInput,
  WorkspaceAttentionCounts,
} from "../types";
import { GoalsApi } from "./goals";
import { sessionPath } from "./requests";

/** The inbox, notification settings and MCP connection requests. @internal */
export class InboxApi extends GoalsApi {
  /**
   * How many things in this workspace need the caller (connections to sign in
   * to again, automations that are failing), each counting only what the
   * caller may fix. Servers that predate it answer 404.
   */
  async getWorkspaceAttentionCounts(workspaceId: string): Promise<WorkspaceAttentionCounts> {
    return await this.requestJson<WorkspaceAttentionCounts>(
      "GET",
      `/v1/workspaces/${workspaceId}/attention-counts`,
    );
  }

  /** The pending sign-in an agent started; read by the web app's sign-in page. */
  async getMcpConnectionRequest(requestToken: string): Promise<McpConnectionRequest> {
    return await this.requestJson<McpConnectionRequest>(
      "GET",
      `/v1/mcp-connections/requests/${encodeURIComponent(requestToken)}`,
    );
  }

  /** Allow or deny an agent's sign-in. Returns where to send the browser next. */
  async answerMcpConnectionRequest(
    requestToken: string,
    decision: McpConnectionDecision,
  ): Promise<{ redirectTo: string }> {
    return await this.requestJson<{ redirectTo: string }>(
      "POST",
      `/v1/mcp-connections/requests/${encodeURIComponent(requestToken)}`,
      decision,
    );
  }

  /**
   * What waits on the signed-in person across their workspaces, newest first.
   * Pass a workspace to see only its items.
   */
  async listInbox(options: { workspaceId?: string } = {}): Promise<ListInboxResponse> {
    const query = options.workspaceId
      ? `?workspaceId=${encodeURIComponent(options.workspaceId)}`
      : "";
    return await this.requestJson<ListInboxResponse>("GET", `/v1/inbox${query}`);
  }

  /** Mark an item seen, snooze it, or dismiss it. */
  async updateInboxItem(itemId: InboxItem["id"], input: UpdateInboxItemInput): Promise<void> {
    await this.requestJson<unknown>(
      "PATCH",
      `/v1/inbox/items/${encodeURIComponent(itemId)}`,
      input,
    );
  }

  async getInboxSettings(): Promise<InboxSettings> {
    return await this.requestJson<InboxSettings>("GET", "/v1/inbox/settings");
  }

  async updateInboxSettings(input: InboxSettings): Promise<InboxSettings> {
    return await this.requestJson<InboxSettings>("PUT", "/v1/inbox/settings", input);
  }

  /** Whether other members' agents may notify the signed-in person in this workspace. */
  async getMemberNotifications(workspaceId: string): Promise<MemberNotificationsSetting> {
    return await this.requestJson<MemberNotificationsSetting>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox/member-notifications`,
    );
  }

  /** Let other members' agents notify the signed-in person in this workspace, or stop them. */
  async updateMemberNotifications(
    workspaceId: string,
    input: MemberNotificationsSetting,
  ): Promise<MemberNotificationsSetting> {
    return await this.requestJson<MemberNotificationsSetting>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox/member-notifications`,
      input,
    );
  }

  /** Whether the signed-in person muted this session's replies. */
  async getSessionInboxMute(workspaceId: string, sessionId: string): Promise<SessionInboxMute> {
    return await this.requestJson<SessionInboxMute>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/inbox-mute`,
    );
  }

  /**
   * Mute or unmute this session's replies for the signed-in person. Its
   * notifications, questions and approvals still arrive.
   */
  async setSessionInboxMute(
    workspaceId: string,
    sessionId: string,
    input: SessionInboxMute,
  ): Promise<SessionInboxMute> {
    return await this.requestJson<SessionInboxMute>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/inbox-mute`,
      input,
    );
  }
}
