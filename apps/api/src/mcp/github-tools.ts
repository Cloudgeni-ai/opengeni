import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { canonicalPublicOrigin, personalGitHubOffersWorkflowScope } from "@opengeni/config";
import type { AccessGrant, Permission } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  hasPermission,
  requireLiveAgentAttemptAuthorization,
} from "@opengeni/core";
import { getPersonalGitHubRepositorySelectionState } from "@opengeni/db";
import {
  GitHubAppConfigurationError,
  createSignedState,
  githubAppMissingSettings,
} from "@opengeni/github";
import {
  githubBindingStatus,
  listWorkspaceGitHubInstallationBindings,
  listWorkspaceGitHubRepositories,
} from "../github-access";
import {
  githubBrowserBaseUrl,
  githubBrowserGrantClaims,
  githubStarterClaims,
} from "../github-browser-flow";
import {
  canonicalPersonalGitHubConnection,
  listPersonalGitHubConnections,
} from "../integrations/personal-github";
import { exactAgentAttemptClaims } from "../sandbox/agent-fleet-context";
import {
  GITHUB_REPOSITORY_ATTACH_TOOL_NAME,
  attachApprovedSessionRepository,
} from "../session-repository-attach";
import {
  GITHUB_APP_SETTINGS_GUIDANCE,
  type PersonalGitHubIdentityStatus,
  type PersonalGitHubPerson,
  githubIdentitiesGuidance,
  githubSettingsUrl,
  personalGitHubConsoleBaseUrl,
  personalGitHubIdentityStatus,
  personalGitHubSetupProjection,
  resolvePersonalGitHubPerson,
} from "./github-identity-status";
import type { PolicyMcpServer } from "./policy-server";
import { repositoryWithScheduledTaskResource } from "./scheduled-task-tool-inputs";
import type { McpServerOptions } from "./server-options";
import {
  type CapabilitySetupProjection,
  type JsonResult,
  authorizeFirstPartySession,
  connectingPersonGrant,
} from "./tool-support";

const githubRepositoriesListInput = { limit: z4.number().int().positive().optional() };

const githubRepositoryAttachInput = {
  repository: z4
    .string()
    .min(1)
    .max(512)
    .describe("owner/name, as listed by github_repositories_list"),
  ref: z4
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe("Branch to check out; defaults to the repository's default branch."),
};

export function registerGitHubRepositoryTools(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  server: PolicyMcpServer,
  json: (value: unknown) => { content: Array<{ type: "text"; text: string }> },
  can: (permission: Permission) => boolean,
  sessionId: string | null,
  attemptClaims: ReturnType<typeof exactAgentAttemptClaims>,
): void {
  if (can("github:use")) {
    server.registerTool(
      "github_repositories_list",
      {
        description:
          "List GitHub App repositories available as scheduled task repository resources. Use the returned resource object in scheduled task agentConfig.resources.",
        inputSchema: githubRepositoriesListInput,
      },
      async ({ limit }) => {
        try {
          const repositories = await listWorkspaceGitHubRepositories(deps, grant.workspaceId);
          const visible = typeof limit === "number" ? repositories.slice(0, limit) : repositories;
          return json({
            repositories: visible.map((repository) =>
              repositoryWithScheduledTaskResource(repository),
            ),
          });
        } catch (error) {
          if (error instanceof GitHubAppConfigurationError) {
            throw new Error(`GitHub App is not configured: ${error.missing.join(", ")}`, {
              cause: error,
            });
          }
          throw error;
        }
      },
    );
  }

  // The agent's own chat only, from a signed attempt; a person approves each
  // call in the chat, and the API attaches only a call a person approved.
  if (can("github:use") && sessionId !== null && attemptClaims !== null) {
    const attempt = attemptClaims;
    server.registerTool(
      GITHUB_REPOSITORY_ATTACH_TOOL_NAME,
      {
        description:
          "Ask to attach a repository the workspace GitHub App offers to this chat. A person approves it in the chat; once approved it joins this chat's repositories, with this chat's GitHub App access. Find it with github_repositories_list.",
        inputSchema: githubRepositoryAttachInput,
      },
      async ({ repository, ref }) => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
        try {
          return json(
            await attachApprovedSessionRepository(deps, {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              sessionId,
              turnId: attempt.turnId,
              attemptId: attempt.attemptId,
              repository,
              ref,
            }),
          );
        } catch (error) {
          if (error instanceof GitHubAppConfigurationError) {
            throw new Error(`GitHub App is not configured: ${error.missing.join(", ")}`, {
              cause: error,
            });
          }
          throw error;
        }
      },
    );
  }
}

