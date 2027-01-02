/**
 * Agents (docs/agents.md): `/v1/workspaces/:workspaceId/agents`.
 *
 * The path workspace is the agent's home, where its chats run. Reading needs
 * what reading chats needs, and an Only me agent is visible only to its
 * owner. Making and changing agents needs what starting a chat needs; a
 * change also needs the agent's creator or a workspace admin, or on a shared
 * agent whose "Who can edit" is everyone, anyone in its workspace. Who can use
 * or edit it, and deleting it, stay with its creator and admins. A shared agent
 * is available in every Slack workspace linked to its workspace, with no
 * separate step (see integrations/agent-slack-availability.ts), so the Slack
 * name rules apply when a shared agent is created, renamed or shared; open use
 * in Slack needs the request's organization admin proof.
 */

import {
  ActivateAgentSetupRequest,
  ActivateAgentSetupResponse,
  agentSetupRecordOf,
  agentSetupRemovesAccess,
  AgentSetupResponse,
  UpdateAgentSetupRequest,
  type AgentSetup,
  type AgentSetupChoice,
  type AgentSetupErrorCode,
  type AgentSetupRecord,
  type AgentTemplate,
  type AgentToolPermissionRule,
  type ScheduledTask,
  agentCloudIdentitiesFrom,
  AgentChatsFilter,
  AgentListFilter,
  AgentResponse,
  AgentSlackAvailabilityResponse,
  AgentSlackIntroRequest,
  CreateAgentFromTemplateRequest,
  CreateAgentRequest,
  DeleteAgentResponse,
  ListAgentCloudIdentitiesResponse,
  ListAgentTemplatesResponse,
  ListAgentChatsResponse,
  ListAgentRevisionsResponse,
  ListAgentSlackInstallsResponse,
  ListAgentsResponse,
  PutAgentSlackAvailabilityRequest,
  SessionAvatar,
  AgentReadinessListResponse,
  SetupConnectionRequest,
  SetupConnectionRequestResponse,
  type SetupConnection,
  SetupReadinessResponse,
  UpdateAgentRequest,
  AGENTS_PER_WORKSPACE_MAX,
  slackAgentNameKey,
  slackAgentNameProblem,
  slackAgentNameProblemText,
  type AccessGrant,
  type AgentErrorCode,
} from "@opengeni/contracts";
import {
  AgentEditRefusedError,
  AgentClaimLostError,
  AgentLimitError,
  AgentPrivateOwnerError,
  createAgent,
  deleteAgent,
  getAgent,
  getAgentLearningSettings,
  getScheduledTaskIncludingDeleted,
  scheduledTaskScheduleRegistration,
  getSessionForSubject,
  getSlackAgent,
  getWorkspace,
  listAgentChats,
  listAgentRevisions,
  listAgents,
  listAgentSlackInstalls,
  listSlackInstallationBindings,
  putAgentSlackInstall,
  requestSetupConnection,
  setSessionAgentSetupFields,
  updateAgent,
  updateSessionAgentSetupWithEvent,
  type AgentRecord,
  type AgentSlackInstallRecord,
  type Database,
} from "@opengeni/db";
import {
  AgentSetupTooManyRulesError,
  ScheduledTaskSyncError,
  agentSetupAgentId,
  agentSetupAgentRules,
  agentSetupInstructions,
  agentSetupPosts,
  agentSetupRunPrompt,
  agentSetupTriggerTaskId,
  agentModelSettingForSave,
  agentReasoningEffortOf,
  agentTemplateByKey,
  agentTemplates,
  agentChatView,
  agentEditableBy,
  agentManageableBy,
  agentRevisionView,
  agentSlackAvailabilityView,
  agentSummaryView,
  agentView,
  agentViewerCanMakePrivate,
  agentViewerForGrant,
  agentVisibilityRecord,
  agentVisibilityValue,
  agentVisibleTo,
  authorizationHoldsOrganizationAdministration,
  knowledgeContextForAccess,
  MissingPermissionRefusal,
  requireAccessGrantAuthorization,
  type AccessGrantAuthorization,
  type AgentViewContext,
  type AgentViewer,
  type ApiRouteDeps,
  agentsReadinessPurposes,
  setupReadinessFor,
  setupReadinessForMany,
  templateTriggerUsesGitHubEvents,
  hasPermission,
  scheduledTaskTimeZoneProblem,
} from "@opengeni/core";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { withAccessGrantSessionRlsContext } from "../access-grant-rls";
import { agentCloudIdentitiesForSave, agentCloudIdentityChoices } from "../agent-cloud-identities";
import { agentRepositoriesForSave, workspaceRepositoryCatalog } from "../agent-repositories";
import { requireAgentEveryWorkspace } from "../http/acting-person";
import { ApiHttpError } from "../http/api-error";
import { personLabel } from "../mcp/notification-tools";
import { parseRequestJson, readRequestJson } from "../http/request-body";
import { ensureAgentMemoryCollection } from "../integrations/agent-memory-collection";
import {
  agentHomeIsPersonalWorkspace,
  agentSlackNameRefusal,
  agentSlackUnavailableReason,
  ensureAgentInLinkedSlack,
  linkedSlackInstallations,
  type AgentSlackNameRefusal,
} from "../integrations/agent-slack-availability";
import { slackAgentInstallationFor } from "../integrations/slack-agent-create";
import { publishDurableSessionEvents } from "@opengeni/events";
import { PublicSetupRateLimiter } from "./managed-onboarding";
import { createScheduledTaskForRequest } from "./scheduled-tasks";
import { requireUsableSessionAvatar } from "./session-avatar";
import { postSlackAgentIntro, slackAgentChannelList } from "./slack-agents";

type Home = { accountId: string; workspaceId: string };

/** A setup cadence's rules the review writes as a calendar schedule, in its time zone. */
const CALENDAR_CADENCE_FREQUENCIES: ReadonlySet<string> = new Set(["daily", "weekdays", "weekly"]);

/**
 * A scheduled task's calendar schedule has no day of month yet, so a monthly
 * cadence would be saved without its day and run every day: refused instead.
 */
const MONTHLY_SCHEDULE_UNSUPPORTED =
  "A monthly schedule can't be set up yet. Choose a weekly or daily one.";

/**
 * Refuse (422) a setup schedule the scheduler can't run as chosen: monthly,
 * or a calendar rule in a time zone it doesn't know (its own check). Only the
 * rules the review writes as a calendar schedule (toScheduleSpec) name a time
 * zone the scheduler reads.
 */
function requireSetupScheduleRunnable(choice: AgentSetupChoice): void {
  const cadence = choice.when.kind === "schedule" ? choice.when.cadence : null;
  if (!cadence) return;
  const frequency = (cadence.rule as { frequency?: unknown } | null | undefined)?.frequency;
  const problem =
    frequency === "monthly"
      ? MONTHLY_SCHEDULE_UNSUPPORTED
      : CALENDAR_CADENCE_FREQUENCIES.has(frequency as string) &&
          typeof cadence.timeZone === "string"
        ? scheduledTaskTimeZoneProblem(cadence.timeZone)
        : null;
  if (problem) {
    throw new ApiHttpError(422, { code: "validation_failed", message: problem, retryable: false });
  }
}

/** A monthly setup: its saved choice, or the trigger sent with a day of month. */
function monthlySetupTrigger(choice: AgentSetupChoice, trigger: Record<string, unknown>): boolean {
  const cadence = choice.when.kind === "schedule" ? choice.when.cadence : null;
  if ((cadence?.rule as { frequency?: unknown } | undefined)?.frequency === "monthly") return true;
  const schedule = trigger.schedule;
  return (
    typeof schedule === "object" &&
    schedule !== null &&
    (schedule as Record<string, unknown>).type === "calendar" &&
    (schedule as Record<string, unknown>).daysOfMonth !== undefined
  );
}

type RequestContext = {
  access: AccessGrantAuthorization;
  grant: AccessGrant;
  viewer: AgentViewer;
  home: Home;
};

function agentError(
  status: number,
  code: AgentErrorCode,
  message: string,
  extra: Record<string, unknown> = {},
): ApiHttpError {
  return new ApiHttpError(status, {
    code: status === 409 ? "conflict" : status === 403 ? "forbidden" : "validation_failed",
    message,
    retryable: false,
    details: { code, ...extra },
  });
}

