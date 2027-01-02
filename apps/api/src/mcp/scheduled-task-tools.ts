import * as z4 from "zod/v4";
import {
  type AccessGrant,
  type Permission,
  type ScheduledTask,
  UpdateScheduledTaskRequest,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type ApiRouteDeps,
  type ScheduledTaskRestoreState,
  ScheduledTaskSyncError,
  createGitHubPersonalEventSource,
  createValidatedScheduledTask,
  eventSourceAccess as sessionLinkEventSourceAccess,
  eventTriggersEnabled,
  manualScheduledTaskTriggerBillingOrigin,
  manualScheduledTaskTriggerUsageKey,
  manualScheduledTaskTriggerWorkflowId,
  pausePrivateScheduledTaskAsAdmin,
  pauseScheduledTaskAsAdmin,
  personalGitHubReader,
  recordWorkspaceUsage,
  requireLimit,
  requirePausableScheduledTask,
  requireVisibleScheduledTask,
  resolveScheduledTaskPreflightModel,
  resolveWorkspaceCatalogSettings,
  resumeScheduledTaskAsAdmin,
  scheduledTaskAccess,
  scheduledTaskFinishedOnce,
  scheduledTaskForGrant,
  scheduledTaskRunForGrant,
  scheduledTaskTogglesAsAdmin,
  scheduledTaskToolsProvided,
  scheduledTaskTriggerToken,
  scheduledTaskViewerForGrant,
  privateSubjectForGrant,
  syncCreatedScheduledTask,
  syncUpdatedScheduledTask,
  triggerScheduledTaskForGrant,
  updateScheduledTaskForApi,
  validateScheduledTaskMachineTarget,
  validateScheduledTaskTarget,
  validatedScheduledTaskUpdate,
  withScheduledTaskEvents,
  withScheduledTaskRunEventOccurrences,
} from "@opengeni/core";
import {
  getScheduledTaskIncludingDeleted,
  getScheduledTaskRevisionAuthoritySubject,
  listEventSources as listSessionLinkEventSources,
  listScheduledTaskRuns,
  listScheduledTasks,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { resolveDelegationAgent } from "../agent-delegation";
import {
  ApiHttpError,
  scheduledTaskSyncHttpError,
  scheduledTaskTargetAccessHttpError,
} from "../http/api-error";
import { deleteScheduledTaskWithDurableCleanup } from "../scheduled-task-deletion";
import { withAgentScheduleTimeZone } from "../scheduled-task-time-zone";
import { registerEventTools } from "./event-tools";
import type { PolicyMcpServer } from "./policy-server";
import { mcpMutationReceipt } from "./receipts";
import {
  resolveScheduledTaskCreateInput,
  scheduledTaskAgentNameRefusal,
  withResolvedScheduledTaskAgent,
  withScheduledTaskOverlapChoice,
} from "./scheduled-task-input";
import {
  savedScheduleFacts,
  pastScheduleWarnings,
  scheduledTaskCreateToolInput,
  scheduledTaskReceipt,
  scheduledTaskUpdateChangesState,
  scheduledTaskUpdateToolInput,
} from "./scheduled-task-tool-inputs";
import {
  boundScheduledTaskDetailMcp,
  boundScheduledTaskMcpPage,
  scheduledTaskMcpSummary,
  scheduledTaskPromptPage,
} from "./scheduled-task-view";
import type { McpServerOptions } from "./server-options";
import type { SessionLinkWake } from "./session-coordination-tools";
import { ToolArgumentError, isToolRefusal, markToolRefusal } from "./tool-refusal";
import type { JsonResult } from "./tool-support";

/** session_links_add's wakeWhen: the same create path as scheduled_tasks_create,
 * with a one-time GitHub event trigger into this chat. */
function createSessionLinkWake(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  options: McpServerOptions,
): SessionLinkWake {
  return async (wake) => {
    // Asking again for the same wake reuses the pending automation.
    const pending = (await listScheduledTasks(deps.db, grant.workspaceId, 100, 0, sessionId)).find(
      (task) =>
        task.targetSessionId === sessionId &&
        task.status === "active" &&
        task.name === wake.name &&
        task.events?.once === true &&
        task.events.completedAt === null,
    );
    if (pending) {
      return { automationId: pending.id, name: pending.name, once: true, existing: true };
    }
    const viewer = await scheduledTaskViewerForGrant(deps.db, grant, deps.settings);
    // The workspace's GitHub App source, or, where only the person's own
    // GitHub connection can read the repository, their "GitHub (your
    // connection)" source, added on first use.
    const sources = await listSessionLinkEventSources(
      deps.db,
      grant.workspaceId,
      viewer.privateSubject,
    );
    const usable = (kind: "github" | "github_personal") =>
      sources.find(
        (candidate) =>
          candidate.kind === kind &&
          (kind === "github" || candidate.ownerSubjectId === viewer.privateSubject) &&
          sessionLinkEventSourceAccess(viewer, candidate) !== "none",
      );
    let kind: "github" | "github_personal" = wake.via === "personal" ? "github_personal" : "github";
    let source: { id: string } | undefined = usable(kind);
    // The App reads the repository but the workspace has no GitHub event
    // source: the person's own connection can still watch it.
    const repository = wake.conditions.find(
      (condition) => condition.field === "data.repository.full_name",
    )?.value;
    if (
      !source &&
      kind === "github" &&
      viewer.privateSubject &&
      typeof repository === "string" &&
      (await personalGitHubReader(
        { db: deps.db, settings: deps.settings, fetch: deps.githubPersonalFetch },
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: viewer.privateSubject,
          repository,
        },
      ).catch(() => null))
    ) {
      kind = "github_personal";
      source = usable(kind);
    }
    if (!source && kind === "github_personal" && viewer.privateSubject) {
      source = await createGitHubPersonalEventSource({
        db: deps.db,
        settings: deps.settings,
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        createdBySubjectId: grant.subjectId,
        ownerSubjectId: viewer.privateSubject,
      }).catch((error: unknown) => {
        throw new ToolArgumentError(`${errorMessage(error)} The link was added without a wake.`);
      });
    }
    if (!source) {
      throw new ToolArgumentError(
        "No GitHub event source is available. A person adds it in Automations (it needs the workspace's GitHub app); the link was added without a wake.",
      );
    }
    const payload = resolveScheduledTaskCreateInput(
      {
        name: wake.name,
        prompt: wake.prompt,
        events: {
          once: true,
          triggers: [
            {
              sourceId: source.id,
              eventTypes: [wake.eventType],
              conditions: wake.conditions,
              // A merge or release made through Opengeni's own GitHub App
              // (an agent or the merge queue) still reports back.
              includeOwnEvents: true,
            },
          ],
        },
      },
      sessionId,
    );
    await requireLimit(deps, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      action: "schedule:create",
      quantity: 1,
    });
    const task = await createValidatedScheduledTask({
      settings: deps.settings,
      db: deps.db,
      objectStorage: deps.objectStorage,
      grant,
      payload,
      toolsProvided: false,
      sessionAuthorization: deps.sessionAuthorization,
      authorizationSurface: "first_party_mcp",
      organizationAuthority: options.organizationAuthority,
      eventSourceFetch: deps.eventSourceFetch,
      githubPersonalFetch: deps.githubPersonalFetch,
    }).catch((error: unknown) => {
      // Their own GitHub is private and they can't have an Only me automation.
      if (!scheduledTaskTargetAccessHttpError(error)) throw error;
      throw new ToolArgumentError(`${errorMessage(error)} The link was added without a wake.`);
    });
    try {
      await syncCreatedScheduledTask({
        db: deps.db,
        workflowClient: deps.workflowClient,
        task,
      });
    } catch (error) {
      if (!(error instanceof ScheduledTaskSyncError) || error.persistenceRestored) {
        throw error;
      }
      // The automation is saved; its schedule sync is retried. Don't create it again.
      return {
        automationId: task.id,
        name: task.name,
        once: true,
        partialFailure: { stage: "schedule_sync", retryable: true },
      };
    }
    return { automationId: task.id, name: task.name, once: true };
  };
}

