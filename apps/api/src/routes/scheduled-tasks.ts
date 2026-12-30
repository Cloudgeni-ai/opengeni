import { z } from "zod";
import {
  CreateScheduledTaskRequest,
  ListHiddenChatScheduledTasksResponse,
  ListPrivateScheduledTaskSummariesResponse,
  PrivateScheduledTaskSummary,
  RefreshScheduledTaskAccessRequest,
  ScheduledTaskSlackChannelId,
  ScheduledTaskSlackChannelListResponse,
  TriggerScheduledTaskRequest,
  UpdateScheduledTaskRequest,
  type AccessGrant,
} from "@opengeni/contracts";
import {
  getScheduledTaskBlockers,
  getScheduledTaskRunSummaries,
  getScheduledTaskIncludingDeleted,
  getScheduledTaskRevisionAuthoritySubject,
  listPrivateScheduledTaskSummaries,
  listScheduledTaskRuns,
  listScheduledTasks,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import type { ScheduledTask } from "@opengeni/contracts";
import { HTTPException } from "hono/http-exception";
import { withAgentScheduleTimeZone } from "../scheduled-task-time-zone";
import {
  hiddenChatScheduledTasksForOwner,
  isAuthenticatedPersonAuthorization,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requirePermission,
  resolveWorkspaceCatalogSettings,
  validateOpenGeniSlackBotConnectionSelection,
  type ScheduledTaskSlackChannelVerifier,
} from "@opengeni/core";
import {
  recordWorkspaceUsage,
  requireLimit,
  resolveScheduledTaskPreflightModel,
} from "@opengeni/core";
import type { ApiRouteDeps } from "@opengeni/core";

import {
  type ScheduledTaskRestoreState,
  createValidatedScheduledTask,
  manualScheduledTaskTriggerUsageKey,
  manualScheduledTaskTriggerWorkflowId,
  scheduledTaskToolsProvided,
  scheduledTaskForGrant,
  scheduledTaskRunForGrant,
  scheduledTaskTriggerToken,
  pauseScheduledTaskAsAdmin,
  pausePrivateScheduledTaskAsAdmin,
  resumeScheduledTaskAsAdmin,
  stopHiddenChatScheduledTaskAsOwner,
  scheduledTaskTogglesAsAdmin,
  requirePausableScheduledTask,
  requireVisibleScheduledTask,
  scheduledTaskAccess,
  scheduledTaskViewerForGrant,
  syncCreatedScheduledTask,
  syncUpdatedScheduledTask,
  updateScheduledTaskForApi,
  triggerScheduledTaskForGrant,
  manualScheduledTaskTriggerBillingOrigin,
  validateScheduledTaskMachineTarget,
  validateScheduledTaskTarget,
  validatedScheduledTaskUpdate,
  listScheduledTaskAccessAttention,
  refreshScheduledTaskAccess,
  scheduledTaskAccessSource,
  withScheduledTaskPolicyDrift,
  withScheduledTaskRunAccessFailures,
  withScheduledTaskAudience,
  withScheduledTaskEvents,
  withScheduledTaskRunEventOccurrences,
  privateSubjectForGrant,
} from "@opengeni/core";
import type { AccessGrantAuthorization } from "@opengeni/core";
import { boundedLimit } from "../http/common";
import { permissionsRequiredByFirstPartyTools } from "@opengeni/contracts";
import { createOpenGeniSlackBotInteractionClient } from "../integrations/slack-bot/create-client";
import { verifyScheduledTaskSlackChannel } from "../integrations/slack-bot/posting";
import { deleteScheduledTaskWithDurableCleanup } from "../scheduled-task-deletion";
import { parseRequestBody, readRequestJson } from "../http/request-body";
import { requireAiProcessingConsent } from "./ai-processing-consent";

function scheduledTaskSlackChannelVerifier(
  deps: ApiRouteDeps,
  grant: AccessGrant,
): ScheduledTaskSlackChannelVerifier {
  return async ({ connectionId, channelId }) =>
    await verifyScheduledTaskSlackChannel(deps, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      connectionId,
      channelId,
    });
}