/**
 * "Your GitHub" readiness for the person this agent acts for. Connected means
 * ready (the card still shows, with its repository chooser); otherwise only
 * that person can connect, from the card.
 */
export async function personalGitHubSetup(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
): Promise<CapabilitySetupProjection> {
  return personalGitHubSetupProjection(
    await personalGitHubStatusForGrant(deps, grant, sessionId, null).catch(() => null),
  );
}

/**
 * The human this agent acts for, as personal GitHub sees them: the initiating
 * person of the exact live attempt (never the session creator), or the caller
 * itself for a direct human grant. Null when no person started this work.
 */
async function personalGitHubPersonForGrant(
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
  sessionId: string | null,
): Promise<PersonalGitHubPerson | null> {
  const isAgentAttempt = Boolean(exactAgentAttemptClaims(grant));
  if (isAgentAttempt && !sessionId) return null;
  return await resolvePersonalGitHubPerson({
    grant,
    isAgentAttempt,
    loadInitiator: async () =>
      (await requireLiveAgentAttemptAuthorization(db, grant, sessionId!))
        .initiatingHumanSubjectId ?? null,
    loadSenderGrant: async () => await connectingPersonGrant(db, grant, sessionId!),
  });
}

/** The person's own GitHub identity for the status tool and its setup card. */
async function personalGitHubStatusForGrant(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string | null,
  requestOrigin: string | null | undefined,
): Promise<PersonalGitHubIdentityStatus> {
  return await personalGitHubIdentityStatus({
    enabled: deps.settings.githubPersonalOauthEnabled,
    workspaceId: grant.workspaceId,
    baseUrl: personalGitHubConsoleBaseUrl({
      webBaseUrl: deps.settings.webBaseUrl,
      publicOrigin: canonicalPublicOrigin(deps.settings.publicBaseUrl),
      requestOrigin,
    }),
    workflowOffered: personalGitHubOffersWorkflowScope(deps.settings),
    person: deps.settings.githubPersonalOauthEnabled
      ? await personalGitHubPersonForGrant(deps.db, grant, sessionId)
      : null,
    loadConnection: async (subjectId) =>
      canonicalPersonalGitHubConnection(
        await listPersonalGitHubConnections(deps, {
          workspaceId: grant.workspaceId,
          subjectId,
        }),
      ),
    loadRepositoryChoice: async (subjectId, connection) => {
      const state = await getPersonalGitHubRepositorySelectionState(deps.db, {
        accountId: grant.accountId,
        originWorkspaceId: connection.workspaceId,
        subjectId,
        connectionId: connection.id,
      });
      if (!state) return null;
      return {
        repositoryCount: state.repositories.length,
        // A mode saved while the deployment allowed it is not used once it no longer does.
        allRepositoriesAccess: deps.settings.githubPersonalAllRepositoriesEnabled
          ? (state.allRepositoriesAccess ?? null)
          : null,
      };
    },
  });
}