/** An Only me agent whose owner the organization does not know as a member. */
function privateOwnerError(error: unknown): unknown {
  return error instanceof AgentPrivateOwnerError
    ? new ApiHttpError(422, { code: "validation_failed", message: error.message, retryable: false })
    : error;
}

/** A name Slack can't use, or one another agent there answers to. */
function slackNameError(refusal: AgentSlackNameRefusal): ApiHttpError {
  return refusal.code === "agent_slack_name_taken"
    ? agentError(409, refusal.code, refusal.message, {
        connectionId: refusal.connectionId,
        slackTeamName: refusal.slackTeamName,
      })
    : agentError(422, refusal.code, refusal.message, { problem: refusal.problem });
}

function notFound(): ApiHttpError {
  return new ApiHttpError(404, { code: "not_found", message: "Agent not found", retryable: false });
}

/** Cursor of a chat list: the last chat's start and id. */
function encodeChatCursor(chat: { cursorAt: string; sessionId: string }): string {
  return Buffer.from(`${chat.cursorAt}|${chat.sessionId}`).toString("base64url");
}

function decodeChatCursor(
  value: string | undefined,
): { createdAt: string; sessionId: string } | null {
  if (!value) return null;
  const [at, sessionId] = Buffer.from(value, "base64url").toString("utf8").split("|");
  // Microseconds are kept, so chats made in the same millisecond page correctly.
  if (
    !at ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/u.test(at) ||
    Number.isNaN(new Date(at).getTime()) ||
    !z.string().uuid().safeParse(sessionId).success
  ) {
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: "cursor is not one this list returned",
      retryable: false,
    });
  }
  return { createdAt: at, sessionId: sessionId! };
}

function limitParam(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(100, Math.trunc(parsed)) : fallback;
}

/** Create the agent's Memory collection, as the person or key making the request. */
async function ensureAgentMemory(
  deps: ApiRouteDeps,
  context: RequestContext,
  agent: AgentRecord,
): Promise<AgentRecord> {
  const { agent: updated } = await ensureAgentMemoryCollection(
    deps.db,
    context.home,
    agent,
    (save) =>
      withAccessGrantSessionRlsContext(deps, context.grant, async () =>
        save(await knowledgeContextForAccess(deps, context.access, "documents:manage")),
      ),
  );
  return updated;
}

/**
 * A guided setup's trigger request as the server saves it: an automation
 * that starts a new chat with the setup's agent, visible like the agent,
 * whose prompt ends with the Slack update when the setup posts one, and
 * whose fixed Opengeni bot destination is the setup's chosen channel.
 */
export function agentSetupTriggerRequest(
  trigger: Record<string, unknown>,
  input: {
    agent: Pick<AgentRecord, "id" | "visibility">;
    sessionId: string;
    choice: AgentSetupChoice;
  },
): Record<string, unknown> {
  const agentConfig =
    typeof trigger.agentConfig === "object" && trigger.agentConfig !== null
      ? (trigger.agentConfig as Record<string, unknown>)
      : {};
  const metadata =
    typeof trigger.metadata === "object" && trigger.metadata !== null
      ? (trigger.metadata as Record<string, unknown>)
      : {};
  const updates = input.choice.updates;
  const { targetSessionId: _targetSessionId, ...rest } = trigger;
  return {
    ...rest,
    runMode: "new_session_per_run",
    // A shared agent's trigger follows the rule for any new automation: Only me
    // when it listens to something only this person sees, unless they share it.
    ...(input.agent.visibility === "private" ? { visibility: "private" } : {}),
    metadata: { ...metadata, agentSetupSessionId: input.sessionId },
    agentConfig: {
      ...agentConfig,
      agentId: input.agent.id,
      prompt: agentSetupRunPrompt(
        typeof agentConfig.prompt === "string" ? agentConfig.prompt : "",
        updates,
      ),
      ...(updates?.slackBotConnectionId && updates.slackBotChannelId
        ? {
            slackBotConnectionId: updates.slackBotConnectionId,
            slackBotChannelId: updates.slackBotChannelId,
          }
        : {}),
    },
  };
}

/** A setup's trigger as read, including one removed since (`deletedAt`). */
type SetupTrigger = ScheduledTask & { deletedAt: string | null };

/** Why a setup's trigger couldn't be added, in words a person can act on, with its code. */
function agentSetupTriggerError(error: unknown): { message: string; code?: string } {
  if (error instanceof ScheduledTaskSyncError) {
    return {
      message: "Its trigger's schedule couldn't be saved. Turn it on again to retry.",
      code: "schedule_sync_failed",
    };
  }
  if (error instanceof ApiHttpError) {
    const code = typeof error.details?.code === "string" ? error.details.code : error.code;
    return { message: error.message, code };
  }
  if (error instanceof HTTPException) {
    return { message: error.message || "Its trigger couldn't be added." };
  }
  if (error instanceof MissingPermissionRefusal) {
    return {
      message: "You can't add automations in this workspace, so its trigger isn't on.",
      code: "missing_permission",
    };
  }
  return { message: "Its trigger couldn't be added. Add it on the agent's page." };
}