const scheduledTasksListInput = {
  limit: z4.number().int().positive().max(50).optional(),
  offset: z4.number().int().nonnegative().max(10_000).optional(),
};

const scheduledTasksGetInput = {
  id: z4.string().uuid(),
  includeEntity: z4.boolean().optional(),
  promptOffset: z4.number().int().nonnegative().max(2_147_483_647).optional(),
  expectedExecutionDigest: z4.string().min(1).max(128).optional(),
};

const scheduledTasksPauseInput = { id: z4.string().uuid() };

const scheduledTasksResumeInput = { id: z4.string().uuid() };

const scheduledTasksTriggerInput = {
  id: z4.string().uuid(),
  triggerId: z4.string().min(1).max(128).optional(),
};

const scheduledTasksDeleteInput = { id: z4.string().uuid() };

const scheduledTaskRunsListInput = {
  taskId: z4.string().uuid(),
  limit: z4.number().int().positive().optional(),
};

/** The scheduled_task* and event* tools. Returns how a session link wakes this chat, when it may. */
export function registerScheduledTaskTools(
  server: PolicyMcpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  options: McpServerOptions,
  can: (permission: Permission) => boolean,
  sessionId: string | null,
  json: JsonResult,
): SessionLinkWake | null {
  // Where the deployment runs event triggers, reads show them. Setting them
  // belongs to sessions that can also find sources (event_sources_list).
  const eventsRun = eventTriggersEnabled(deps.settings);
  const eventTriggers = eventsRun && server.holdsSelectableTool("event_sources_list");
  const withEvents = (tasks: ScheduledTask[]) =>
    eventsRun ? withScheduledTaskEvents(deps.db, tasks) : Promise.resolve(tasks);
  // Someone else's Only me schedule is indistinguishable from a missing one.
  const requireVisibleTask = async (id: string) => {
    try {
      return await requireVisibleScheduledTask(deps.db, grant, id);
    } catch (error) {
      if (error instanceof HTTPException && error.status === 404)
        throw new ToolArgumentError(`Scheduled task not found: ${id}`, { cause: error });
      throw error;
    }
  };
  // A schedule sync failure as a tool error, in the HTTP API's envelope.
  const scheduledTaskSyncToolError = (failure: ApiHttpError) => ({
    isError: true,
    ...json({
      error: {
        code: failure.code,
        message: failure.message,
        retryable: failure.retryable,
        details: failure.details,
      },
    }),
  });
  // Brings an edit, pause or resume in line with the scheduler. A change the
  // scheduler did not take is answered as a tool error saying whether the
  // task was left as it was; one it takes once it answers again carries a
  // warning not to repeat the call.
  const syncScheduledTaskChange = async (
    previous: ScheduledTaskRestoreState,
    task: ScheduledTask,
  ): Promise<
    { warnings: string[] } | { failure: ReturnType<typeof scheduledTaskSyncToolError> }
  > => {
    try {
      const { schedule } = await syncUpdatedScheduledTask({
        db: deps.db,
        workflowClient: deps.workflowClient,
        previous,
        task,
      });
      return {
        warnings:
          schedule === "pending"
            ? [
                "The scheduler did not answer; this change takes effect automatically once it does. Don't repeat the call.",
              ]
            : [],
      };
    } catch (error) {
      const failure = scheduledTaskSyncHttpError(error, { existingTask: true });
      if (!failure) throw error;
      return { failure: scheduledTaskSyncToolError(failure) };
    }
  };
  server.registerTool(
    "scheduled_tasks_list",
    {
      description:
        "List compact scheduled-task summaries. Prompts, goal text, resource/tool bodies, and metadata values are represented by byte/count facts; page with offset and use scheduled_tasks_get for a bounded explicit detail projection.",
      inputSchema: scheduledTasksListInput,
    },
    async ({ limit: requestedLimit, offset: requestedOffset }) => {
      const limit = requestedLimit ?? 25;
      const offset = requestedOffset ?? 0;
      const viewer = await scheduledTaskViewerForGrant(deps.db, grant, deps.settings);
      const rows = await listScheduledTasks(
        deps.db,
        grant.workspaceId,
        limit + 1,
        offset,
        undefined,
        viewer.privateSubject,
      );
      return json(
        boundScheduledTaskMcpPage({
          tasks: (await withEvents(rows.slice(0, limit))).map((task) =>
            scheduledTaskForGrant(task, grant),
          ),
          limit,
          offset,
          sourceHasMore: rows.length > limit,
        }),
      );
    },
  );

  server.registerTool(
    "scheduled_tasks_get",
    {
      description:
        "Get one scheduled task. The default is the same compact summary used by scheduled_tasks_list; pass includeEntity=true for a bounded projection with an 8 KiB prompt preview, bounded goal fields, resource/tool identity previews, and metadata keys without values. For exact complete message text, pass promptOffset=0, then follow prompt.nextOffset with expectedExecutionDigest from the first page. This returns only the prompt page and preserves every character.",
      inputSchema: scheduledTasksGetInput,
    },
    async ({ id, includeEntity, promptOffset, expectedExecutionDigest }) => {
      const [visible] = await withEvents([await requireVisibleTask(id)]);
      const task = scheduledTaskForGrant(visible!, grant);
      if (promptOffset !== undefined)
        return json(scheduledTaskPromptPage(task, promptOffset, expectedExecutionDigest));
      return json(
        includeEntity ? boundScheduledTaskDetailMcp(task) : scheduledTaskMcpSummary(task),
      );
    },
  );

  server.registerTool(
    "scheduled_tasks_create",
    {
      description:
        "Schedule a message in this chat by supplying name, schedule and prompt. Omitted destination uses the calling chat, with its model, tools, machine and attachments at run time. Choose reusable_session or new_session_per_run and agentConfig only when the user explicitly wants a separate agent; omit agentConfig.tools so each run gets the workspace's default connectors at that time, like a new chat, or list tools to give it exactly those. Each run uses the schedule owner’s current connected accounts; it never uses another chat owner’s credentials." +
        (eventTriggers
          ? " To run when something happens in another app, add events with triggers on sources from event_sources_list, with or without a schedule. For “wake me when…”, set events.once and keep this chat as the destination."
          : ""),
      inputSchema: scheduledTaskCreateToolInput(eventTriggers, sessionId !== null),
    },
    async (rawArgs) => {
      const { input: zonedArgs, timeZoneDefault } = await withAgentScheduleTimeZone(
        deps.db,
        grant,
        rawArgs,
      );
      // An agent named by name runs as the person this chat acts for may use it.
      const args = await withResolvedScheduledTaskAgent(zonedArgs, async (ref) => {
        const resolved = await resolveDelegationAgent(deps, grant, grant.workspaceId, ref);
        return resolved.ok
          ? { ok: true, agentId: resolved.agent.id }
          : {
              ok: false,
              message: scheduledTaskAgentNameRefusal(ref, resolved) ?? resolved.message,
            };
      });
      const payload = resolveScheduledTaskCreateInput(args, sessionId);
      await requireLimit(deps, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        action: "schedule:create",
        quantity: 1,
      });
      const task = await createValidatedScheduledTask({
        settings: deps.settings,
        db: deps.db,
        objectStorage: deps.objectStorage,
        grant,
        payload,
        toolsProvided: scheduledTaskToolsProvided(args),
        sessionAuthorization: deps.sessionAuthorization,
        authorizationSurface: "first_party_mcp",
        organizationAuthority: options.organizationAuthority,
        eventSourceFetch: deps.eventSourceFetch,
        githubPersonalFetch: deps.githubPersonalFetch,
      });
      let registration: Awaited<ReturnType<typeof syncCreatedScheduledTask>>;
      try {
        registration = await syncCreatedScheduledTask({
          db: deps.db,
          workflowClient: deps.workflowClient,
          task,
        });
      } catch (error) {
        if (!(error instanceof ScheduledTaskSyncError)) throw error;
        if (error.persistenceRestored) {
          // Nothing was saved: say why, as the HTTP API does.
          const failure = scheduledTaskSyncHttpError(error);
          if (!failure) throw error;
          return scheduledTaskSyncToolError(failure);
        }
        return json(
          scheduledTaskReceipt("scheduled_tasks_create", task, "partial_failure", true, {
            partialFailure: { stage: "schedule_sync", retryable: true },
            warnings: [
              "The task database record committed, but Temporal schedule synchronization failed.",
            ],
            ...savedScheduleFacts(task, timeZoneDefault),
          }),
        );
      }
      const warnings = [
        ...pastScheduleWarnings(task),
        ...(registration.schedule === "pending"
          ? [
              "The scheduler did not answer; the schedule is registered automatically once it does. Don't create the task again.",
            ]
          : []),
      ];
      return json(
        scheduledTaskReceipt("scheduled_tasks_create", task, "created", true, {
          ...(warnings.length > 0 ? { warnings } : {}),
          ...savedScheduleFacts(task, timeZoneDefault),
        }),
      );
    },
  );

  server.registerTool(
    "scheduled_tasks_update",
    {
      description:
        "Update a schedule without reconstructing its configuration: use prompt for message edits or targetSessionId to move it to an existing chat. Omitted fields are preserved. Send expectedExecutionDigest from get to reject stale edits. A move inherits the destination chat’s execution settings; if it reports an attached-access change, review it before retrying with adoptSessionSettings=true. To change the model, reasoning or agent of each run use agentConfigPatch. agentConfig is full replacement; bounded get output is not replacement input. A schedule whose configuration.connectors is workspace_default keeps following the workspace's default connectors; its agentConfig.tools lists only connectors added on top." +
        (eventTriggers
          ? " events replaces the event triggers and their run policy; triggers: [] removes them."
          : ""),
      inputSchema: scheduledTaskUpdateToolInput(eventTriggers),
    },
    async ({ id, ...requested }) => {
      const existing = await requireVisibleTask(id);
      const previous: ScheduledTaskRestoreState = { task: existing };
      const { input: zoned, timeZoneDefault } = await withAgentScheduleTimeZone(
        deps.db,
        grant,
        requested,
        existing.schedule,
      );
      // An agent named by name runs as the person this chat acts for may use it.
      const raw = await withResolvedScheduledTaskAgent(
        zoned,
        async (ref) => {
          const resolved = await resolveDelegationAgent(deps, grant, grant.workspaceId, ref);
          return resolved.ok
            ? { ok: true, agentId: resolved.agent.id }
            : {
                ok: false,
                message:
                  scheduledTaskAgentNameRefusal(ref, resolved, "agentConfigPatch") ??
                  resolved.message,
              };
        },
        "agentConfigPatch",
      );
      const payload = UpdateScheduledTaskRequest.parse(withScheduledTaskOverlapChoice(raw));
      const patchWarnings = (task: ScheduledTask) => [
        ...((payload.agentConfigPatch?.model !== undefined ||
          payload.agentConfigPatch?.reasoningEffort !== undefined) &&
        (task.runMode === "existing_session" || task.reusableSessionId)
          ? [
              "The task uses an existing session, whose model and reasoning are unchanged. Change that session separately if intended.",
            ]
          : []),
        ...(payload.schedule !== undefined || payload.status !== undefined
          ? pastScheduleWarnings(task)
          : []),
      ];
      const updateOrError = await validatedScheduledTaskUpdate({
        githubPersonalFetch: deps.githubPersonalFetch,
        settings: deps.settings,
        db: deps.db,
        objectStorage: deps.objectStorage,
        grant,
        existing,
        payload,
        toolsProvided: scheduledTaskToolsProvided(raw),
        sessionAuthorization: deps.sessionAuthorization,
        authorizationSurface: "first_party_mcp",
        eventSourceFetch: deps.eventSourceFetch,
      }).catch((error: unknown) => {
        const conflict = scheduledTaskTargetAccessHttpError(error);
        if (conflict) return conflict;
        throw error;
      });
      if (updateOrError instanceof ApiHttpError) {
        const result = {
          isError: true,
          ...json({
            error: {
              code: updateOrError.code,
              message: updateOrError.message,
              details: updateOrError.details,
            },
          }),
        };
        return isToolRefusal(updateOrError) ? markToolRefusal(result) : result;
      }
      const update = updateOrError;
      // events always rewrites the triggers, so it always counts as a change.
      if (payload.events === undefined && !scheduledTaskUpdateChangesState(existing, update)) {
        return json(
          scheduledTaskReceipt("scheduled_tasks_update", existing, "unchanged", false, {
            warnings: patchWarnings(existing),
          }),
        );
      }
      const task = await updateScheduledTaskForApi(deps.db, grant, id, update, undefined, payload);
      const sync = await syncScheduledTaskChange(previous, task);
      if ("failure" in sync) return sync.failure;
      return json(
        scheduledTaskReceipt("scheduled_tasks_update", task, "updated", true, {
          warnings: [...patchWarnings(task), ...sync.warnings],
          ...savedScheduleFacts(task, timeZoneDefault),
        }),
      );
    },
  );

  server.registerTool(
    "scheduled_tasks_pause",
    {
      description: "Pause a scheduled task.",
      inputSchema: scheduledTasksPauseInput,
    },
    async ({ id }) => {
      // Admins can pause any schedule, including someone else's Only me one,
      // which they only ever see as a summary.
      const viewer = await scheduledTaskViewerForGrant(deps.db, grant, deps.settings);
      let pausable: Awaited<ReturnType<typeof requirePausableScheduledTask>>;
      try {
        pausable = await requirePausableScheduledTask(deps.db, grant, id, viewer);
      } catch (error) {
        if (error instanceof HTTPException && error.status === 404)
          throw new ToolArgumentError(`Scheduled task not found: ${id}`, { cause: error });
        throw error;
      }
      if (pausable.access === "summary") {
        const changed = pausable.summary.status !== "paused";
        if (changed) await pausePrivateScheduledTaskAsAdmin(deps.db, grant, id, viewer);
        return json({ operation: "scheduled_tasks_pause", id, status: "paused", changed });
      }
      const existing = pausable.task;
      if (existing.status === "paused") {
        return json(scheduledTaskReceipt("scheduled_tasks_pause", existing, "unchanged", false));
      }
      const previous: ScheduledTaskRestoreState = { task: existing };
      const task = scheduledTaskTogglesAsAdmin(viewer, existing)
        ? await pauseScheduledTaskAsAdmin(deps.db, grant, existing)
        : await updateScheduledTaskForApi(deps.db, grant, id, { status: "paused" });
      const sync = await syncScheduledTaskChange(previous, task);
      if ("failure" in sync) return sync.failure;
      return json(
        scheduledTaskReceipt(
          "scheduled_tasks_pause",
          task,
          "updated",
          true,
          sync.warnings.length > 0 ? { warnings: sync.warnings } : {},
        ),
      );
    },
  );

  server.registerTool(
    "scheduled_tasks_resume",
    {
      description: "Resume a scheduled task.",
      inputSchema: scheduledTasksResumeInput,
    },
    async ({ id }) => {
      const existing = await requireVisibleTask(id);
      // An active one is already on, unless it ran once and needs re-arming.
      if (existing.status === "active" && !(await scheduledTaskFinishedOnce(deps.db, existing))) {
        return json(scheduledTaskReceipt("scheduled_tasks_resume", existing, "unchanged", false));
      }
      const previous: ScheduledTaskRestoreState = { task: existing };
      // Admins resume what they may pause; editing and running stay with the owner.
      const viewer = await scheduledTaskViewerForGrant(deps.db, grant, deps.settings);
      if (scheduledTaskTogglesAsAdmin(viewer, existing)) {
        const task = await resumeScheduledTaskAsAdmin(deps.db, grant, existing, deps.settings);
        const sync = await syncScheduledTaskChange(previous, task);
        if ("failure" in sync) return sync.failure;
        const warnings = [...pastScheduleWarnings(task), ...sync.warnings];
        return json(
          scheduledTaskReceipt(
            "scheduled_tasks_resume",
            task,
            "updated",
            true,
            warnings.length > 0 ? { warnings } : {},
          ),
        );
      }
      const update = await validatedScheduledTaskUpdate({
        githubPersonalFetch: deps.githubPersonalFetch,
        settings: deps.settings,
        db: deps.db,
        objectStorage: deps.objectStorage,
        grant,
        existing,
        payload: { status: "active" },
        sessionAuthorization: deps.sessionAuthorization,
        authorizationSurface: "first_party_mcp",
      });
      const task = await updateScheduledTaskForApi(deps.db, grant, id, update);
      const sync = await syncScheduledTaskChange(previous, task);
      if ("failure" in sync) return sync.failure;
      const warnings = [...pastScheduleWarnings(task), ...sync.warnings];
      return json(
        scheduledTaskReceipt(
          "scheduled_tasks_resume",
          task,
          "updated",
          true,
          warnings.length > 0 ? { warnings } : {},
        ),
      );
    },
  );

  server.registerTool(
    "scheduled_tasks_trigger",
    {
      description:
        "Trigger a scheduled task immediately. Pass a stable triggerId to make a retried trigger idempotent (one charge, one run).",
      inputSchema: scheduledTasksTriggerInput,
    },
    async ({ id, triggerId }) => {
      const task = await requireVisibleTask(id);
      if (task.action.kind === "agent_turn") {
        const targetSession = await validateScheduledTaskTarget({
          db: deps.db,
          sessionAuthorization: deps.sessionAuthorization,
          authorizationSurface: "first_party_mcp",
          grant,
          targetSessionId: task.targetSessionId,
          runMode: task.runMode,
          rigId: task.rigId,
          agentConfig: task.agentConfig,
          missingTargetStatus: 404,
        });
        const catalogSourceSettings = deps.catalogSourceSettings ?? deps.settings;
        const catalogSettings = (
          await resolveWorkspaceCatalogSettings(deps.db, catalogSourceSettings, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            ...(targetSession ? { retainedProductModelId: targetSession.model } : {}),
          })
        ).settings;
        await validateScheduledTaskMachineTarget({
          settings: catalogSettings,
          db: deps.db,
          grant,
          runMode: task.runMode,
          reusableSessionId: task.reusableSessionId,
          agentConfig: task.agentConfig,
          savedSandboxBackend: task.agentConfig.sandboxBackend,
          requireOnline: true,
        });
        const taskAuthoritySubjectId = await getScheduledTaskRevisionAuthoritySubject(deps.db, {
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          taskId: task.id,
          taskAuthorityRevision: task.authorityRevision,
        });
        await requireLimit(
          { ...deps, settings: catalogSettings },
          {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            initiatingHumanSubjectId:
              taskAuthoritySubjectId === task.ownerSubjectId ? taskAuthoritySubjectId : null,
            action: "agent_run:create",
            quantity: 1,
            // The run is API use when the caller or the task is.
            billingOrigin: await manualScheduledTaskTriggerBillingOrigin(deps.db, grant, task.id),
            model: await resolveScheduledTaskPreflightModel(deps.db, catalogSettings, task),
          },
        );
      }
      const triggerToken = scheduledTaskTriggerToken(triggerId);
      const agentRunUsageIdempotencyKey = manualScheduledTaskTriggerUsageKey(
        grant.workspaceId,
        task.id,
        triggerToken,
      );
      const triggerWorkflowId = manualScheduledTaskTriggerWorkflowId(task.id, triggerToken);
      await triggerScheduledTaskForGrant(deps.db, grant, deps.workflowClient, {
        task,
        agentRunUsageIdempotencyKey,
        triggerWorkflowId,
        initiator: { kind: "subject", subjectId: grant.subjectId },
      });
      try {
        if (task.action.kind !== "agent_turn") {
          return json(
            scheduledTaskReceipt("scheduled_tasks_trigger", task, "triggered", true, {
              idempotencyStatus: triggerId ? "unknown" : "not_requested",
              facts: { triggerWorkflowId },
            }),
          );
        }
        await recordWorkspaceUsage(deps, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: grant.subjectId,
          eventType: "agent_run.created",
          quantity: 1,
          unit: "run",
          sourceResourceType: "scheduled_task",
          sourceResourceId: task.id,
          idempotencyKey: agentRunUsageIdempotencyKey,
        });
      } catch {
        return json(
          scheduledTaskReceipt("scheduled_tasks_trigger", task, "partial_failure", true, {
            partialFailure: { stage: "usage_recording", retryable: true },
            warnings: [
              "The Temporal run trigger completed, but usage recording failed; retry with the same triggerId.",
            ],
            idempotencyStatus: triggerId ? "unknown" : "not_requested",
            facts: { triggerWorkflowId },
          }),
        );
      }
      return json(
        scheduledTaskReceipt("scheduled_tasks_trigger", task, "triggered", true, {
          idempotencyStatus: triggerId ? "unknown" : "not_requested",
          facts: { triggerWorkflowId },
        }),
      );
    },
  );

  server.registerTool(
    "scheduled_tasks_delete",
    {
      description: "Delete a scheduled task.",
      inputSchema: scheduledTasksDeleteInput,
    },
    async ({ id }) => {
      const target = await getScheduledTaskIncludingDeleted(deps.db, grant.workspaceId, id);
      if (
        target &&
        scheduledTaskAccess(
          await scheduledTaskViewerForGrant(deps.db, grant, deps.settings),
          target,
        ) !== "full"
      )
        throw new ToolArgumentError(`Scheduled task not found: ${id}`);
      const { task, changed } = await deleteScheduledTaskWithDurableCleanup(deps, {
        grant,
        taskId: id,
      });
      return json(
        mcpMutationReceipt({
          operation: "scheduled_tasks_delete",
          committed: true,
          outcome: "deleted",
          changed,
          resource: { type: "scheduled_task", id: task.id, state: "deleted" },
          idempotency: { status: changed ? "applied" : "replayed" },
        }),
      );
    },
  );

  server.registerTool(
    "scheduled_task_runs_list",
    {
      description: "List runs for a scheduled task.",
      inputSchema: scheduledTaskRunsListInput,
    },
    async ({ taskId, limit }) => {
      const task = await requireVisibleTask(taskId);
      const runs = await listScheduledTaskRuns(deps.db, grant.workspaceId, taskId, limit ?? 100);
      return json({
        runs: (eventsRun
          ? await withScheduledTaskRunEventOccurrences(deps.db, runs, {
              ownerSubjectId: task.ownerSubjectId,
              readerSubjectId: await privateSubjectForGrant(deps.db, grant),
            })
          : runs
        ).map((run) => {
          const visible = scheduledTaskRunForGrant(run, grant);
          // Counts only: events_get with the run id reads its events.
          return visible.eventOccurrence
            ? {
                ...visible,
                eventOccurrence: {
                  triggerIds: visible.eventOccurrence.triggerIds,
                  eventCount: visible.eventOccurrence.eventCount,
                },
              }
            : visible;
        }),
      });
    },
  );

  registerEventTools(server, deps, grant, json, requireVisibleTask, can("scheduled_tasks:manage"));

  return eventTriggers && sessionId !== null
    ? createSessionLinkWake(deps, grant, sessionId, options)
    : null;
}