/**
 * Creates a scheduled task from a create request body, as
 * `POST /scheduled-tasks` does, for a caller already authorized with
 * `scheduled_tasks:manage` in the request's workspace. `id` fixes the new
 * task's id (a guided agent setup's one trigger). With `keepOnSyncFailure`
 * a saved task is never undone: a schedule that can't be registered now is
 * registered by the scheduler later (see syncCreatedScheduledTask).
 */
export async function createScheduledTaskForRequest(
  c: Context,
  deps: ApiRouteDeps,
  authorization: AccessGrantAuthorization,
  body: unknown,
  options: { id?: string; keepOnSyncFailure?: boolean } = {},
): Promise<ScheduledTask> {
  const { db, workflowClient, objectStorage } = deps;
  const grant = authorization.grant;
  const workspaceId = grant.workspaceId;
  // An agent's schedule without a zone uses the zone of the message that asked for it.
  const { input: rawPayload } = await withAgentScheduleTimeZone(db, grant, body);
  const payload = parseRequestBody(CreateScheduledTaskRequest, rawPayload, {
    status: 400,
    message: "invalid scheduled task create request",
  });
  if (payload.action.kind === "agent_turn") await requireAiProcessingConsent(c, deps);
  const catalogSettings = (
    await resolveWorkspaceCatalogSettings(db, deps.settings, {
      accountId: grant.accountId,
      workspaceId,
    })
  ).settings;
  await requireLimit(deps, {
    accountId: grant.accountId,
    workspaceId,
    action: "schedule:create",
    quantity: 1,
  });
  const task = await createValidatedScheduledTask({
    settings: catalogSettings,
    db,
    objectStorage,
    grant,
    authorization,
    payload,
    toolsProvided: scheduledTaskToolsProvided(rawPayload),
    sessionAuthorization: deps.sessionAuthorization,
    authorizationSurface: "http",
    verifySlackChannel: scheduledTaskSlackChannelVerifier(deps, grant),
    eventSourceFetch: deps.eventSourceFetch,
    githubPersonalFetch: deps.githubPersonalFetch,
    ...(options.id ? { id: options.id } : {}),
  });
  await syncCreatedScheduledTask({
    db,
    workflowClient,
    task,
    keepOnFailure: options.keepOnSyncFailure,
  });
  return task;
}

