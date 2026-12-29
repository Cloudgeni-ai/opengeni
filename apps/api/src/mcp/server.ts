import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  allowedFirstPartyMcpToolsForSession,
  withAgentTaskTools,
  resolveFirstPartyMcpToolPolicy,
} from "@opengeni/config";
import {
  type AccessGrant,
  FIRST_PARTY_MCP_TOOL_NAMES,
  type FirstPartyMcpToolName,
  type Permission,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  callerHasLimitedCredential,
  hasPermission,
  privateSubjectForGrant,
  siteViewerForGrant,
} from "@opengeni/core";
import { listWorkspaceArtifacts } from "@opengeni/db";
import { sessionLinkGitHubWakeTarget } from "../integrations/session-link-status";
import { exactAgentAttemptClaims } from "../sandbox/agent-fleet-context";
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
import { registerEditableArtifactAgentTools } from "./editable-artifacts";
import { registerExcelTools } from "./excel-tools";
import { registerFikenTools } from "./fiken-tools";
import { registerGitHubConnectTool, registerGitHubRepositoryTools } from "./github-tools";
import { registerGoalTools } from "./goal-tools";
import { agentTaskReach, registerAgentTaskTools } from "./agent-task-tools";
import { registerKnowledgeEntryTools } from "./knowledge-entries";
import { registerDecisionCardTool } from "./decision-card-tool";
import { registerConnectedMachineTools, registerFleetTools } from "./machine-tools";
import { registerMeetingTools } from "./meeting-tools";
import { registerNotificationTools } from "./notification-tools";
import { PolicyMcpServer } from "./policy-server";
import { registerPreferenceRegistryTools } from "./preference-registry-tools";
import { registerProjectTools } from "./project-tools";
import { registerRigTools } from "./rig-tools";
import { registerScheduledTaskTools } from "./scheduled-task-tools";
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

const setSessionTitleInput = {
  title: z4.string().min(1).max(200).optional(),
  ...sessionProfileToolInputShape,
};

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

  const allowedTools = allowedFirstPartyMcpToolsForSession(deps.settings, signedSelection ?? []);

  // The tools of tasks need both the worker's word and the workspace's setting now.
  const taskTools = withAgentTaskTools(
    deps.settings,
    allowedTools,
    { agentTasksEnabled: options.agentTasks === true },
    sessionId ?? "",
  ).filter((tool) => signedSelection?.includes(tool));

  const selectedTools = sessionId !== null ? new Set([...allowedTools, ...taskTools]) : null;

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
          attemptId: attemptClaims.attemptId,
          access: appActions.access,
          inWorkspaceOnly: appActions.inWorkspaceOnly === true,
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
        inputSchema: setSessionTitleInput,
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
          // A personal GitHub connection is its owner's alone.
          const subjectId = await privateSubjectForGrant(deps.db, grant);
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

  // What the agent needs its person for, in their decision stack
  // (decision-card-tool.ts); only where the workspace has it on.
  if (sessionId !== null && attemptClaims !== null && options.decisionCards === true) {
    registerDecisionCardTool({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      attempt: () => exactAgentCommandContext(grant, sessionId),
      reach: sessionAdminReach,
      json,
    });
  }

  // Work the chats of this workspace give each other (agent-task-tools.ts).
  if (sessionId !== null && attemptClaims !== null && options.agentTasks === true) {
    registerAgentTaskTools({
      server,
      deps,
      grant,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      attempt: () => exactAgentCommandContext(grant, sessionId),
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
    const siteAgent = async () => {
      const resolved = await resolveSiteAgentDataContext(
        deps,
        { accountId: grant.accountId, workspaceId: grant.workspaceId },
        sessionId,
      );
      if (resolved.kind !== "site" || !(await callerHasLimitedCredential(deps.db, grant)))
        return resolved;
      return { ...resolved, viewer: { ...resolved.viewer, limitedCredential: true } };
    };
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
    registerSlackBotTools(server, deps, grant, sessionId, json, options.onAccountUse);

  registerFikenTools(server, deps, grant, sessionId, json, options.onAccountUse);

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
    options.drain,
    // A chat it starts gets a task (session-create-tool.ts).
    sessionId !== null && attemptClaims !== null && taskTools.includes("task_set")
      ? {
          attempt: () => exactAgentCommandContext(grant, sessionId),
          reach: agentTaskReach(deps, grant),
        }
      : null,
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
    sessionLinkWake = registerScheduledTaskTools(
      server,
      deps,
      grant,
      options,
      can,
      sessionId,
      json,
    );
  }

  server.ensureToolsListHandler();

  return server;
}