export function registerGitHubConnectTool(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  options: McpServerOptions,
  sessionId: string | null,
  json: JsonResult,
): void {
  server.registerTool(
    "github_connect_link",
    {
      description: deps.settings.githubPersonalOauthEnabled
        ? `Report both GitHub identities and their setup links. ${githubIdentitiesGuidance(deps.settings.githubPersonalAllRepositoriesEnabled)} The personal field covers the person's own account: connected, login${deps.settings.githubPersonalAllRepositoriesEnabled ? ", repositoryCount (their chosen list) and allRepositories" : " and repositoryCount"}, or connectUrl to give them when it is not connected (manageUrl opens their repository chooser).${deps.settings.githubPersonalAllRepositoriesEnabled ? " When allRepositories.enabled, any repository the person can reach on GitHub is usable as them up to allRepositories.access, without choosing it first." : ""} The other fields are the workspace's GitHub app: truthful workspace binding status, installations, and for a caller with github:manage a fresh installUrl (also linkUrl) to install it on another organization or account. ${GITHUB_APP_SETTINGS_GUIDANCE} When unclear, explain the difference in one or two sentences. On personal repositories mounted in a managed sandbox, git and gh act as the person; elsewhere use github_personal__* tools. Never returns tokens.`
        : `Report truthful GitHub App workspace binding status and, for a human grant with github:manage, return the fresh GitHub owner-consent link. ${GITHUB_APP_SETTINGS_GUIDANCE} Server App configuration alone is never reported as a usable binding. Personal GitHub sign-in is not enabled on this deployment (personal.status is disabled).`,
      inputSchema: {},
    },
    async () => {
      const { settings } = deps;
      const personal = await personalGitHubStatusForGrant(
        deps,
        grant,
        sessionId,
        options.requestOrigin,
      ).catch(
        // The App status stays useful when the personal read fails.
        (): PersonalGitHubIdentityStatus => ({
          enabled: settings.githubPersonalOauthEnabled,
          connected: null,
          status: "unknown",
          login: null,
          repositoryCount: null,
          allRepositories: null,
          connectUrl: null,
          manageUrl: null,
          note: "Your GitHub status could not be read right now; try again.",
        }),
      );
      const missing = githubAppMissingSettings(settings);
      const slug = settings.githubAppSlug?.trim() || null;
      const setupMode = settings.productAccessMode === "managed" ? "platform" : "operator";
      const settingsUrl = githubSettingsUrl(
        personalGitHubConsoleBaseUrl({
          webBaseUrl: settings.webBaseUrl,
          publicOrigin: canonicalPublicOrigin(settings.publicBaseUrl),
          requestOrigin: options.requestOrigin,
        }),
        grant.workspaceId,
      );
      if (missing.length > 0 || !slug) {
        return json({
          configured: false,
          status: "disabled",
          setupMode,
          appSlug: setupMode === "operator" ? slug : null,
          installUrl: null,
          linkUrl: null,
          settingsUrl: null,
          missing: setupMode === "operator" ? missing : [],
          personal,
        });
      }
      const installations = await listWorkspaceGitHubInstallationBindings(deps, grant.workspaceId);
      const status = githubBindingStatus(true, installations);
      const baseUrl = githubBrowserBaseUrl(settings, options.requestOrigin);
      const mayConnect = Boolean(baseUrl) && hasPermission(grant.permissions, "github:manage");
      // An agent asks for the person whose message it is working on.
      const starterSubjectId =
        mayConnect && sessionId && exactAgentAttemptClaims(grant)
          ? (await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId))
              .initiatingHumanSubjectId
          : grant.subjectId;
      const state = mayConnect
        ? createSignedState(deps.githubStateSecret, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            intent: "installation_authority",
            ...githubBrowserGrantClaims(settings, grant),
            ...githubStarterClaims(settings, starterSubjectId),
          })
        : null;
      const connectUrl = state
        ? `${baseUrl}/v1/workspaces/${grant.workspaceId}/github/connect?state=${encodeURIComponent(state)}`
        : null;
      const installationViews = installations.map((installation) => ({
        ...installation,
        configureUrl:
          state && baseUrl
            ? `${baseUrl}/v1/workspaces/${grant.workspaceId}/github/installations/${installation.installationId}/configure?state=${encodeURIComponent(state)}`
            : null,
      }));
      return json({
        configured: true,
        status,
        setupMode,
        appSlug: setupMode === "operator" ? slug : null,
        installUrl: connectUrl,
        linkUrl: connectUrl,
        settingsUrl,
        installations: installationViews,
        missing: [],
        personal,
      });
    },
  );
}
