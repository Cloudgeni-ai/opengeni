import type {
  CreateScheduledTaskRequest,
  HiddenChatScheduledTask,
  PrivateScheduledTaskSummary,
  RefreshScheduledTaskAccessRequest,
  ScheduledTask,
  ScheduledTaskAccessAttention,
  ScheduledTaskRun,
  SlackReactionChannelListResponse,
  UpdateScheduledTaskRequest,
} from "../types";
import { SandboxApi } from "./sandbox";

function normalizeScheduledTaskMachineTarget<
  T extends CreateScheduledTaskRequest | UpdateScheduledTaskRequest,
>(request: T): T {
  if (!("agentConfig" in request) || !request.agentConfig?.machineTarget) {
    return request;
  }
  const { workingDir, ...machineTarget } = request.agentConfig.machineTarget;
  if (workingDir === undefined) {
    return request;
  }
  const normalizedWorkingDir = workingDir.trim();
  return {
    ...request,
    agentConfig: {
      ...request.agentConfig,
      machineTarget: {
        ...machineTarget,
        ...(normalizedWorkingDir ? { workingDir: normalizedWorkingDir } : {}),
      },
    },
  };
}

/** Scheduled tasks and their runs. @internal */
export class ScheduledTasksApi extends SandboxApi {
  async listScheduledTasks(
    workspaceId: string,
    options: {
      limit?: number;
      offset?: number;
      sessionId?: string;
      /** Only automations whose runs are chats with this agent. */
      agentId?: string;
      /**
       * Extra per-automation data to add to each one. `runSummary`: its recent
       * run history (`ScheduledTask.runSummary`). Servers that predate it
       * ignore it.
       */
      include?: ReadonlyArray<"runSummary">;
    } = {},
  ): Promise<ScheduledTask[]> {
    return await this.requestJson<ScheduledTask[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/scheduled-tasks`,
      undefined,
      {
        ...(options.offset !== undefined ? { offset: String(options.offset) } : {}),
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.agentId ? { agentId: options.agentId } : {}),
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
        ...(options.include?.length ? { include: options.include.join(",") } : {}),
      },
    );
  }

  async getScheduledTask(workspaceId: string, taskId: string): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "GET",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}`,
    );
  }

  /**
   * Channels a person may choose as a scheduled task's fixed Slack destination:
   * active, non-shared channels the selected Opengeni bot already belongs to.
   */
  async listScheduledTaskSlackChannels(
    workspaceId: string,
    connectionId: string,
    cursor?: string,
  ): Promise<SlackReactionChannelListResponse> {
    const query = new URLSearchParams({ connectionId });
    if (cursor) query.set("cursor", cursor);
    return await this.requestJson<SlackReactionChannelListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/scheduled-task-slack-channels?${query}`,
    );
  }

  async createScheduledTask(
    workspaceId: string,
    request: CreateScheduledTaskRequest,
  ): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "POST",
      `/v1/workspaces/${workspaceId}/scheduled-tasks`,
      normalizeScheduledTaskMachineTarget(request),
    );
  }

  async updateScheduledTask(
    workspaceId: string,
    taskId: string,
    request: UpdateScheduledTaskRequest,
  ): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}`,
      normalizeScheduledTaskMachineTarget(request),
    );
  }

  async pauseScheduledTask(workspaceId: string, taskId: string): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "POST",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}/pause`,
    );
  }

  /** Admins: other people's Only me schedules, as summaries without names or prompts. */
  async listPrivateScheduledTaskSummaries(
    workspaceId: string,
  ): Promise<{ schedules: PrivateScheduledTaskSummary[] }> {
    return await this.requestJson<{ schedules: PrivateScheduledTaskSummary[] }>(
      "GET",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/private-summaries`,
    );
  }

  /** Admins: pause someone else's Only me schedule. Only its owner can resume it. */
  async pausePrivateScheduledTask(
    workspaceId: string,
    taskId: string,
  ): Promise<PrivateScheduledTaskSummary> {
    return await this.requestJson<PrivateScheduledTaskSummary>(
      "POST",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/private-summaries/${taskId}/pause`,
    );
  }

  /**
   * Your own automations that continue a chat somebody else made Only me. They
   * are missing from `listScheduledTasks`; you can pause or delete them here.
   */
  async listHiddenChatScheduledTasks(
    workspaceId: string,
  ): Promise<{ schedules: HiddenChatScheduledTask[] }> {
    return await this.requestJson<{ schedules: HiddenChatScheduledTask[] }>(
      "GET",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/hidden-chat`,
    );
  }

  async pauseHiddenChatScheduledTask(workspaceId: string, taskId: string): Promise<void> {
    await this.requestJson<unknown>(
      "POST",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/hidden-chat/${taskId}/pause`,
    );
  }

  async deleteHiddenChatScheduledTask(workspaceId: string, taskId: string): Promise<void> {
    await this.requestJson<unknown>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/hidden-chat/${taskId}`,
    );
  }

  async resumeScheduledTask(workspaceId: string, taskId: string): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "POST",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}/resume`,
    );
  }

  /**
   * Fire the task immediately (manual trigger), independent of its schedule.
   * Pass a stable `triggerId` to make a retried trigger idempotent — the same
   * token charges once and starts one run. Omit it and each call is distinct.
   */
  async triggerScheduledTask(
    workspaceId: string,
    taskId: string,
    options: { triggerId?: string } = {},
  ): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "POST",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}/trigger`,
      options.triggerId ? { triggerId: options.triggerId } : undefined,
    );
  }

  async deleteScheduledTask(workspaceId: string, taskId: string): Promise<void> {
    await this.requestJson<unknown>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}`,
    );
  }

  async listScheduledTaskRuns(
    workspaceId: string,
    taskId: string,
    options: { limit?: number } = {},
  ): Promise<ScheduledTaskRun[]> {
    return await this.requestJson<ScheduledTaskRun[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}/runs`,
      undefined,
      {
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
      },
    );
  }

  /**
   * Re-freeze a task's connectors, connector accounts and Opengeni tool policy
   * with the signed-in caller's current authority. Pass the `executionDigest`
   * of the task whose `policyDrift` was reviewed; a changed task returns 409.
   */
  async refreshScheduledTaskAccess(
    workspaceId: string,
    taskId: string,
    request: RefreshScheduledTaskAccessRequest,
  ): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "POST",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}/refresh-access`,
      request,
    );
  }

  /** Schedules the caller can act on whose latest run could not use a connector. */
  async listScheduledTaskAccessAttention(
    workspaceId: string,
  ): Promise<ScheduledTaskAccessAttention[]> {
    const response = await this.requestJson<{
      tasks: ScheduledTaskAccessAttention[];
    }>("GET", `/v1/workspaces/${workspaceId}/scheduled-tasks/attention`);
    return response.tasks;
  }
}
