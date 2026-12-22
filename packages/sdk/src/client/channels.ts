import type {
  Channel,
  CreateChannelRequest,
  ReorderChannelsRequest,
  Session,
  UpdateChannelRequest,
  UpdateSessionChannelRequest,
} from "../types";
import { CapabilitiesApi } from "./capabilities";
import { sessionPath } from "./requests";

/** Channels that organize a workspace's root sessions. @internal */
export class ChannelsApi extends CapabilitiesApi {
  // Workspace-shared rail organization for root sessions. sessions:read gates
  // list; sessions:create gates create / update / delete; sessions:control
  // gates re-filing a session.

  async listChannels(workspaceId: string): Promise<Channel[]> {
    return await this.requestJson<Channel[]>("GET", `/v1/workspaces/${workspaceId}/channels`);
  }

  async createChannel(workspaceId: string, request: CreateChannelRequest): Promise<Channel> {
    return await this.requestJson<Channel>(
      "POST",
      `/v1/workspaces/${workspaceId}/channels`,
      request,
    );
  }

  async updateChannel(
    workspaceId: string,
    channelId: string,
    request: UpdateChannelRequest,
  ): Promise<Channel> {
    return await this.requestJson<Channel>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/channels/${channelId}`,
      request,
    );
  }

  async reorderChannels(workspaceId: string, request: ReorderChannelsRequest): Promise<Channel[]> {
    return await this.requestJson<Channel[]>(
      "PUT",
      `/v1/workspaces/${workspaceId}/channels/order`,
      request,
    );
  }

  async deleteChannel(workspaceId: string, channelId: string): Promise<void> {
    await this.requestJson<unknown>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/channels/${channelId}`,
    );
  }

  /** Re-file a session into a channel (null = back to the unfiled inbox). */
  async updateSessionChannel(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionChannelRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/channel`,
      request,
    );
  }
}