export function registerScheduledTaskRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db, workflowClient, objectStorage } = deps;
  const slackChannelVerifier = (grant: AccessGrant): ScheduledTaskSlackChannelVerifier =>
    scheduledTaskSlackChannelVerifier(deps, grant);

  // Channels a person may choose as a task's fixed Slack destination: active,
  // non-shared channels the selected Opengeni bot already belongs to.
  app.get("/v1/workspaces/:workspaceId/scheduled-task-slack-channels", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "scheduled_tasks:manage",
    );
    const grant = authorization.grant;
    requirePermission(grant, "connections:write");
    if (!isAuthenticatedPersonAuthorization(authorization)) {
      throw new HTTPException(403, {
        message: "Only a person can choose the Slack channel a scheduled task posts to",
      });
    }
    const connectionId = c.req.query("connectionId");
    if (!connectionId || !z.string().uuid().safeParse(connectionId).success) {
      throw new HTTPException(400, { message: "connectionId is required" });
    }
    const cursor = c.req.query("cursor");
    if (cursor !== undefined && cursor.length > 1_024) {
      throw new HTTPException(400, { message: "invalid cursor" });
    }
    await validateOpenGeniSlackBotConnectionSelection(db, grant, workspaceId, connectionId);
    const client = await createOpenGeniSlackBotInteractionClient(deps, {
      accountId: grant.accountId,
      workspaceId,
      connectionId,
      subjectId: grant.subjectId,
    });
    const result = await client.listChannels({ limit: 200, ...(cursor ? { cursor } : {}) });
    c.header("cache-control", "private, no-store");
    return c.json(
      ScheduledTaskSlackChannelListResponse.parse({
        channels: result.channels
          .filter(
            (channel) =>
              channel.isMember &&
              !channel.isArchived &&
              !channel.isShared &&
              !channel.isExternallyShared &&
              !channel.isOrgShared &&
              ScheduledTaskSlackChannelId.safeParse(channel.id).success,
          )
          .map((channel) => ({ id: channel.id, name: channel.name, isPrivate: channel.isPrivate })),
        nextCursor: result.nextCursor || null,
      }),
    );
  });

  // Drift is advisory: it is attached for viewers who can act on a task and
  // never fails the read it decorates.
  async function withPolicyDrift(
    authorization: AccessGrantAuthorization,
    tasks: ScheduledTask[],
  ): Promise<ScheduledTask[]> {
    if (!tasks.some((task) => scheduledTaskAccessSource(task, authorization.grant))) {
      return tasks;
    }
    const catalogSettings = (
      await resolveWorkspaceCatalogSettings(db, deps.settings, {
        accountId: authorization.grant.accountId,
        workspaceId: authorization.grant.workspaceId,
      })
    ).settings;
    return await withScheduledTaskPolicyDrift({
      db,
      settings: catalogSettings,
      authorization,
      tasks,
      permissionsRequiredByTools: permissionsRequiredByFirstPartyTools,
      onError: (error) => {
        deps.observability?.warn("Scheduled task access drift could not be computed", {
          errorClass: error instanceof Error ? error.name : "ScheduledTaskPolicyDriftError",
          origin: "api",
        });
      },
    });
  }

  // Why a schedule paused itself or why its owner was told about it. Like
  // drift, this decorates a read and never fails it.
  async function withBlockers(tasks: ScheduledTask[]): Promise<ScheduledTask[]> {
    const workspaceId = tasks[0]?.workspaceId;
    if (!workspaceId) return tasks;
    try {
      const blockers = await getScheduledTaskBlockers(
        db,
        workspaceId,
        tasks.map((task) => task.id),
      );
      return tasks.map((task) => {
        const blocker = blockers.get(task.id);
        return blocker ? { ...task, blocker } : task;
      });
    } catch (error) {
      deps.observability?.warn("Scheduled task blockers could not be read", {
        errorClass: error instanceof Error ? error.name : "ScheduledTaskBlockerReadError",
        origin: "api",
      });
      return tasks;
    }
  }

  // Each automation's recent run history, read for the whole page at once.
  // Like blockers, it decorates a read and never fails it: a failed read is an
  // explicit null, so clients can tell it from a server without summaries.
  async function runSummaries(
    tasks: ScheduledTask[],
  ): Promise<ReadonlyMap<string, NonNullable<ScheduledTask["runSummary"]>> | null> {
    const workspaceId = tasks[0]?.workspaceId;
    if (!workspaceId) return new Map();
    try {
      return (await getScheduledTaskRunSummaries(
        db,
        workspaceId,
        tasks.map((task) => task.id),
      )) as ReadonlyMap<string, NonNullable<ScheduledTask["runSummary"]>>;
    } catch (error) {
      deps.observability?.warn("Scheduled task run summaries could not be read", {
        errorClass: error instanceof Error ? error.name : "ScheduledTaskRunSummaryReadError",
        origin: "api",
      });
      return null;
    }
  }

  // Every automation this API answers with carries its events and who sees it.
  async function withEventsAndAudience(tasks: ScheduledTask[]): Promise<ScheduledTask[]> {
    return await withScheduledTaskAudience(db, await withScheduledTaskEvents(db, tasks));
  }

  // Event triggers are part of the automation itself, so reading them is not
  // advisory: a read that cannot load them fails rather than hide them.
  // Run summaries are added unless a list read didn't ask for them.
  async function withEventsAndBlockers(
    tasks: ScheduledTask[],
    options: { runSummaries: boolean } = { runSummaries: true },
  ): Promise<ScheduledTask[]> {
    const withEvents = await withEventsAndAudience(tasks);
    const [decorated, summaries] = await Promise.all([
      withBlockers(withEvents),
      options.runSummaries ? runSummaries(withEvents) : undefined,
    ]);
    if (summaries === undefined) return decorated;
    return decorated.map((task) => ({ ...task, runSummary: summaries?.get(task.id) ?? null }));
  }

  // Registered before `/:taskId` so the literal segment is never read as an id.
  app.get("/v1/workspaces/:workspaceId/scheduled-tasks/attention", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "scheduled_tasks:run");
    // The account plan reads only the MCP registry and tool defaults, which the
    // model catalog does not change, so the deployment settings suffice here.
    const tasks = await listScheduledTaskAccessAttention({
      db,
      settings: deps.settings,
      grant,
      onError: (error) => {
        deps.observability?.warn("Scheduled task account availability could not be computed", {
          errorClass: error instanceof Error ? error.name : "ScheduledTaskAccessAttentionError",
          origin: "api",
        });
      },
    });
    return c.json({ tasks });
  });

  app.post("/v1/workspaces/:workspaceId/scheduled-tasks", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "scheduled_tasks:manage",
    );
    const task = await createScheduledTaskForRequest(
      c,
      deps,
      authorization,
      await readRequestJson(c),
    );
    const [created] = await withEventsAndAudience([task]);
    return c.json(scheduledTaskForGrant(created ?? task, authorization.grant), 201);
  });

  app.get("/v1/workspaces/:workspaceId/scheduled-tasks", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "scheduled_tasks:run",
    );
    const grant = authorization.grant;
    const sessionId = c.req.query("sessionId");
    const offset = Number(c.req.query("offset") ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new HTTPException(400, { message: "invalid offset" });
    }
    if (sessionId !== undefined) {
      if (!z.string().uuid().safeParse(sessionId).success) {
        throw new HTTPException(400, { message: "invalid sessionId" });
      }
      await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    }
    // The agent page's triggers: automations whose runs are chats with it.
    const agentId = c.req.query("agentId");
    if (agentId !== undefined && !z.string().uuid().safeParse(agentId).success) {
      throw new HTTPException(400, { message: "invalid agentId" });
    }
    const viewer = await scheduledTaskViewerForGrant(db, grant, deps.settings);
    // Run history costs a read per automation, so only list pages that show it ask.
    const include = new Set((c.req.query("include") ?? "").split(",").map((part) => part.trim()));
    const tasks = await listScheduledTasks(
      db,
      workspaceId,
      boundedLimit(c.req.query("limit")),
      offset,
      sessionId,
      viewer.privateSubject,
      agentId !== undefined ? { agentId } : {},
    );
    // Both decorate the same tasks in the same order and read nothing from each other.
    const [drifted, decorated] = await Promise.all([
      withPolicyDrift(authorization, tasks),
      withEventsAndBlockers(tasks, { runSummaries: include.has("runSummary") }),
    ]);
    return c.json(
      decorated.map((task, index) => {
        const { policyDrift, accountPlan } = drifted[index]!;
        return scheduledTaskForGrant(
          {
            ...task,
            ...(policyDrift !== undefined ? { policyDrift } : {}),
            ...(accountPlan !== undefined ? { accountPlan } : {}),
          },
          grant,
        );
      }),
    );
  });

  // Registered before `/:taskId`. Admins see that other people's Only me
  // schedules exist: owner, how often, last run and cost. Never their name,
  // prompt, settings or runs.
  app.get("/v1/workspaces/:workspaceId/scheduled-tasks/private-summaries", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:admin");
    const viewer = await scheduledTaskViewerForGrant(db, grant, deps.settings);
    // The organization can choose that admins don't see these at all.
    const schedules = viewer.seesPrivateSummaries
      ? await listPrivateScheduledTaskSummaries(db, {
          workspaceId,
          excludeOwnerSubjectId: viewer.subjectId,
        })
      : [];
    return c.json(ListPrivateScheduledTaskSummariesResponse.parse({ schedules }));
  });

  // An admin pauses someone else's Only me schedule from its summary. Only its
  // owner can change, run or resume it.
  app.post(
    "/v1/workspaces/:workspaceId/scheduled-tasks/private-summaries/:taskId/pause",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:admin");
      const viewer = await scheduledTaskViewerForGrant(db, grant, deps.settings);
      const pausable = await requirePausableScheduledTask(db, grant, c.req.param("taskId"), viewer);
      if (pausable.access !== "summary")
        throw new HTTPException(404, { message: "scheduled task not found" });
      const summary =
        pausable.summary.status === "paused"
          ? pausable.summary
          : await pausePrivateScheduledTaskAsAdmin(db, grant, pausable.summary.id, viewer);
      return c.json(PrivateScheduledTaskSummary.parse(summary));
    },
  );

  // Registered before `/:taskId`. The caller's own automations that continue a
  // chat somebody else made Only me. They can pause or delete one, nothing else,
  // and learn nothing about the chat or the runs.
  app.get("/v1/workspaces/:workspaceId/scheduled-tasks/hidden-chat", async (c) => {
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      c.req.param("workspaceId"),
      "scheduled_tasks:run",
    );
    const schedules = await hiddenChatScheduledTasksForOwner(db, authorization);
    return c.json(ListHiddenChatScheduledTasksResponse.parse({ schedules }));
  });

  app.post("/v1/workspaces/:workspaceId/scheduled-tasks/hidden-chat/:taskId/pause", async (c) => {
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      c.req.param("workspaceId"),
      "scheduled_tasks:manage",
    );
    await stopHiddenChatScheduledTaskAsOwner(db, authorization, c.req.param("taskId"), "pause");
    return c.json({ ok: true });
  });

  app.delete("/v1/workspaces/:workspaceId/scheduled-tasks/hidden-chat/:taskId", async (c) => {
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      c.req.param("workspaceId"),
      "scheduled_tasks:manage",
    );
    await stopHiddenChatScheduledTaskAsOwner(db, authorization, c.req.param("taskId"), "delete");
    return c.json({ ok: true });
  });

  app.get("/v1/workspaces/:workspaceId/scheduled-tasks/:taskId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "scheduled_tasks:run",
    );
    const grant = authorization.grant;
    const task = await requireVisibleScheduledTask(db, grant, c.req.param("taskId"));
    const [decorated] = await withEventsAndBlockers(await withPolicyDrift(authorization, [task]));
    return c.json(scheduledTaskForGrant(decorated ?? task, grant));
  });

  // The owner's explicit access refresh: re-freeze connectors, connector
  // accounts and an agent-created task's Opengeni tools with the calling
  // person's current authority. It changes neither the schedule nor its
  // status, so the Temporal schedule is untouched.
  app.post("/v1/workspaces/:workspaceId/scheduled-tasks/:taskId/refresh-access", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "scheduled_tasks:manage",
    );
    const parsed = parseRequestBody(
      RefreshScheduledTaskAccessRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "invalid scheduled task access refresh request" },
    );
    const catalogSettings = (
      await resolveWorkspaceCatalogSettings(db, deps.settings, {
        accountId: authorization.grant.accountId,
        workspaceId,
      })
    ).settings;
    const task = await refreshScheduledTaskAccess({
      settings: catalogSettings,
      db,
      objectStorage,
      authorization,
      taskId: c.req.param("taskId"),
      request: parsed,
      permissionsRequiredByTools: permissionsRequiredByFirstPartyTools,
      sessionAuthorization: deps.sessionAuthorization,
      authorizationSurface: "http",
    });
    const [withDrift] = await withEventsAndAudience(await withPolicyDrift(authorization, [task]));
    return c.json(scheduledTaskForGrant(withDrift ?? task, authorization.grant));
  });

  app.patch("/v1/workspaces/:workspaceId/scheduled-tasks/:taskId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "scheduled_tasks:manage",
    );
    const grant = authorization.grant;
    const taskId = c.req.param("taskId");
    const existing = await requireVisibleScheduledTask(db, grant, taskId);
    const previous: ScheduledTaskRestoreState = { task: existing };
    const { input: rawPayload } = await withAgentScheduleTimeZone(
      db,
      grant,
      await readRequestJson(c),
      existing.schedule,
    );
    const payload = parseRequestBody(UpdateScheduledTaskRequest, rawPayload, {
      status: 400,
      message: "invalid scheduled task update request",
    });
    if (payload.status !== "paused" && (payload.action ?? existing.action).kind === "agent_turn") {
      await requireAiProcessingConsent(c, deps);
    }
    const catalogSettings = (
      await resolveWorkspaceCatalogSettings(db, deps.settings, {
        accountId: grant.accountId,
        workspaceId,
      })
    ).settings;
    const update = await validatedScheduledTaskUpdate({
      githubPersonalFetch: deps.githubPersonalFetch,
      settings: catalogSettings,
      db,
      objectStorage,
      grant,
      existing,
      authorization,
      payload,
      toolsProvided: scheduledTaskToolsProvided(rawPayload),
      sessionAuthorization: deps.sessionAuthorization,
      authorizationSurface: "http",
      verifySlackChannel: slackChannelVerifier(grant),
      eventSourceFetch: deps.eventSourceFetch,
    });
    const task = await updateScheduledTaskForApi(
      db,
      grant,
      taskId,
      update,
      payload.agentLearning
        ? { authorization, request: payload.agentLearning, restoreState: previous }
        : undefined,
      payload,
    );
    await syncUpdatedScheduledTask({ db, workflowClient, previous, task });
    const [updated] = await withEventsAndBlockers([task]);
    return c.json(scheduledTaskForGrant(updated ?? task, grant));
  });

  app.post("/v1/workspaces/:workspaceId/scheduled-tasks/:taskId/pause", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "scheduled_tasks:manage");
    const viewer = await scheduledTaskViewerForGrant(db, grant, deps.settings);
    const existing = await requireVisibleScheduledTask(db, grant, c.req.param("taskId"), viewer);
    if (existing.status === "paused") {
      const [unchanged] = await withEventsAndBlockers([existing]);
      return c.json(scheduledTaskForGrant(unchanged ?? existing, grant));
    }
    const previous: ScheduledTaskRestoreState = { task: existing };
    const task = scheduledTaskTogglesAsAdmin(viewer, existing)
      ? await pauseScheduledTaskAsAdmin(db, grant, existing)
      : await updateScheduledTaskForApi(db, grant, existing.id, { status: "paused" });
    await syncUpdatedScheduledTask({ db, workflowClient, previous, task });
    const [paused] = await withEventsAndBlockers([task]);
    return c.json(scheduledTaskForGrant(paused ?? task, grant));
  });

  app.post("/v1/workspaces/:workspaceId/scheduled-tasks/:taskId/resume", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "scheduled_tasks:manage",
    );
    const grant = authorization.grant;
    const viewer = await scheduledTaskViewerForGrant(db, grant, deps.settings);
    const existing = await requireVisibleScheduledTask(db, grant, c.req.param("taskId"), viewer);
    if (existing.action.kind === "agent_turn") await requireAiProcessingConsent(c, deps);
    const previous: ScheduledTaskRestoreState = { task: existing };
    // An admin turns someone else's schedule back on with the permission
    // that turned it off; editing and running it stay with its owner.
    if (scheduledTaskTogglesAsAdmin(viewer, existing)) {
      const task = await resumeScheduledTaskAsAdmin(db, grant, existing, deps.settings);
      await syncUpdatedScheduledTask({ db, workflowClient, previous, task });
      const [resumed] = await withEventsAndBlockers([task]);
      return c.json(scheduledTaskForGrant(resumed ?? task, grant));
    }
    const catalogSettings = (
      await resolveWorkspaceCatalogSettings(db, deps.settings, {
        accountId: grant.accountId,
        workspaceId,
      })
    ).settings;
    const update = await validatedScheduledTaskUpdate({
      githubPersonalFetch: deps.githubPersonalFetch,
      settings: catalogSettings,
      db,
      objectStorage,
      grant,
      existing,
      payload: { status: "active" },
      authorization,
      sessionAuthorization: deps.sessionAuthorization,
      authorizationSurface: "http",
    });
    const task = await updateScheduledTaskForApi(db, grant, existing.id, update);
    await syncUpdatedScheduledTask({ db, workflowClient, previous, task });
    const [resumed] = await withEventsAndBlockers([task]);
    return c.json(scheduledTaskForGrant(resumed ?? task, grant));
  });

  app.post("/v1/workspaces/:workspaceId/scheduled-tasks/:taskId/trigger", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "scheduled_tasks:run");
    // Load the task before the gate so a codex-model scheduled task can be
    // recognised as codex-billed and skip the credit/cost gates at the edge.
    const task = await requireVisibleScheduledTask(db, grant, c.req.param("taskId"));
    if (task.action.kind === "agent_turn") {
      await requireAiProcessingConsent(c, deps);
      const catalogSettings = (
        await resolveWorkspaceCatalogSettings(db, deps.settings, {
          accountId: grant.accountId,
          workspaceId,
        })
      ).settings;
      await validateScheduledTaskTarget({
        db,
        sessionAuthorization: deps.sessionAuthorization,
        authorizationSurface: "http",
        grant,
        targetSessionId: task.targetSessionId,
        runMode: task.runMode,
        rigId: task.rigId,
        agentConfig: task.agentConfig,
        missingTargetStatus: 404,
      });
      await validateScheduledTaskMachineTarget({
        settings: catalogSettings,
        db,
        grant,
        runMode: task.runMode,
        reusableSessionId: task.reusableSessionId,
        agentConfig: task.agentConfig,
        savedSandboxBackend: task.agentConfig.sandboxBackend,
        requireOnline: true,
      });
      const taskAuthoritySubjectId = await getScheduledTaskRevisionAuthoritySubject(db, {
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        taskId: task.id,
        taskAuthorityRevision: task.authorityRevision,
      });
      await requireLimit(
        { ...deps, settings: catalogSettings },
        {
          accountId: grant.accountId,
          workspaceId,
          // A manual trigger does not transfer the task's frozen human to
          // the triggering administrator. Unavailable authority is refused
          // visibly by worker dispatch; this edge still checks the workspace.
          initiatingHumanSubjectId:
            taskAuthoritySubjectId === task.ownerSubjectId ? taskAuthoritySubjectId : null,
          action: "agent_run:create",
          quantity: 1,
          // The run is API use when the caller or the task is.
          billingOrigin: await manualScheduledTaskTriggerBillingOrigin(db, grant, task.id),
          // A model-less task is checked against the model its occurrence
          // will run (a connected subscription, the credits default, or the
          // deployment default), not always the deployment default.
          model: await resolveScheduledTaskPreflightModel(db, catalogSettings, task),
        },
      );
    }
    // Body is optional (a bare POST is still a valid trigger); only a present,
    // non-empty body must parse against the contract.
    const body = await c.req.json().catch(() => ({}));
    const { triggerId } = parseRequestBody(TriggerScheduledTaskRequest, body ?? {});
    const triggerToken = scheduledTaskTriggerToken(triggerId);
    const agentRunUsageIdempotencyKey = manualScheduledTaskTriggerUsageKey(
      workspaceId,
      task.id,
      triggerToken,
    );
    const triggerWorkflowId = manualScheduledTaskTriggerWorkflowId(task.id, triggerToken);
    await triggerScheduledTaskForGrant(db, grant, workflowClient, {
      task,
      agentRunUsageIdempotencyKey,
      triggerWorkflowId,
      initiator: { kind: "subject", subjectId: grant.subjectId },
    });
    if (task.action.kind === "agent_turn") {
      await recordWorkspaceUsage(deps, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
        eventType: "agent_run.created",
        quantity: 1,
        unit: "run",
        sourceResourceType: "scheduled_task",
        sourceResourceId: task.id,
        idempotencyKey: agentRunUsageIdempotencyKey,
      });
    }
    const [triggered] = await withEventsAndAudience([task]);
    return c.json(scheduledTaskForGrant(triggered ?? task, grant), 202);
  });

  app.delete("/v1/workspaces/:workspaceId/scheduled-tasks/:taskId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "scheduled_tasks:manage");
    // Deleting stays idempotent, but someone else's Only me schedule is
    // indistinguishable from a missing one.
    const target = await getScheduledTaskIncludingDeleted(db, workspaceId, c.req.param("taskId"));
    if (
      target &&
      scheduledTaskAccess(await scheduledTaskViewerForGrant(db, grant, deps.settings), target) !==
        "full"
    )
      throw new HTTPException(404, { message: "scheduled task not found" });
    await deleteScheduledTaskWithDurableCleanup(deps, {
      grant,
      taskId: c.req.param("taskId"),
    });
    return c.json({ ok: true });
  });

  app.get("/v1/workspaces/:workspaceId/scheduled-tasks/:taskId/runs", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "scheduled_tasks:run");
    const task = await requireVisibleScheduledTask(db, grant, c.req.param("taskId"));
    const taskRuns = await listScheduledTaskRuns(
      db,
      workspaceId,
      task.id,
      boundedLimit(c.req.query("limit")),
    );
    const runs = await withScheduledTaskRunAccessFailures({
      db,
      settings: deps.settings,
      grant,
      task,
      runs: await withScheduledTaskRunEventOccurrences(db, taskRuns, {
        ownerSubjectId: task.ownerSubjectId,
        readerSubjectId: await privateSubjectForGrant(db, grant),
      }),
    });
    return c.json(runs.map((run) => scheduledTaskRunForGrant(run, grant)));
  });
}
