import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  allowedFirstPartyMcpToolsForSession,
  resolveFirstPartyMcpToolPolicy,
} from "@opengeni/config";
import {
  type AccessGrant,
  FIRST_PARTY_MCP_TOOL_NAMES,
  type FirstPartyMcpToolName,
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
  hasPermission,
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
  scheduledTaskViewerSubjectForGrant,
  siteViewerForGrant,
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
  listWorkspaceArtifacts,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { resolveDelegationAgent } from "../agent-delegation";
import {
  ApiHttpError,
  scheduledTaskSyncHttpError,
  scheduledTaskTargetAccessHttpError,
} from "../http/api-error";
import { sessionLinkGitHubWakeTarget } from "../integrations/session-link-status";
import { exactAgentAttemptClaims } from "../sandbox/agent-fleet-context";
import { deleteScheduledTaskWithDurableCleanup } from "../scheduled-task-deletion";
import { withAgentScheduleTimeZone } from "../scheduled-task-time-zone";
import { resolveSiteAgentDataContext } from "../site-publishing/agent-data-tools";
import { siteSqlGatewayConfig } from "../site-sql/gateway";
import { redactWorkspaceArtifactListProvenance } from "../workspace-artifact-provenance";
import { registerAgentCallTools } from "./agent-call-tools";
import { registerAgentSetupTools } from "./agent-setup-tools";
import { registerAppPackageTools } from "./app-package-tools";
import { registerAppServerTools } from "./app-server-tools";
import { registerAppSyncTools } from "./app-sync-tools";
import { registerAppWebhookTools } from "./app-webhook-tools";
import { registerCapabilityDiscoveryTools } from "./capability-tools";
import { contractToolInput } from "./contract-input";
import { registerEditableArtifactAgentTools } from "./editable-artifacts";
import { registerEventTools } from "./event-tools";
import { registerExcelTools } from "./excel-tools";
import { registerFikenTools } from "./fiken-tools";
import { registerGitHubConnectTool, registerGitHubRepositoryTools } from "./github-tools";
import { registerGoalTools } from "./goal-tools";
import { registerKnowledgeEntryTools } from "./knowledge-entries";
import { registerConnectedMachineTools, registerFleetTools } from "./machine-tools";
import { registerMeetingTools } from "./meeting-tools";
import { registerNotificationTools } from "./notification-tools";
import { PolicyMcpServer } from "./policy-server";
import { registerPreferenceRegistryTools } from "./preference-registry-tools";
import { registerProjectTools } from "./project-tools";
import { mcpMutationReceipt } from "./receipts";
import { registerRigTools } from "./rig-tools";
import {
  resolveScheduledTaskCreateInput,
  scheduledTaskAgentNameRefusal,
  scheduledTaskCreateToolValidation,
  withResolvedScheduledTaskAgent,
} from "./scheduled-task-input";
import {
  scheduleTimeZoneReceiptFacts,
  scheduledTaskCreateToolProjection,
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
import { registerSecretTools } from "./secret-tools";
import type { McpServerOptions } from "./server-options";
import {
  type SessionAdminReach,
  createSessionAdminReach,
  registerSessionAdminAccessTools,
} from "./session-admin-access-tools";
import {
  type SessionLinkWake,
  registerSessionCoordinationTools,
} from "./session-coordination-tools";
import {
  SESSION_PROFILE_TOOL_GUIDANCE,
  registerBotTemplateTools,
  sessionProfileToolInputShape,
  setSessionProfileFromTool,
} from "./session-profile-tools";
import { registerWorkspaceOrchestrationTools } from "./session-tools";
import { registerSidebarLayoutTools } from "./sidebar-layout-tools";
import { registerSiteDataTools } from "./site-data-tools";
import { registerSitePublicationTools } from "./site-publication-tools";
import { registerSiteSqlTools } from "./site-sql-tools";
import { registerSlackBotTools } from "./slack-bot-tools";
import { registerSocialConnectionTools } from "./social-tools";
import { registerTaskNoteTools, registerWorkClaimTools } from "./task-note-tools";
import { ToolArgumentError } from "./tool-refusal";
import { authorizeFirstPartySession, exactAgentCommandContext } from "./tool-support";
import {
  registerSandboxFileArtifactTool,
  registerWorkspaceArtifactTools,
} from "./workspace-artifact-tools";

export { orchestrationFailureEnvelope } from "./failure-results";
export {
  isHumanDirectedTurn,
  assertGoalReactivationAllowed,
  WAIT_FOR_INPUT_DESCRIPTION,
} from "./goal-tools";
export * from "./memory-slack-publication-actor";
export * from "./policy-server";
export { repositoryWithScheduledTaskResource } from "./scheduled-task-tool-inputs";
export * from "./server-options";
export {
  encodeSessionDiscoveryCursor,
  decodeSessionDiscoveryCursor,
  capSessionDiscoveryCompactPage,
  capSessionDiscoveryPage,
} from "./session-discovery";
export {
  grantMayListSlackBotTools,
  resolveSlackBotToolAvailability,
  mcpMessageNeedsSlackBotAvailability,
  slackBotFileContentResult,
} from "./slack-bot-tools";

/**
 * The first-party server as seen by MCP protocol messages that touch no tool:
 * `initialize`, `ping` and notifications. It advertises exactly what the full
 * server does (the same name, version and tools capability) without the
 * catalog and admin reads that registering tools needs.
 * Never route `tools/*` here: it lists no tools.
 */
export function buildOpenGeniMcpProtocolServer(grant: AccessGrant): McpServer {
  const sessionId =
    typeof grant.metadata?.["sessionId"] === "string"
      ? (grant.metadata["sessionId"] as string)
      : null;
  const server = new PolicyMcpServer(grant, sessionId, new Set());
  server.ensureToolsListHandler();
  return server;
}

/** JSON-RPC methods {@link buildOpenGeniMcpProtocolServer} answers like the full server. */
export function isOpenGeniMcpProtocolOnlyMessage(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  const method = (message as { method?: unknown }).method;
  if (typeof method !== "string") return false;
  if (method === "initialize" || method === "ping") return true;
  // Notifications carry no id and get no response. The stateless transport
  // holds no in-flight request a cancellation could reach.
  return method.startsWith("notifications/") && !("id" in message);
}

export function buildOpenGeniMcpServer(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  options: McpServerOptions = {},
): McpServer {
  const json = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  });

  const can = (permission: Permission) => hasPermission(grant.permissions, permission);

  // Session-scoped tools key off the worker-asserted sessionId claim (signed
  // into the delegated token by the worker, never agent-controlled).
  const sessionId =
    typeof grant.metadata?.["sessionId"] === "string"
      ? (grant.metadata["sessionId"] as string)
      : null;

  // A session-scoped grant carries its model-visible selection as a signed
  // claim. When that claim is absent the grant was not minted for the ordinary
  // first-party MCP surface (today only the sandbox Codemode bearer has that
  // shape), so it resolves to no session tools rather than the deployment
  // default catalog: an omitted claim must never widen.
  const signedSelection = grant.metadata?.["firstPartyMcpTools"] as
    | FirstPartyMcpToolName[]
    | undefined;

  const selectedTools =
    sessionId !== null
      ? new Set(
          signedSelection === undefined
            ? []
            : allowedFirstPartyMcpToolsForSession(deps.settings, signedSelection),
        )
      : null;

  const nestedAgentDepth = grant.metadata?.["nestedAgentDepth"];

  const effectiveMaxNestedAgentDepth = grant.metadata?.["effectiveMaxNestedAgentDepth"];

  // Optional claims keep rolling deployments compatible. When both trusted
  // facts are present, an exhausted session does not receive an unusable spawn
  // tool; stale/legacy callers still meet the authoritative DB admission gate.
  const sessionCreateVisible =
    typeof nestedAgentDepth !== "number" ||
    typeof effectiveMaxNestedAgentDepth !== "number" ||
    nestedAgentDepth < effectiveMaxNestedAgentDepth;

  const attemptClaims = sessionId !== null ? exactAgentAttemptClaims(grant) : null;

  const appActions = attemptClaims !== null ? (options.appActions ?? null) : null;

  const server = new PolicyMcpServer(
    grant,
    sessionId,
    selectedTools,
    appActions && {
      startedByPerson: appActions.startedByPerson,
      fullAccess: appActions.fullAccess,
    },
    deps.observability,
    // Within the deployment's tool ceiling, like every other tool, and only
    // for a grant minted for the ordinary surface (it signs a selection).
    options.setupChat === true &&
      signedSelection !== undefined &&
      resolveFirstPartyMcpToolPolicy(deps.settings).allowed.includes("agent_setup_plan_save"),
  );

  // One authority for everything this session does as a person: the app
  // action tools, and the session tools' chats in other workspaces, which
  // only live full access reaches.
  const sessionAdminReach: SessionAdminReach | null =
    sessionId !== null && attemptClaims !== null && appActions !== null
      ? createSessionAdminReach({
          db: deps.db,
          grant,
          sessionId,
          turnId: attemptClaims.turnId,
          access: appActions.access,
          authorize: async () => {
            await authorizeFirstPartySession(
              deps,
              grant,
              sessionId,
              "session.first_party_mcp.call",
            );
          },
        })
      : null;

  if (sessionId !== null && attemptClaims !== null && sessionAdminReach !== null) {
    registerSessionAdminAccessTools({
      server,
      db: deps.db,
      grant,
      sessionId,
      attempt: { turnId: attemptClaims.turnId, attemptId: attemptClaims.attemptId },
      reach: sessionAdminReach,
    });
  }

  // set_session_title names the agent's OWN session — pure session metadata,
  // not a goal operation — so it is available on every session, gated only on
  // the signed sessionId (NOT goals:manage, and NOT on a goal existing).
  if (sessionId !== null) {
    server.registerTool(
      "set_session_title",
      {
        description: `Name this chat. Once a new chat has a task, question or subject (not while it holds only a greeting or small talk), give it a concise 3-7 word topic label in the language the person writes in: a stable noun phrase about the actual task or subject, never a quote/prefix of a prompt, greeting, request boilerplate, URL, identifier, credential, token, or other sensitive value. After that, rename it only when the topic materially changes or the person asks, never as routine setup after a continuation, resume, or interruption, or merely to reassert the same title. ${SESSION_PROFILE_TOOL_GUIDANCE}`,
        inputSchema: {
          title: z4.string().min(1).max(200).optional(),
          ...sessionProfileToolInputShape,
        },
      },
      async (input) => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.title.write");
        return json(await setSessionProfileFromTool(deps, grant, sessionId, input));
      },
    );
  }

  // A chat makes itself an agent people can start new chats with.
  if (sessionId !== null) {
    registerBotTemplateTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
    });
  }

  // Who the chat waits on and what it works on (session-coordination-tools.ts).
  // A link's wake is set up with the schedule tools below, when this chat
  // may create event automations.
  let sessionLinkWake: SessionLinkWake | null = null;

  if (sessionId !== null) {
    registerSessionCoordinationTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      wake: () => sessionLinkWake,
      wakeTarget: async (link) =>
        await sessionLinkGitHubWakeTarget(deps, grant.workspaceId, link, async () => {
          const { subjectId } = await scheduledTaskViewerForGrant(deps.db, grant, deps.settings);
          return subjectId ? { accountId: grant.accountId, subjectId } : null;
        }),
      json,
    });
  }

  // A ready-made agent's setup chat saves its plan (agent-setup-tools.ts);
  // no other chat lists the tool.
  if (sessionId !== null) {
    registerAgentSetupTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
    });
  }

  // Notifications reach the person who started this session: their inbox and,
  // when new, their phones (see notification-tools.ts).
  if (sessionId !== null) {
    registerNotificationTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      attempt: () => exactAgentCommandContext(grant, sessionId),
      json,
    });
    // Calling the person: their phones ring (see agent-call-tools.ts).
    registerAgentCallTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      attempt: () => exactAgentCommandContext(grant, sessionId),
      json,
    });
  }

  // Office.js code in a workbook the person has open with the Opengeni add-in.
  if (sessionId !== null) {
    registerExcelTools({
      server,
      deps,
      grant,
      sessionId,
      cardTool: selectedTools === null || selectedTools.has("capability_authorization_request"),
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
    });
  }

  // PolicyMcpServer applies each tool's own permission contract. Register this
  // mixed group for every session so session-level wait_for_input remains
  // available with sessions:control even when goals:manage is intentionally
  // absent.
  if (sessionId !== null) {
    registerGoalTools(server, deps, grant, sessionId, json);
  }

  // Agent learning controls authoring at the accepted-attempt write boundary.
  // Reading existing Knowledge and Skills remains available when authoring is Off.
  if (sessionId !== null) {
    registerKnowledgeEntryTools(server, deps, grant, sessionId);
    // Recorded meetings, as the person this session works for (meeting-tools.ts).
    registerMeetingTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
    });
    // secret_* (capability `secrets`): gated by permission and the signed
    // tool selection like every catalogued tool; agent attempts only.
    registerSecretTools(server, deps, grant, sessionId);
  }

  server.registerTool(
    "artifacts_list",
    {
      description:
        "List the published apps you can see in this workspace (shared with the workspace, or Only me apps that belong to the person you act for) and their current versions and audience.",
      inputSchema: {},
    },
    async () => {
      if (sessionId !== null && exactAgentAttemptClaims(grant) !== null) {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      }
      return json(
        redactWorkspaceArtifactListProvenance(
          await listWorkspaceArtifacts(
            deps.db,
            grant.workspaceId,
            await siteViewerForGrant(deps.db, grant),
          ),
        ),
      );
    },
  );

  if (sessionId !== null && exactAgentAttemptClaims(grant) !== null) {
    registerPreferenceRegistryTools(server, deps, grant, json);
    registerTaskNoteTools(server, deps, grant, sessionId, json);
    registerWorkClaimTools(server, deps, grant, sessionId, json);
  }

  if (sessionId !== null && exactAgentAttemptClaims(grant) !== null) {
    registerWorkspaceArtifactTools(server, deps, grant, sessionId, json);
    // A published Site's own agent: its Site Data and Site SQL tools are
    // pinned to that Site and act as the conversation's viewer. Resolve on
    // every call: a long-lived MCP server must observe audience revocations.
    const siteAgent = () =>
      resolveSiteAgentDataContext(
        deps,
        { accountId: grant.accountId, workspaceId: grant.workspaceId },
        sessionId,
      );
    registerSiteDataTools(
      server,
      deps,
      grant,
      async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
      siteAgent,
    );
    registerAppSyncTools(
      server,
      deps,
      grant,
      async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
      siteAgent,
    );
    registerAppWebhookTools(
      server,
      deps,
      grant,
      async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
      siteAgent,
    );
    registerAppServerTools(
      server,
      deps,
      grant,
      async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
      siteAgent,
    );
    // Site SQL tools need a configured gateway (they also reach databases
    // that already exist after the deployment stops offering Site SQL).
    if (siteSqlGatewayConfig(deps.settings) !== null)
      registerSiteSqlTools(
        server,
        deps,
        grant,
        async () => {
          await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
        },
        json,
        siteAgent,
      );
    registerSitePublicationTools(
      server,
      deps,
      grant,
      async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
    );
    registerAppPackageTools(
      server,
      deps,
      grant,
      async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
      siteAgent,
    );
    registerSandboxFileArtifactTool(server, deps, grant, sessionId, json);
    registerEditableArtifactAgentTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
    });
  }

  // Fleet tools (M7 bring-your-own-compute): list / attach / swap / run_on /
  // provision over the session's Modal box + the workspace's enrolled machines.
  // Session-scoped like goals (they steer THIS session's active-sandbox pointer),
  // so they register only when the grant carries the worker-signed sessionId claim
  // (never agent-controlled). Gated on the selfhosted feature flag: the active
  // pointer + swap are only meaningful when bring-your-own-compute is enabled.
  if (sessionId !== null && deps.settings.sandboxSelfhostedEnabled) {
    registerFleetTools(server, deps, grant, sessionId, json);
  }

  if (can("enrollments:manage") && deps.settings.sandboxSelfhostedEnabled) {
    registerConnectedMachineTools(server, deps, grant, sessionId, json);
  }

  registerRigTools(server, deps, grant, can, sessionId, json);

  // Only where an Opengeni Slack bot is installed or shared: elsewhere the
  // tools can only fail, and listing them hides the Slack Connect card.
  if (options.slackBotAvailable !== false)
    registerSlackBotTools(server, deps, grant, sessionId, json);

  registerFikenTools(server, deps, grant, sessionId, json);

  // Orchestration, secret, and GitHub status tools are permission-gated
  // at registration: a grant without the permission does not see the tool.
  // Sandboxed workers reach this server with the first-party delegated
  // permission set (firstPartyMcpPermissions in @opengeni/runtime), which is
  // POWERFUL BY DEFAULT — it carries sessions:*, secrets:*, and github:use,
  // so agents can spawn/read sessions, use and save vault secrets, inspect
  // GitHub connection availability, and use already-bound repository resources
  // out of the box. GitHub installation credentials are refreshed host-side and
  // never returned through a model-visible MCP tool. A user DEMOTES a specific
  // session by setting a narrower session.firstPartyMcpPermissions (capped to
  // the creator's own grant); operators still cap what any session can be given.
  registerWorkspaceOrchestrationTools(
    server,
    deps,
    grant,
    can,
    sessionId,
    sessionCreateVisible,
    // A child selection may only narrow this session's: advertise exactly the
    // deployment-allowed tools this session holds, never the whole catalog.
    allowedFirstPartyMcpToolsForSession(deps.settings, FIRST_PARTY_MCP_TOOL_NAMES).filter((tool) =>
      server.holdsSelectableTool(tool),
    ),
    json,
    // Chats in other workspaces: only while this session has full access.
    appActions?.fullAccess === true ? sessionAdminReach : null,
    options.organizationAuthority,
  );

  registerProjectTools(server, deps, grant, can, json);

  if (can("workspace:read")) registerSidebarLayoutTools(server, deps, grant, json);

  if (sessionId !== null && can("workspace:read")) {
    registerCapabilityDiscoveryTools(server, deps, grant, sessionId, json);
  }

  if (can("github:use")) {
    registerGitHubConnectTool(server, deps, grant, options, sessionId, json);
  }
  registerGitHubRepositoryTools(deps, grant, server, json, can, sessionId, attemptClaims);
  registerSocialConnectionTools(deps, grant, options, server, json, can);
  if (can("scheduled_tasks:manage") || can("scheduled_tasks:run")) {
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
        inputSchema: {
          limit: z4.number().int().positive().max(50).optional(),
          offset: z4.number().int().nonnegative().max(10_000).optional(),
        },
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
          viewer.subjectId,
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
        inputSchema: {
          id: z4.string().uuid(),
          includeEntity: z4.boolean().optional(),
          promptOffset: z4.number().int().nonnegative().max(2_147_483_647).optional(),
          expectedExecutionDigest: z4.string().min(1).max(128).optional(),
        },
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
        inputSchema: contractToolInput(
          scheduledTaskCreateToolProjection(eventTriggers),
          scheduledTaskCreateToolValidation(sessionId),
        ),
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
              ...scheduleTimeZoneReceiptFacts(timeZoneDefault),
            }),
          );
        }
        return json(
          scheduledTaskReceipt("scheduled_tasks_create", task, "created", true, {
            ...(registration.schedule === "pending"
              ? {
                  warnings: [
                    "The scheduler did not answer; the schedule is registered automatically once it does. Don't create the task again.",
                  ],
                }
              : {}),
            ...scheduleTimeZoneReceiptFacts(timeZoneDefault),
          }),
        );
      },
    );

    // session_links_add's wakeWhen: the same create path as above, with a
    // one-time GitHub event trigger into this chat.
    if (eventTriggers && sessionId !== null) {
      sessionLinkWake = async (wake) => {
        // Asking again for the same wake reuses the pending automation.
        const pending = (
          await listScheduledTasks(deps.db, grant.workspaceId, 100, 0, sessionId)
        ).find(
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
          viewer.subjectId,
        );
        const usable = (kind: "github" | "github_personal") =>
          sources.find(
            (candidate) =>
              candidate.kind === kind &&
              (kind === "github" || candidate.ownerSubjectId === viewer.subjectId) &&
              sessionLinkEventSourceAccess(viewer, candidate) !== "none",
          );
        let kind: "github" | "github_personal" =
          wake.via === "personal" ? "github_personal" : "github";
        let source: { id: string } | undefined = usable(kind);
        // The App reads the repository but the workspace has no GitHub event
        // source: the person's own connection can still watch it.
        const repository = wake.conditions.find(
          (condition) => condition.field === "data.repository.full_name",
        )?.value;
        if (
          !source &&
          kind === "github" &&
          viewer.subjectId &&
          typeof repository === "string" &&
          (await personalGitHubReader(
            { db: deps.db, settings: deps.settings, fetch: deps.githubPersonalFetch },
            {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              subjectId: viewer.subjectId,
              repository,
            },
          ).catch(() => null))
        ) {
          kind = "github_personal";
          source = usable(kind);
        }
        if (!source && kind === "github_personal" && viewer.subjectId) {
          source = await createGitHubPersonalEventSource({
            db: deps.db,
            settings: deps.settings,
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            createdBySubjectId: grant.subjectId,
            ownerSubjectId: viewer.subjectId,
          }).catch((error: unknown) => {
            throw new ToolArgumentError(
              `${errorMessage(error)} The link was added without a wake.`,
            );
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
        const payload = UpdateScheduledTaskRequest.parse(raw);
        const patchWarnings = (task: ScheduledTask) =>
          (payload.agentConfigPatch?.model !== undefined ||
            payload.agentConfigPatch?.reasoningEffort !== undefined) &&
          (task.runMode === "existing_session" || task.reusableSessionId)
            ? [
                "The task uses an existing session, whose model and reasoning are unchanged. Change that session separately if intended.",
              ]
            : [];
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
          return {
            isError: true,
            ...json({
              error: {
                code: updateOrError.code,
                message: updateOrError.message,
                details: updateOrError.details,
              },
            }),
          };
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
        const task = await updateScheduledTaskForApi(deps.db, grant, id, update);
        const sync = await syncScheduledTaskChange(previous, task);
        if ("failure" in sync) return sync.failure;
        return json(
          scheduledTaskReceipt("scheduled_tasks_update", task, "updated", true, {
            warnings: [...patchWarnings(task), ...sync.warnings],
            ...scheduleTimeZoneReceiptFacts(timeZoneDefault),
          }),
        );
      },
    );

    server.registerTool(
      "scheduled_tasks_pause",
      {
        description: "Pause a scheduled task.",
        inputSchema: { id: z4.string().uuid() },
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
        inputSchema: { id: z4.string().uuid() },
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
          return json(
            scheduledTaskReceipt(
              "scheduled_tasks_resume",
              task,
              "updated",
              true,
              sync.warnings.length > 0 ? { warnings: sync.warnings } : {},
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
        return json(
          scheduledTaskReceipt(
            "scheduled_tasks_resume",
            task,
            "updated",
            true,
            sync.warnings.length > 0 ? { warnings: sync.warnings } : {},
          ),
        );
      },
    );

    server.registerTool(
      "scheduled_tasks_trigger",
      {
        description:
          "Trigger a scheduled task immediately. Pass a stable triggerId to make a retried trigger idempotent (one charge, one run).",
        inputSchema: {
          id: z4.string().uuid(),
          triggerId: z4.string().min(1).max(128).optional(),
        },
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
        inputSchema: { id: z4.string().uuid() },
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
        inputSchema: {
          taskId: z4.string().uuid(),
          limit: z4.number().int().positive().optional(),
        },
      },
      async ({ taskId, limit }) => {
        const task = await requireVisibleTask(taskId);
        const runs = await listScheduledTaskRuns(deps.db, grant.workspaceId, taskId, limit ?? 100);
        return json({
          runs: (eventsRun
            ? await withScheduledTaskRunEventOccurrences(deps.db, runs, {
                ownerSubjectId: task.ownerSubjectId,
                readerSubjectId: await scheduledTaskViewerSubjectForGrant(deps.db, grant),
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

    registerEventTools(
      server,
      deps,
      grant,
      json,
      requireVisibleTask,
      can("scheduled_tasks:manage"),
    );
  }

  server.ensureToolsListHandler();

  return server;
}
