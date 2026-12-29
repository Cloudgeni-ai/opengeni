import type {
  CancelSessionBackgroundCommandResult,
  SessionBackgroundCommandListResponse,
  WorkspaceBackgroundCommandListResponse,
} from "../types";
import { ApiKeysApi } from "./api-keys";
import type { OpenGeniRequestOptions } from "./options";
import { sessionPath } from "./requests";

/** Background commands of a session or a workspace. @internal */
export class BackgroundCommandsApi extends ApiKeysApi {
  /** Running and stopping commands only; settled results remain in session history. */
  async listSessionBackgroundCommands(
    workspaceId: string,
    sessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<SessionBackgroundCommandListResponse> {
    return await this.requestJson<SessionBackgroundCommandListResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/background-commands`,
      undefined,
      {},
      options,
    );
  }

  /** @internal Console-only workspace projection; cancellation uses the ordinary session path. */
  async listWorkspaceBackgroundCommands(
    workspaceId: string,
    options: OpenGeniRequestOptions & { cursor?: string } = {},
  ): Promise<WorkspaceBackgroundCommandListResponse> {
    const response = await this.requestJson<WorkspaceBackgroundCommandListResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions`,
      undefined,
      {
        view: "running_commands",
        ...(options.cursor ? { cursor: options.cursor } : {}),
      },
      options,
    );
    // An older server ignores the view and returns ordinary sessions. Never
    // present that incompatible response as a plausible empty command list.
    if (!response || !Array.isArray(response.commands) || !("nextCursor" in response))
      throw new Error("This server does not support the workspace running commands view.");
    return response;
  }

  async cancelSessionBackgroundCommand(
    workspaceId: string,
    sessionId: string,
    commandId: string,
  ): Promise<CancelSessionBackgroundCommandResult> {
    return await this.requestJson<CancelSessionBackgroundCommandResult>(
      "DELETE",
      `${sessionPath(workspaceId, sessionId)}/background-commands/${commandId}`,
    );
  }
}