export function registerAgentRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db } = deps;
  const base = "/v1/workspaces/:workspaceId/agents";
  // Ask an admin: five requests at once per person and workspace, then one a minute.
  const setupRequestLimiter = new PublicSetupRateLimiter({
    clientCapacity: 5,
    clientRefillPerSecond: 1 / 60,
    globalCapacity: 1_000,
    globalRefillPerSecond: 50,
  });

  async function requestContext(
    c: Context,
    permission: "sessions:read" | "sessions:create" | "workspace:admin",
  ): Promise<RequestContext> {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, permission);
    const grant = access.grant;
    return {
      access,
      grant,
      viewer: await agentViewerForGrant(db, grant),
      home: { accountId: grant.accountId, workspaceId },
    };
  }

  function agentIdParam(c: Context): string {
    const parsed = z.string().uuid().safeParse(c.req.param("agentId"));
    if (!parsed.success) throw notFound();
    return parsed.data;
  }

  async function requireVisibleAgent(c: Context, context: RequestContext): Promise<AgentRecord> {
    const agent = await getAgent(db, context.home, agentIdParam(c));
    if (!agent || !agentVisibleTo(context.viewer, agent)) throw notFound();
    return agent;
  }

  const EDIT_REFUSED = "Only whoever made this agent, or a workspace admin, can change it.";
  const MANAGE_REFUSED =
    "Only whoever made this agent, or a workspace admin, can change who can use or edit it, or delete it.";

  function forbidden(message: string): ApiHttpError {
    return new ApiHttpError(403, { code: "forbidden", message, retryable: false });
  }

  function requireEditable(context: RequestContext, agent: AgentRecord): void {
    if (!agentEditableBy(context.viewer, agent)) throw forbidden(EDIT_REFUSED);
  }

  /**
   * An agent or key limited to some workspaces changes no agent that the whole
   * organization uses, as on the organization's own page of agents.
   */
  function requireReachOf(c: Context, agent: AgentRecord): void {
    if (agent.organizationAccess) requireAgentEveryWorkspace(c, "An agent for the organization");
  }

  /** Who can use or edit it, and deleting it: its creator or an admin. */
  function requireManageable(context: RequestContext, agent: AgentRecord): void {
    if (!agentManageableBy(context.viewer, agent)) throw forbidden(MANAGE_REFUSED);
  }

  /**
   * Letting anyone in the organization use an agent opens it beyond its
   * workspace, so it takes the organization's owner or one of its admins
   * (organization administration, not the owner-only `account:admin`).
   * Narrowing it back does not.
   */
  function requireOrganizationAccessAdmin(context: RequestContext): void {
    if (!isOrganizationAdmin(context)) throw new MissingPermissionRefusal("account:admin");
  }

  async function memoryReviewFirst(context: RequestContext): Promise<boolean> {
    try {
      return await withAccessGrantSessionRlsContext(deps, context.grant, async () => {
        const knowledge = await knowledgeContextForAccess(deps, context.access, "workspace:read");
        const settings = await getAgentLearningSettings(db, knowledge, "workspace");
        return settings.settings.knowledge === "review_first";
      });
    } catch {
      return false;
    }
  }

  /** The organization's owner or one of its admins, signed in as themselves. */
  function isOrganizationAdmin(context: RequestContext): boolean {
    return authorizationHoldsOrganizationAdministration(context.access);
  }

  /** Slack workspace names by installation, read from each installation's own workspace. */
  async function slackTeamNames(
    accountId: string,
    installs: readonly AgentSlackInstallRecord[],
  ): Promise<Map<string, string | null>> {
    const names = new Map<string, string | null>();
    const homes = new Set(installs.map((install) => install.installWorkspaceId));
    for (const workspaceId of homes) {
      const bindings = await listSlackInstallationBindings(db, { accountId, workspaceId }).catch(
        () => [],
      );
      for (const binding of bindings) names.set(binding.connectionId, binding.slackTeamName);
    }
    return names;
  }

  async function viewContext(
    context: RequestContext,
    agents: readonly AgentRecord[],
  ): Promise<AgentViewContext> {
    const installs = await listAgentSlackInstalls(
      db,
      context.home,
      agents.map((agent) => agent.id),
    );
    return {
      viewer: context.viewer,
      installs,
      slackTeamNames: await slackTeamNames(context.home.accountId, installs),
      memoryReviewFirst: await memoryReviewFirst(context),
      viewerIsOrganizationAdmin: isOrganizationAdmin(context),
    };
  }

  async function agentBody(context: RequestContext, agent: AgentRecord) {
    return AgentResponse.parse({ agent: agentView(agent, await viewContext(context, [agent])) });
  }

  // --- Agents ------------------------------------------------------------

  app.get(base, async (c) => {
    const context = await requestContext(c, "sessions:read");
    c.header("cache-control", "private, no-store");
    const filter = AgentListFilter.safeParse(c.req.query("filter") ?? "all");
    const agents = await listAgents(db, context.home, {
      viewerSubjectId: context.viewer.privateSubject,
      filter: filter.success ? filter.data : "all",
    });
    const view = await viewContext(context, agents);
    return c.json(
      ListAgentsResponse.parse({ agents: agents.map((agent) => agentSummaryView(agent, view)) }),
    );
  });

  /**
   * Readiness of every agent the viewer can see, reading the catalog once
   * (the Agents list). Registered before `/:agentId`.
   */
  app.get(`${base}/readiness`, async (c) => {
    const context = await requestContext(c, "sessions:read");
    c.header("cache-control", "private, no-store");
    const agents = await listAgents(db, context.home, {
      viewerSubjectId: context.viewer.privateSubject,
      filter: "all",
    });
    const readiness = await setupReadinessForMany(
      deps,
      context.grant,
      agents.map((agent) =>
        agent.templateKey ? agentTemplateByKey(agent.templateKey)?.setup : undefined,
      ),
      // GitHub events only for agents whose own triggers run on them.
      await agentsReadinessPurposes(
        db,
        context.grant.workspaceId,
        context.viewer.privateSubject,
        agents,
      ),
    );
    return c.json(
      AgentReadinessListResponse.parse({
        agents: agents.map((agent, index) => ({ agentId: agent.id, readiness: readiness[index] })),
      }),
    );
  });

  // The workspace's cloud identities an agent can choose, by name: any member
  // may use any of them, so any member may see them (not their settings).
  app.get(`${base}/cloud-identities`, async (c) => {
    const context = await requestContext(c, "sessions:read");
    c.header("cache-control", "private, no-store");
    return c.json(
      ListAgentCloudIdentitiesResponse.parse({
        identities: await agentCloudIdentityChoices(db, context.home),
      }),
    );
  });

  app.get(`${base}/:agentId`, async (c) => {
    const context = await requestContext(c, "sessions:read");
    c.header("cache-control", "private, no-store");
    return c.json(await agentBody(context, await requireVisibleAgent(c, context)));
  });

  app.post(base, async (c) => {
    const context = await requestContext(c, "sessions:create");
    const request = await parseRequestJson(c, CreateAgentRequest);
    return c.json(
      await agentBody(context, (await createAgentFor(context, request, null)).agent),
      201,
    );
  });

  // --- Ready-made agents ("Add an agent") --------------------------------

  const templatesBase = "/v1/workspaces/:workspaceId/agent-templates";

  app.get(templatesBase, async (c) => {
    await requestContext(c, "sessions:read");
    return c.json(ListAgentTemplatesResponse.parse({ templates: agentTemplates() }));
  });

  /**
   * Add a ready-made agent: an ordinary agent with the template's
   * Instructions, Memory, Can use and Skills. Its suggested triggers are not
   * created; the agent page offers them to set up.
   */
  app.post(`${templatesBase}/:templateKey/agents`, async (c) => {
    const context = await requestContext(c, "sessions:create");
    const template = agentTemplateByKey(c.req.param("templateKey") ?? "");
    if (!template) {
      throw agentError(
        404,
        "agent_template_not_found",
        "There is no ready-made agent with that key.",
      );
    }
    const overrides = await parseRequestJson(c, CreateAgentFromTemplateRequest);
    const request = CreateAgentRequest.parse({
      name: overrides.name ?? template.name,
      description: template.description,
      avatar: template.avatar,
      visibility: overrides.visibility ?? "workspace",
      ...(overrides.editAccess ? { editAccess: overrides.editAccess } : {}),
      instructions: template.instructions,
      memoryEnabled: template.memoryEnabled,
      toolPermissions: template.toolPermissions,
      skills: template.skills,
      ...(overrides.repositories ? { repositories: overrides.repositories } : {}),
    });
    return c.json(
      await agentBody(context, (await createAgentFor(context, request, template.key)).agent),
      201,
    );
  });

  /**
   * Readiness of a ready-made agent before it is added (the Enable page): its
   * connections, which the viewer already has, and what keeps it off.
   */
  app.get(`${templatesBase}/:templateKey/readiness`, async (c) => {
    const context = await requestContext(c, "sessions:read");
    const template = agentTemplateByKey(c.req.param("templateKey") ?? "");
    if (!template) {
      throw agentError(
        404,
        "agent_template_not_found",
        "There is no ready-made agent with that key.",
      );
    }
    return c.json(
      SetupReadinessResponse.parse({
        readiness: await setupReadinessFor(deps, context.grant, template.setup, {
          githubEvents: templateTriggerUsesGitHubEvents(template, c.req.query("trigger")),
        }),
      }),
    );
  });

  /**
   * "Ask an admin" on the Enable page: someone who can't connect what a setup
   * needs asks the workspace's admins in their inbox, linking back to that
   * Enable step. Asking again never asks twice. `unavailable` when no admin
   * could be asked (a Personal workspace, or the database doesn't allow it
   * yet); the page then shares a link instead.
   */
  app.post("/v1/workspaces/:workspaceId/setup-connection-requests", async (c) => {
    const context = await requestContext(c, "sessions:read");
    const requester = context.grant.subjectId;
    if (!requester) {
      throw new ApiHttpError(403, {
        code: "forbidden",
        message: "Only a person can ask an admin.",
      });
    }
    const request = await parseRequestJson(c, SetupConnectionRequest);
    const workspaceId = context.grant.workspaceId;
    // The Enable step, on the Enable page or on Get started, in this workspace.
    if (
      !["enable", "get-started"].some((page) =>
        request.returnPath.startsWith(`/workspaces/${workspaceId}/${page}?`),
      )
    ) {
      throw new ApiHttpError(400, {
        code: "validation_failed",
        message: "returnPath must be an Enable step in this workspace.",
      });
    }
    // Only a connection some ready-made item needs, named as that item names it.
    const connection = readyMadeSetupConnection(request.provider);
    if (!connection) {
      throw new ApiHttpError(400, {
        code: "validation_failed",
        message: "No ready-made setup needs this connection.",
      });
    }
    if (!setupRequestLimiter.take(`${context.grant.accountId}:${workspaceId}:${requester}`)) {
      throw new ApiHttpError(429, {
        code: "limit_exceeded",
        message: "Too many requests. Try again in a minute.",
        retryable: true,
      });
    }
    // Someone who may connect it (or already has) connects it instead. GitHub
    // is read for event triggers, the App only an admin installs.
    const readiness = await setupReadinessFor(
      deps,
      context.grant,
      { connections: [{ ...connection, required: true }] },
      { githubEvents: true },
    );
    const state = readiness.connections[0];
    if (state?.connected || state?.canConnect) {
      throw new ApiHttpError(409, {
        code: "conflict",
        message: state.connected
          ? `${connection.name} is already connected.`
          : `You can connect ${connection.name} yourself.`,
      });
    }
    const asked = await requestSetupConnection(db, {
      accountId: context.grant.accountId,
      workspaceId,
      requesterSubjectId: requester,
      requesterLabel: await personLabel(deps, workspaceId, requester),
      provider: connection.provider,
      name: connection.name,
      link: request.returnPath,
    });
    return c.json(
      SetupConnectionRequestResponse.parse(
        asked === null
          ? { status: "unavailable", adminsAsked: 0 }
          : asked > 0
            ? { status: "requested", adminsAsked: asked }
            : { status: "already_asked", adminsAsked: 0 },
      ),
    );
  });

  /**
   * Readiness of an agent for the viewer: an agent added from a ready-made
   * one needs that template's required connections; any other is ready.
   * Its triggers can't be turned on until it is (routes/scheduled-tasks.ts).
   */
  app.get(`${base}/:agentId/readiness`, async (c) => {
    const context = await requestContext(c, "sessions:read");
    const agent = await requireVisibleAgent(c, context);
    const template = agent.templateKey ? agentTemplateByKey(agent.templateKey) : undefined;
    return c.json(
      SetupReadinessResponse.parse({
        readiness: await setupReadinessFor(
          deps,
          context.grant,
          template?.setup,
          // A named trigger (Enable), else the agent's own triggers.
          template && c.req.query("trigger")
            ? { githubEvents: templateTriggerUsesGitHubEvents(template, c.req.query("trigger")) }
            : ((
                await agentsReadinessPurposes(
                  db,
                  context.grant.workspaceId,
                  context.viewer.privateSubject,
                  [agent],
                )
              )[0] ?? {}),
        ),
      }),
    );
  });

  async function createAgentFor(
    context: RequestContext,
    request: z.output<typeof CreateAgentRequest>,
    templateKey: string | null,
    options: { id?: string; claim?: (tx: Database) => Promise<boolean> } = {},
  ): Promise<{ agent: AgentRecord; created: boolean }> {
    const { grant, viewer, home } = context;
    const access = agentVisibilityRecord(request.visibility);
    if (access.organizationAccess) requireOrganizationAccessAdmin(context);
    if (access.visibility === "private" && viewer.subjectId === null) {
      throw new ApiHttpError(422, {
        code: "validation_failed",
        message:
          "Only a person can keep an agent to themselves. Share it with the workspace instead.",
        retryable: false,
      });
    }
    if (
      request.sourceSessionId !== null &&
      !(await getSessionForSubject(db, home.workspaceId, request.sourceSessionId, grant.subjectId))
    ) {
      throw new ApiHttpError(422, {
        code: "validation_failed",
        message: "sourceSessionId must be a chat in this workspace that you can open.",
        retryable: false,
      });
    }
    await requireUsableSessionAvatar(deps, grant, request.avatar, {
      sharedWithWorkspace: access.visibility === "workspace",
    });
    if (access.visibility === "workspace") {
      const refusal = await agentSlackNameRefusal(deps, home, {
        // An agent added under a fixed id (a guided setup) doesn't clash with itself.
        agentId: options.id ?? null,
        name: request.name,
      });
      if (refusal) throw slackNameError(refusal);
    }
    // Its own model must be one this workspace offers and allows.
    const ownModel = await agentModelSettingForSave(db, deps.settings, home, {
      model: request.model,
      reasoningEffort: request.reasoningEffort,
      current: null,
    });
    const repositories =
      request.repositories.length > 0
        ? await agentRepositoriesForSave(
            workspaceRepositoryCatalog(deps, home.workspaceId),
            request.repositories,
            [],
            hasPermission(grant.permissions, "github:use"),
          )
        : [];
    const cloudIdentities = await agentCloudIdentitiesForSave(
      db,
      home,
      request.cloudIdentities,
      {},
    );
    if ("problem" in cloudIdentities) {
      throw agentError(400, "agent_setup_invalid", cloudIdentities.problem, {
        problem: cloudIdentities.problem,
      });
    }
    let created: { agent: AgentRecord; created: boolean };
    try {
      created = await createAgent(
        db,
        home,
        {
          ...(options.id ? { id: options.id } : {}),
          visibility: access.visibility,
          ownerSubjectId: access.visibility === "private" ? viewer.subjectId : null,
          organizationAccess: access.organizationAccess,
          editAccess: request.editAccess,
          ...(ownModel ?? {}),
          name: request.name,
          description: request.description,
          avatar: request.avatar,
          instructions: request.instructions,
          firstMessage: request.firstMessage,
          memoryEnabled: request.memoryEnabled,
          toolPermissions: request.toolPermissions,
          skills: request.skills,
          repositories,
          cloudIdentities: cloudIdentities.cloudIdentities,
          templateKey,
          origin: "app",
          sourceSessionId: request.sourceSessionId,
          createdBySubjectId: viewer.subjectId,
          maxPerWorkspace: AGENTS_PER_WORKSPACE_MAX,
        },
        options.claim ? { claim: options.claim } : {},
      );
    } catch (error) {
      if (error instanceof AgentLimitError) {
        throw agentError(409, "agent_limit_reached", error.message);
      }
      throw privateOwnerError(error);
    }
    // Read it back with where it is available in Slack.
    await ensureAgentInLinkedSlack(deps, home, created.agent);
    return {
      agent: await ensureAgentMemory(
        deps,
        context,
        (await getAgent(db, home, created.agent.id)) ?? created.agent,
      ),
      created: created.created,
    };
  }

  // --- Guided setup (docs/agents.md, "Guided setup from the Agents page") --

  /**
   * A guided setup is kept on its chat (`metadata.agentSetup`). Reading it
   * needs what reading the chat needs; changing it or turning its agent on is
   * for the person who started the chat, never an agent's own credentials.
   */
  const setupBase = "/v1/workspaces/:workspaceId/sessions/:sessionId/agent-setup";

  function setupError(status: number, code: AgentSetupErrorCode, message: string): ApiHttpError {
    return new ApiHttpError(status, {
      code: status === 409 ? "conflict" : status === 404 ? "not_found" : "validation_failed",
      message,
      // Repeating the same request fails the same way: read the setup again first.
      retryable: false,
      details: { code },
    });
  }

  async function requireSetupChat(
    c: Context,
    context: RequestContext,
    change: boolean,
  ): Promise<{ sessionId: string; record: AgentSetupRecord }> {
    const sessionId = z.string().uuid().safeParse(c.req.param("sessionId"));
    const subjectId = context.grant.subjectId;
    const session =
      sessionId.success && subjectId
        ? await getSessionForSubject(db, context.home.workspaceId, sessionId.data, subjectId)
        : null;
    const record = session ? agentSetupRecordOf(session.metadata) : null;
    if (!session || !record) {
      throw setupError(404, "agent_setup_not_found", "This chat isn't an agent setup.");
    }
    if (
      change &&
      (context.grant.principalKind === "agent_attempt" || session.createdBy.subjectId !== subjectId)
    ) {
      throw forbidden("Only the person who started this setup can change it or turn it on.");
    }
    return { sessionId: session.id, record };
  }

  /** Sets keys of the setup's record while `expect` holds, and tells its open views. */
  async function saveSetup(
    context: RequestContext,
    sessionId: string,
    set: Record<string, unknown>,
    expect?: Record<string, number | boolean | null>,
    stamp?: string,
  ): Promise<boolean> {
    const events = await updateSessionAgentSetupWithEvent(db, {
      workspaceId: context.home.workspaceId,
      sessionId,
      set,
      expect,
      stamp,
    });
    if (!events) return false;
    await publishDurableSessionEvents(deps.bus, context.home.workspaceId, sessionId, events);
    return true;
  }

  /**
   * The setup's one trigger, under its fixed id: the task that stands, or
   * the one the person removed since (never added again), or else saved now.
   * Nothing undoes a saved trigger (its schedule, if it can't be registered
   * now, is registered by the scheduler later), so whatever a Turn on reads
   * or saves stays, and Turn ons from any number of views, at any time,
   * agree on the one task. `trigger` null with `triggerError` when nothing
   * was saved (permission, consent, a limit, an invalid trigger), so the
   * next Turn on tries again.
   */
  async function addSetupTrigger(
    c: Context,
    context: RequestContext,
    input: { taskId: string; request: Record<string, unknown> },
  ): Promise<{
    trigger: SetupTrigger | null;
    triggerCreated: boolean;
    triggerError: { message: string; code?: string } | null;
  }> {
    const workspaceId = context.home.workspaceId;
    const existing = await getScheduledTaskIncludingDeleted(db, workspaceId, input.taskId);
    if (existing) return { trigger: existing, triggerCreated: false, triggerError: null };
    try {
      const authorization = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "scheduled_tasks:manage",
      );
      const trigger = await createScheduledTaskForRequest(c, deps, authorization, input.request, {
        id: input.taskId,
        keepOnSyncFailure: true,
      });
      return { trigger: { ...trigger, deletedAt: null }, triggerCreated: true, triggerError: null };
    } catch (error) {
      // A failed read is thrown: saying nothing was saved could be false.
      const now = await getScheduledTaskIncludingDeleted(db, workspaceId, input.taskId);
      if (now) {
        // Saved: by another view first (this one's save then conflicted), or
        // by this one, whose sync then failed outside its transaction (the
        // registration entry saved with it has the scheduler register it).
        return {
          trigger: now,
          triggerCreated: error instanceof ScheduledTaskSyncError,
          triggerError: null,
        };
      }
      const triggerError = agentSetupTriggerError(error);
      deps.observability?.warn("Agent setup trigger could not be added", {
        workspaceId,
        taskId: input.taskId,
        errorName: error instanceof Error ? error.name : typeof error,
        ...(triggerError.code ? { code: triggerError.code } : {}),
      });
      return { trigger: null, triggerCreated: false, triggerError };
    }
  }

  /** The ready-made agent's Can use for a choice, or a 422 past an agent's rule limit. */
  function setupAgentRules(
    template: AgentTemplate,
    choice: AgentSetupChoice,
  ): AgentToolPermissionRule[] {
    try {
      return agentSetupAgentRules(template.toolPermissions, choice);
    } catch (error) {
      if (error instanceof AgentSetupTooManyRulesError) {
        throw setupError(422, "agent_setup_too_many_rules", error.message);
      }
      throw error;
    }
  }

  async function setupView(
    context: RequestContext,
    sessionId: string,
    record: AgentSetupRecord,
    known: { agent?: AgentRecord | null; trigger?: SetupTrigger | null } = {},
  ): Promise<AgentSetup> {
    const readyMade = record.templateKey !== null && !!agentTemplateByKey(record.templateKey);
    const agentId = readyMade ? agentSetupAgentId(sessionId) : null;
    const triggerTaskId = agentSetupTriggerTaskId(sessionId, record.triggerAttempt);
    // Read from the trigger itself, never from a note beside it: added once
    // its task is saved, and still added (not added again) once removed.
    const [agent, trigger] = await Promise.all([
      !agentId
        ? null
        : known.agent !== undefined
          ? known.agent
          : getAgent(db, context.home, agentId),
      !agentId
        ? null
        : known.trigger !== undefined
          ? known.trigger
          : getScheduledTaskIncludingDeleted(db, context.home.workspaceId, triggerTaskId),
    ]);
    // Where its schedule stands with the scheduler, from its registration entry.
    const registration =
      trigger && !trigger.deletedAt
        ? await scheduledTaskScheduleRegistration(db, context.home.workspaceId, triggerTaskId)
        : "registered";
    return {
      sessionId,
      templateKey: record.templateKey,
      describe: record.describe,
      choice: record.choice,
      plan: record.plan,
      revision: record.revision,
      active: record.activatedRevision !== null || record.agentAdded,
      agentId,
      agentAdded: agent !== null,
      triggerAdded: trigger !== null,
      triggerTaskId: trigger && !trigger.deletedAt ? triggerTaskId : null,
      triggerPending: registration === "pending",
      triggerFailed: registration === "failed",
    };
  }

  app.get(setupBase, async (c) => {
    const context = await requestContext(c, "sessions:read");
    c.header("cache-control", "private, no-store");
    const { sessionId, record } = await requireSetupChat(c, context, false);
    return c.json(AgentSetupResponse.parse({ setup: await setupView(context, sessionId, record) }));
  });

  /**
   * Saves a changed choice or plan, at the revision the reader saw, for every
   * view of the chat; what a save leaves out stays. Once on, the agent's own
   * page changes it.
   */
  app.put(setupBase, async (c) => {
    const context = await requestContext(c, "sessions:create");
    const { sessionId, record } = await requireSetupChat(c, context, true);
    const request = await parseRequestJson(c, UpdateAgentSetupRequest);
    // A client that predates `posts` or `plan` leaves it out: keep the stored one.
    const sent = (await readRequestJson(c)) as { choice?: object; plan?: unknown };
    const alreadyOn = () =>
      setupError(
        409,
        "agent_setup_already_on",
        "This agent is on, so its setup can't change here. Change it on the agent's page.",
      );
    if (record.activatedRevision !== null || record.agentAdded) throw alreadyOn();
    // A Turn on still adding the agent (or one that failed after adding it)
    // hasn't noted it yet: the agent's own page changes it from here.
    if (record.templateKey && (await getAgent(db, context.home, agentSetupAgentId(sessionId)))) {
      throw alreadyOn();
    }
    const choice: AgentSetupChoice = !request.choice
      ? record.choice
      : sent.choice && Object.hasOwn(sent.choice, "posts")
        ? request.choice
        : { ...request.choice, posts: record.choice.posts };
    const plan = Object.hasOwn(sent, "plan") ? request.plan || null : record.plan;
    const template = record.templateKey ? agentTemplateByKey(record.templateKey) : undefined;
    if (!request.choice && !Object.hasOwn(sent, "plan")) {
      throw new ApiHttpError(400, {
        code: "validation_failed",
        message: "Send a choice, a plan or both.",
        retryable: false,
      });
    }
    // Only a ready-made agent's Turn on adds a plan; a described one's chat adds its agent itself.
    if (!template && Object.hasOwn(sent, "plan") && plan !== null) {
      throw setupError(
        422,
        "agent_setup_not_ready_made",
        "Only a ready-made agent's setup keeps a plan; this chat adds its agent itself.",
      );
    }
    if (template) setupAgentRules(template, choice);
    // A schedule the scheduler can't run as chosen is refused here, rather
    // than at Turn on.
    if (request.choice) requireSetupScheduleRunnable(choice);
    const next: AgentSetupRecord = {
      ...record,
      choice,
      plan,
      revision: request.expectedRevision + 1,
    };
    const saved =
      request.expectedRevision === record.revision &&
      (await saveSetup(
        context,
        sessionId,
        { choice: next.choice, plan: next.plan, revision: next.revision },
        { revision: request.expectedRevision, activatedRevision: null },
        // A plan the chat wrote before this may count on what it takes away.
        agentSetupRemovesAccess(record.choice, choice) ? "accessRemovedAt" : undefined,
      ));
    if (!saved) {
      if ((await requireSetupChat(c, context, true)).record.activatedRevision !== null) {
        throw alreadyOn();
      }
      throw setupError(
        409,
        "agent_setup_revision_conflict",
        "This setup was changed in another window. Reload to see the change.",
      );
    }
    return c.json(AgentSetupResponse.parse({ setup: await setupView(context, sessionId, next) }));
  });

  /**
   * Turn on a ready-made agent's setup. The first call fixes the choice at
   * its revision (later changes are refused), then adds its agent, once,
   * under the id the chat fixes, with the chosen tools, scope and approvals;
   * then, when the request carries one, its one trigger. Again, from any
   * view, it finds the same agent and adds nothing twice; a trigger removed
   * since isn't added back. A trigger that fails leaves the agent on, says
   * why, and is retried by the next call.
   */
  app.post(`${setupBase}/activate`, async (c) => {
    const context = await requestContext(c, "sessions:create");
    const setup = await requireSetupChat(c, context, true);
    const { sessionId } = setup;
    let record = setup.record;
    const request = await parseRequestJson(c, ActivateAgentSetupRequest);
    const conflict = () =>
      setupError(
        409,
        "agent_setup_revision_conflict",
        "This setup was changed in another window. Check it again before turning it on.",
      );
    if (request.expectedRevision !== record.revision) throw conflict();
    // The plan the person saw, so a view that doesn't show it can't turn it
    // on. Once fixed (with its revision), the plan can't change: a later call
    // (a trigger retried, another view) needn't name it.
    if (record.activatedRevision === null && (request.plan || null) !== record.plan) {
      throw setupError(
        409,
        "agent_setup_revision_conflict",
        "This setup's plan isn't the one shown. Check it again before turning it on.",
      );
    }
    const template = record.templateKey ? agentTemplateByKey(record.templateKey) : undefined;
    if (!template) {
      throw setupError(
        422,
        "agent_setup_not_ready_made",
        "Only a ready-made agent's setup turns on here; this chat adds its agent itself.",
      );
    }
    if (record.activatedRevision === null) {
      // Checked again before anything is added: a choice saved with the
      // chat (not through the PUT) may name a schedule the scheduler can't
      // run, and refused now, it can still be changed.
      requireSetupScheduleRunnable(record.choice);
      setupAgentRules(template, record.choice);
      // Fix the choice: from here the agent and trigger come from it alone.
      const fixed = await saveSetup(
        context,
        sessionId,
        { activatedRevision: record.revision },
        { revision: record.revision, activatedRevision: null },
      );
      if (fixed) record = { ...record, activatedRevision: record.revision };
      else {
        // Another view turned it on at the same revision, or changed it first.
        record = (await requireSetupChat(c, context, true)).record;
        if (record.activatedRevision === null || record.revision !== request.expectedRevision) {
          throw conflict();
        }
      }
    }
    const { choice } = record;
    // Everything below is for this revision's choice and plan, and lands
    // only while the setup is still at it: an edit accepted meanwhile (after
    // a failed view reopened the choice) wins, and this Turn on adds nothing.
    const { revision } = record;
    const agentId = agentSetupAgentId(sessionId);
    let agent = await getAgent(db, context.home, agentId);
    let agentCreated = false;
    if (!agent) {
      if (record.agentAdded) {
        throw setupError(
          409,
          "agent_setup_agent_removed",
          "This setup's agent was removed. Start a new setup to add it again.",
        );
      }
      let added: Awaited<ReturnType<typeof createAgentFor>>;
      try {
        added = await createAgentFor(
          context,
          CreateAgentRequest.parse({
            name: request.name ?? template.name,
            description: template.description,
            avatar: template.avatar,
            visibility: "workspace",
            // Shared agents added in the app stay editable by everyone (docs/agents.md).
            editAccess: "everyone",
            instructions: agentSetupInstructions(
              template.instructions,
              choice.scope,
              agentSetupPosts(template.setup?.posts, choice.posts),
              record.plan,
            ),
            memoryEnabled: template.memoryEnabled,
            toolPermissions: setupAgentRules(template, choice),
            skills: template.skills,
            repositories: choice.repositories,
            sourceSessionId: sessionId,
          }),
          template.key,
          {
            id: agentId,
            // Added with its agent, in one transaction, or neither is.
            claim: (tx) =>
              setSessionAgentSetupFields(tx, {
                workspaceId: context.home.workspaceId,
                sessionId,
                set: { agentAdded: true, activatedRevision: revision },
                expect: { revision, agentAdded: false },
              }),
          },
        );
      } catch (error) {
        if (error instanceof AgentClaimLostError) {
          // Changed since it was read, or (at the same revision) its agent
          // was added and removed since.
          const now = (await requireSetupChat(c, context, true)).record;
          if (now.revision === revision && now.agentAdded) {
            throw setupError(
              409,
              "agent_setup_agent_removed",
              "This setup's agent was removed. Start a new setup to add it again.",
            );
          }
          throw conflict();
        }
        // The agent couldn't be added (for example a chosen repository the
        // person can't use): unfix the choice so it can be changed and turned
        // on again, unless another view has added the agent meanwhile. If it
        // was saved before a later step failed, its claim noted it already.
        if (record.activatedRevision !== null) {
          const exists = await getAgent(db, context.home, agentId).catch(() => undefined);
          if (exists === null) {
            await saveSetup(
              context,
              sessionId,
              { activatedRevision: null },
              { activatedRevision: record.activatedRevision, agentAdded: false },
            ).catch(() => false);
          } else if (exists) {
            // Open views read it again (best effort: they also read it on focus).
            await saveSetup(context, sessionId, {}).catch(() => false);
          }
        }
        throw error;
      }
      agent = added.agent;
      agentCreated = added.created;
    }
    if (agentCreated) {
      record = { ...record, agentAdded: true, activatedRevision: revision };
      // Open views read the setup again (best effort: they also read it on focus).
      await saveSetup(context, sessionId, {}).catch(() => false);
    } else if (!record.agentAdded) {
      // Added by another view: this one goes on only for the same revision
      // (noting it, for an agent added without its note). Once noted, the
      // setup can't change, so its trigger below comes from this choice.
      const noted = await saveSetup(
        context,
        sessionId,
        { agentAdded: true, activatedRevision: revision },
        { revision },
      );
      if (!noted) throw conflict();
      record = { ...record, agentAdded: true, activatedRevision: revision };
    }
    let triggerCreated = false;
    let triggerError: { message: string; code?: string } | null = null;
    let trigger: SetupTrigger | null | undefined;
    const triggerRequest = choice.when.kind !== "manual" ? request.trigger : null;
    if (triggerRequest && monthlySetupTrigger(choice, triggerRequest)) {
      // Nothing is saved: it would run every day.
      triggerError = { message: MONTHLY_SCHEDULE_UNSUPPORTED, code: "validation_failed" };
    } else if (triggerRequest) {
      ({ trigger, triggerCreated, triggerError } = await addSetupTrigger(c, context, {
        taskId: agentSetupTriggerTaskId(sessionId, record.triggerAttempt),
        request: agentSetupTriggerRequest(triggerRequest, { agent, sessionId, choice }),
      }));
      // Open views read the setup again and see its trigger (best effort:
      // they also read it on focus).
      if (triggerCreated) await saveSetup(context, sessionId, {}).catch(() => false);
    }
    // A trigger saved whose schedule is still registering isn't an error:
    // the setup's triggerPending says so, and the scheduler finishes it.
    const view = await setupView(context, sessionId, record, {
      agent,
      ...(trigger !== undefined ? { trigger } : {}),
    });
    return c.json(
      ActivateAgentSetupResponse.parse({
        setup: view,
        agent: agentVisibleTo(context.viewer, agent)
          ? agentView(agent, await viewContext(context, [agent]))
          : null,
        agentCreated,
        triggerCreated,
        triggerError,
      }),
    );
  });

  app.patch(`${base}/:agentId`, async (c) => {
    const context = await requestContext(c, "sessions:create");
    const current = await requireVisibleAgent(c, context);
    requireEditable(context, current);
    requireReachOf(c, current);
    const request = await parseRequestJson(c, UpdateAgentRequest);
    const { grant, viewer, home } = context;
    const access = agentVisibilityRecord(request.visibility ?? agentVisibilityValue(current));
    const visibility = access.visibility;
    const changesVisibility = visibility !== current.visibility;
    const changesOrganizationAccess = access.organizationAccess !== current.organizationAccess;
    const changesEditAccess =
      request.editAccess !== undefined && request.editAccess !== current.editAccess;
    // Who can use or edit it stays with its creator and admins.
    const manages = changesVisibility || changesOrganizationAccess || changesEditAccess;
    if (manages) requireManageable(context, current);
    if (access.organizationAccess && changesOrganizationAccess) {
      requireOrganizationAccessAdmin(context);
    }
    // Making it Only me takes it out of Slack (see updateAgent).
    if (changesVisibility && visibility === "private") {
      if (!agentViewerCanMakePrivate(viewer, current)) {
        throw new ApiHttpError(current.createdBySubjectId === null ? 422 : 403, {
          code: current.createdBySubjectId === null ? "validation_failed" : "forbidden",
          message:
            current.createdBySubjectId === null
              ? "No person made this agent, so it can't become Only me."
              : "Only whoever made this agent, or a workspace admin, can make it Only me.",
          retryable: false,
        });
      }
    }
    // A shared agent's name is how people ask it in Slack: checked when it
    // changes and when the agent becomes shared. An older name that is kept
    // is never rechecked, so older agents still save.
    const renames =
      request.name !== undefined &&
      slackAgentNameKey(request.name) !== slackAgentNameKey(current.name);
    if (visibility === "workspace" && (renames || changesVisibility)) {
      const refusal = await agentSlackNameRefusal(deps, home, {
        agentId: current.id,
        name: request.name ?? current.name,
      });
      if (refusal) throw slackNameError(refusal);
    }
    if (request.avatar !== undefined || changesVisibility) {
      const stored = SessionAvatar.safeParse(current.avatar);
      await requireUsableSessionAvatar(
        deps,
        grant,
        request.avatar === undefined ? (stored.success ? stored.data : null) : request.avatar,
        { sharedWithWorkspace: visibility === "workspace" },
      );
    }
    // Its own model must be one this workspace offers and allows. A save that
    // names neither field leaves a model the workspace has since dropped.
    const ownModel = await agentModelSettingForSave(db, deps.settings, home, {
      model: request.model,
      reasoningEffort: request.reasoningEffort,
      current: { model: current.model, reasoningEffort: agentReasoningEffortOf(current) },
    });
    const repositories =
      request.repositories !== undefined
        ? await agentRepositoriesForSave(
            workspaceRepositoryCatalog(deps, home.workspaceId),
            request.repositories,
            current.repositories,
            hasPermission(grant.permissions, "github:use"),
          )
        : undefined;
    const cloudIdentities =
      request.cloudIdentities !== undefined
        ? await agentCloudIdentitiesForSave(
            db,
            home,
            request.cloudIdentities,
            agentCloudIdentitiesFrom(current.cloudIdentities),
          )
        : undefined;
    if (cloudIdentities && "problem" in cloudIdentities) {
      throw agentError(400, "agent_setup_invalid", cloudIdentities.problem, {
        problem: cloudIdentities.problem,
      });
    }
    const outcome = await updateAgent(db, home, {
      agentId: current.id,
      expectedVersion: request.expectedVersion,
      actorSubjectId: viewer.subjectId,
      // Rechecked under the row lock: who can edit it may have just changed.
      authorize: (locked) =>
        manages ? agentManageableBy(viewer, locked) : agentEditableBy(viewer, locked),
      patch: {
        ...(request.name !== undefined ? { name: request.name } : {}),
        ...(request.description !== undefined ? { description: request.description } : {}),
        ...(request.avatar !== undefined ? { avatar: request.avatar } : {}),
        ...(request.instructions !== undefined ? { instructions: request.instructions } : {}),
        ...(request.firstMessage !== undefined ? { firstMessage: request.firstMessage } : {}),
        ...(request.memoryEnabled !== undefined ? { memoryEnabled: request.memoryEnabled } : {}),
        ...(request.toolPermissions !== undefined
          ? { toolPermissions: request.toolPermissions }
          : {}),
        ...(request.skills !== undefined ? { skills: request.skills } : {}),
        ...(repositories !== undefined ? { repositories } : {}),
        ...(cloudIdentities ? { cloudIdentities: cloudIdentities.cloudIdentities } : {}),
        ...(changesOrganizationAccess ? { organizationAccess: access.organizationAccess } : {}),
        ...(changesEditAccess && request.editAccess ? { editAccess: request.editAccess } : {}),
        ...(ownModel ?? {}),
        ...(changesVisibility
          ? {
              visibility,
              ownerSubjectId:
                visibility === "private"
                  ? current.visibility === "private"
                    ? current.ownerSubjectId
                    : current.createdBySubjectId
                  : null,
              // Memory follows who can use the agent: a new collection in the
              // new scope when Memory is on.
              clearMemoryCollection: current.memoryCollectionId !== null,
            }
          : {}),
      },
    }).catch((error: unknown) => {
      if (error instanceof AgentEditRefusedError) {
        throw forbidden(manages ? MANAGE_REFUSED : EDIT_REFUSED);
      }
      throw privateOwnerError(error);
    });
    if (outcome.kind === "not_found") throw notFound();
    if (outcome.kind === "version_conflict") {
      throw agentError(
        409,
        "agent_version_conflict",
        "This agent changed. Refresh and try again.",
        {
          currentVersion: outcome.current.version,
        },
      );
    }
    if (outcome.kind === "slack_name_taken") {
      throw agentError(
        409,
        "agent_slack_name_taken",
        "Another agent in that Slack workspace already has this name. Choose another name.",
        { connectionId: outcome.connectionId || null },
      );
    }
    await ensureAgentInLinkedSlack(deps, home, outcome.agent);
    const updated = (await getAgent(db, home, outcome.agent.id)) ?? outcome.agent;
    const agent = await ensureAgentMemory(deps, context, updated);
    return c.json(await agentBody(context, agent));
  });

  app.delete(`${base}/:agentId`, async (c) => {
    const context = await requestContext(c, "sessions:create");
    const agent = await requireVisibleAgent(c, context);
    requireManageable(context, agent);
    requireReachOf(c, agent);
    const deleted = await deleteAgent(db, context.home, agent.id, (locked) =>
      agentManageableBy(context.viewer, locked),
    ).catch((error: unknown) => {
      if (error instanceof AgentEditRefusedError) throw forbidden(MANAGE_REFUSED);
      throw error;
    });
    return c.json(DeleteAgentResponse.parse({ deleted }));
  });

  app.get(`${base}/:agentId/revisions`, async (c) => {
    const context = await requestContext(c, "sessions:read");
    c.header("cache-control", "private, no-store");
    const agent = await requireVisibleAgent(c, context);
    const before = Number(c.req.query("cursor"));
    const limit = limitParam(c.req.query("limit"), 20);
    const revisions = await listAgentRevisions(db, context.home, {
      agentId: agent.id,
      // Revisions are PostgreSQL integers; a cursor past them must not fail the read.
      beforeRevision:
        Number.isSafeInteger(before) && before > 0 ? Math.min(before, 2_147_483_647) : null,
      limit: limit + 1,
    });
    const page = revisions.slice(0, limit);
    return c.json(
      ListAgentRevisionsResponse.parse({
        revisions: page.map(agentRevisionView),
        nextCursor:
          revisions.length > limit && page.length > 0
            ? String(page[page.length - 1]!.revision)
            : null,
      }),
    );
  });

  app.get(`${base}/:agentId/chats`, async (c) => {
    const context = await requestContext(c, "sessions:read");
    c.header("cache-control", "private, no-store");
    const agent = await requireVisibleAgent(c, context);
    const filter = AgentChatsFilter.safeParse(c.req.query("filter") ?? "yours");
    const limit = limitParam(c.req.query("limit"), 30);
    const chats = await listAgentChats(db, context.home, {
      agentId: agent.id,
      viewerSubjectId: context.viewer.privateSubject,
      filter: filter.success ? filter.data : "yours",
      direct: c.req.query("direct") === "true",
      before: decodeChatCursor(c.req.query("cursor")),
      limit: limit + 1,
    });
    const page = chats.slice(0, limit);
    return c.json(
      ListAgentChatsResponse.parse({
        chats: page.map(agentChatView),
        nextCursor:
          chats.length > limit && page.length > 0 ? encodeChatCursor(page[page.length - 1]!) : null,
      }),
    );
  });

  // --- Slack -------------------------------------------------------------

  app.get(`${base}/:agentId/slack`, async (c) => {
    const context = await requestContext(c, "sessions:read");
    c.header("cache-control", "private, no-store");
    const agent = await requireVisibleAgent(c, context);
    // Available in every linked Slack workspace: catch up here too, for an
    // agent made before that or by a path that couldn't.
    const installs = await ensureAgentInLinkedSlack(deps, context.home, agent);
    const teamNames = await slackTeamNames(context.home.accountId, installs);
    const personalWorkspace = await agentHomeIsPersonalWorkspace(deps, context.home);
    const rows = [];
    for (const installation of await linkedSlackInstallations(deps, context.home)) {
      const install = installs.find(
        (candidate) => candidate.connectionId === installation.connectionId,
      );
      rows.push({
        connectionId: installation.connectionId,
        slackTeamId: installation.slackTeamId,
        slackTeamName: installation.slackTeamName,
        botDisplayName: installation.botDisplayName,
        postsAsAgent: installation.postsAsAgent,
        installWorkspaceId: installation.installHome.workspaceId,
        availability: install
          ? agentSlackAvailabilityView(
              agent,
              install,
              new Map([...teamNames, [installation.connectionId, installation.slackTeamName]]),
            )
          : null,
        unavailable: await agentSlackUnavailableReason(deps, {
          agent,
          installation,
          installs,
          personalWorkspace,
        }),
      });
    }
    // Availability in an installation no longer linked here still shows.
    for (const install of installs) {
      if (rows.some((row) => row.connectionId === install.connectionId)) continue;
      rows.push({
        connectionId: install.connectionId,
        slackTeamId: install.slackTeamId,
        slackTeamName: teamNames.get(install.connectionId) ?? null,
        availability: agentSlackAvailabilityView(agent, install, teamNames),
        unavailable: null,
      });
    }
    return c.json(
      ListAgentSlackInstallsResponse.parse({
        installs: rows,
        routingEnabled: deps.settings.slackWorkspaceRoutingEnabled,
      }),
    );
  });

  function connectionIdParam(c: Context): string {
    const parsed = z.string().uuid().safeParse(c.req.param("connectionId"));
    if (!parsed.success) {
      throw new ApiHttpError(404, {
        code: "not_found",
        message: "Slack workspace not found",
        retryable: false,
      });
    }
    return parsed.data;
  }

  // Make a shared agent available in one linked Slack workspace now (it is
  // anyway, on its own), or change open use, which is the agent's own.
  app.put(`${base}/:agentId/slack/:connectionId`, async (c) => {
    const context = await requestContext(c, "workspace:admin");
    const agent = await requireVisibleAgent(c, context);
    const connectionId = connectionIdParam(c);
    const request = await parseRequestJson(c, PutAgentSlackAvailabilityRequest);
    const { home } = context;
    if (agent.visibility !== "workspace") {
      throw agentError(
        409,
        "agent_slack_requires_workspace_visibility",
        "Share this agent with the workspace to make it available in Slack.",
      );
    }
    const workspace = await getWorkspace(db, home.workspaceId);
    if (!workspace || workspace.accountId !== home.accountId) throw notFound();
    if (workspace.kind === "personal") {
      throw agentError(
        422,
        "agent_slack_personal_workspace",
        "Agents in a personal workspace stay in the app.",
      );
    }
    const installation = await slackAgentInstallationFor(deps, home, connectionId);
    if (!installation) {
      throw agentError(
        409,
        "slack_bot_unavailable",
        "The Opengeni Slack app is not available in this workspace.",
      );
    }
    const existing = (await listAgentSlackInstalls(db, home, [agent.id])).find(
      (install) => install.connectionId === connectionId,
    );
    if (!existing) {
      const problem = slackAgentNameProblem(agent.name);
      if (problem) {
        throw agentError(
          422,
          "agent_slack_name_invalid",
          slackAgentNameProblemText(agent.name, problem),
          {
            problem,
          },
        );
      }
    }
    // Open use is the agent's own "Anyone in <organization>" now; this
    // older field changes that, in every Slack workspace.
    if (request.open === true && !agent.organizationAccess) {
      requireOrganizationAccessAdmin(context);
    }
    const outcome = await putAgentSlackInstall(db, home, {
      agentId: agent.id,
      connectionId,
      slackTeamId: installation.binding.slackTeamId,
      installWorkspaceId: installation.home.workspaceId,
      ...(request.expectedVersion !== undefined
        ? { expectedVersion: request.expectedVersion }
        : {}),
      actorSubjectId: context.grant.subjectId,
    });
    if (outcome.kind === "not_found") throw notFound();
    if (outcome.kind === "requires_workspace_visibility") {
      throw agentError(
        409,
        "agent_slack_requires_workspace_visibility",
        "Share this agent with the workspace to make it available in Slack.",
      );
    }
    if (outcome.kind === "name_taken") {
      throw agentError(
        409,
        "agent_slack_name_taken",
        "Another agent in that Slack workspace already has this name. Rename this one first.",
      );
    }
    if (outcome.kind === "version_conflict") {
      throw agentError(409, "agent_version_conflict", "This changed. Refresh and try again.", {
        currentVersion: outcome.install.version,
      });
    }
    let saved = { agent: outcome.agent, install: outcome.install };
    if (request.open !== undefined && request.open !== outcome.agent.organizationAccess) {
      const opened = await updateAgent(db, home, {
        agentId: agent.id,
        expectedVersion: null,
        actorSubjectId: context.viewer.subjectId,
        patch: { organizationAccess: request.open },
      });
      if (opened.kind !== "updated") throw notFound();
      const install = (await listAgentSlackInstalls(db, home, [agent.id])).find(
        (candidate) => candidate.connectionId === connectionId,
      );
      if (!install) throw notFound();
      saved = { agent: opened.agent, install };
    }
    const view = await viewContext(context, [saved.agent]);
    return c.json(
      AgentSlackAvailabilityResponse.parse({
        agent: agentView(saved.agent, view),
        availability: agentSlackAvailabilityView(saved.agent, saved.install, view.slackTeamNames),
      }),
      outcome.created ? 201 : 200,
    );
  });

  // A shared agent is available in every linked Slack workspace, so there is
  // nothing to turn off; making it Only me takes it out of Slack.
  app.delete(`${base}/:agentId/slack/:connectionId`, async (c) => {
    const context = await requestContext(c, "workspace:admin");
    await requireVisibleAgent(c, context);
    connectionIdParam(c);
    throw agentError(
      409,
      "agent_slack_always_available",
      "Agents are available in every Slack workspace linked to their workspace. To keep one out of Slack, make it Only me.",
    );
  });

  /** The agent as the Slack installation in the path sees it; it must be available there. */
  async function requireSlackAgent(c: Context, context: RequestContext) {
    const agent = await requireVisibleAgent(c, context);
    const connectionId = connectionIdParam(c);
    const projection = await getSlackAgent(db, {
      accountId: context.home.accountId,
      agentId: agent.id,
      connectionId,
    });
    if (
      !projection ||
      projection.connectionId !== connectionId ||
      projection.targetWorkspaceId !== context.home.workspaceId
    ) {
      throw new ApiHttpError(404, {
        code: "not_found",
        message: "This agent is not available in that Slack workspace.",
        retryable: false,
      });
    }
    return projection;
  }

  app.get(`${base}/:agentId/slack/:connectionId/channels`, async (c) => {
    const context = await requestContext(c, "workspace:admin");
    c.header("cache-control", "private, no-store");
    const projection = await requireSlackAgent(c, context);
    const cursor = z.string().max(1_024).safeParse(c.req.query("cursor"));
    return c.json(
      await slackAgentChannelList(
        deps,
        context.grant,
        projection,
        cursor.success ? cursor.data || null : null,
      ),
    );
  });

  app.post(`${base}/:agentId/slack/:connectionId/intro`, async (c) => {
    const context = await requestContext(c, "workspace:admin");
    const projection = await requireSlackAgent(c, context);
    const payload = await parseRequestJson(c, AgentSlackIntroRequest);
    return c.json(await postSlackAgentIntro(deps, context.grant, projection, payload));
  });
}

/** The connection some ready-made agent needs with this provider, as it names it. */
export function readyMadeSetupConnection(provider: string): SetupConnection | undefined {
  for (const template of agentTemplates()) {
    const connection = template.setup?.connections.find((entry) => entry.provider === provider);
    if (connection) return connection;
  }
  return undefined;
}
