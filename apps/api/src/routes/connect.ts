import { requireConnectReturnUrl } from "../integrations/connect-return-url";
import { oauthBrowserBindingForStart } from "../integrations/oauth-browser-binding";
import { integrationAvailable } from "../integrations/teams-rollout";
import { GOOGLE_CONNECTOR_SETUP_UNAVAILABLE } from "../integrations/google-connector-availability";
import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { getConnectBeginReplay } from "@opengeni/db/connect-attempts";
import {
  AdvanceConnectRequest,
  BeginConnectRequest,
  ConnectOperationRequest,
  ConnectProvider,
  ConnectAccount,
  CONNECT_CONNECTION_LABEL_FIELD,
  connectProviderAcceptsRequestedScopes,
  preparedMcpHeaders,
} from "@opengeni/contracts/connect";
import {
  connectionAccountLabel,
  normalizeConnectionLabel,
} from "@opengeni/contracts/connection-account-label";
import {
  API_INTEGRATION_OAUTH_CREDENTIAL_ROLE,
  InstallApiIntegrationRequest,
  OPENGENI_DESKTOP_APP_HEADER,
  desktopAppReturnUrl,
  stableJson,
  assertOrganizationIntegrationAllowed,
  OPENGENI_PERSONAL_SLACK_MCP_URL,
  connectorProviderDomain,
  credentialHeaderReferences,
  credentialHeadersHaveSecretReferences,
  VAULT_CREDENTIAL_SOURCE,
} from "@opengeni/contracts";
import {
  CORE_INTEGRATION_DEFINITIONS,
  createPinnedIntegrationTransport,
} from "@opengeni/capabilities";
import {
  beginConnectAttempt as persistConnectAttempt,
  getConnectAttempt,
  listPendingConnectAttempts,
  withWorkspaceSubjectRls,
  installApiIntegration,
  IntegrationChangeRequiresAdminError,
  listConnectionsMetadata,
  getConnectionMetadata,
  createConnection,
  updateConnection,
  encryptEnvironmentValue,
  normalizedCredentialHeaders,
  listGitHubInstallationAccessForWorkspace,
  listSocialConnections,
  getSocialConnection,
} from "@opengeni/db";
import {
  externalActorContinuationForAuthorization,
  requireAccessGrantAuthorization,
  hasPermission,
  hasIntegrationAdminPermission,
  requireMemberIntegrationSetupAllowed,
  requireEnvironmentEncryption,
  isFikenConnection,
  isOpenGeniSlackBotConnection,
  prepareCapabilityEnable,
  prepareMcpConnectionActivation,
  buildCapabilityCatalog,
  integrationKeyForConnectProvider,
  MissingPermissionRefusal,
  WORKSPACE_SETTINGS_REFUSAL,
  workspaceSettingsAuthorized,
  nangoBackendsFor,
  projectConnectionsForBackends,
  resolveServiceConnectionHeaders,
  ServiceConnectionCredentialError,
  type AccessGrantAuthorization,
  type ApiRouteDeps,
} from "@opengeni/core";
import { vaultProviderRegistryFor } from "./vault-providers";
import { isPersonalConnectionOwnerPrincipal } from "../connection-ownership";
import { connectSetupPermission, requireConnectOwnerAuthority } from "@opengeni/core";
import { prepareFikenTokenInstall, startFikenOAuth } from "../integrations/fiken";
import { startSlackBotInstall } from "../integrations/slack-install";
import {
  personalGitHubBrowserBinding,
  startPersonalGitHubOAuth,
} from "../integrations/personal-github";
import { socialOAuthClientFor, startSocialOAuth } from "../integrations/social-oauth";
import {
  githubAppConnectNavigation,
  githubAppRepairNavigation,
  prepareGitHubAppConnectAction,
} from "../integrations/github-app-connect";
import { githubAppMissingSettings } from "@opengeni/github";
import { isPersonalGitHubConnection } from "@opengeni/contracts/personal-github";
import { GOOGLE_DRIVE_CREDENTIAL_ROLE } from "@opengeni/contracts/google-drive";
import { KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE } from "@opengeni/contracts/knowledge-source-sync-retirement";
import {
  curatedOAuthReadiness,
  microsoftOrganizationApprovalUrlForWorkspace,
  startApiIntegrationProviderOAuth,
} from "../integrations/provider-oauth";
import { resolveForRoute, validatedIntegrationInstallInput } from "./api-integrations";
import {
  curatedConnectFinishPermissions,
  finishUnfinishedCuratedSetups,
  isOwnAccountInstall,
} from "../integrations/curated-connect-finish";
import { assertMcpCredentialContentFlowAllowed, executeConnectOperation } from "@opengeni/core";
import { withOrganizationIntegrationPolicyFence } from "@opengeni/db/organization-integration-policy";
import {
  startMcpOAuth,
  integrationBaseUrl,
  requireIntegrationsStateSecret,
  gmailOAuthClientConfigured,
  googleDriveOAuthClientConfigured,
  googleCalendarOAuthClientConfigured,
} from "../integrations/oauth-client";
import { nangoIntegrationForConnectTarget } from "../integrations/nango-connect";
import { CONNECT_FINISHED_PATH, connectFinishedPage } from "../integrations/connect-finished-page";
import {
  OFFICIAL_GMAIL_MCP_URL,
  OFFICIAL_DRIVE_MCP_URL,
  OFFICIAL_GOOGLE_CALENDAR_MCP_URL,
} from "../integrations/oauth-profiles";
import { z } from "zod";
import {
  WORKSPACE_OPENROUTER_CONNECTION_DOMAIN,
  WORKSPACE_OPPER_CONNECTION_DOMAIN,
  VERCEL_AI_GATEWAY_CONNECTION_DOMAIN,
  parseConnectResultPageTextJson,
} from "@opengeni/config";
import { parseRequestJson } from "../http/request-body";
import { connectRequestActor, assertAgentPreparedConnect } from "../prepared-mcp-actor";

type ConnectPermission = Parameters<typeof requireAccessGrantAuthorization>[3] & string;

/**
 * Whether a Connect step's permission is held. A workspace-owned social
 * account (`workspace:admin`) is a workspace setting, which the owner of a
 * Personal workspace manages too (requireWorkspaceSettingsGrant).
 */
/**
 * Whether a Connect step's permission is held. `workspace:admin` is the
 * workspace settings decision ({@link workspaceSettingsAuthorized}), worked out
 * before the Connect transaction so it never queries while that holds locks.
 */
function connectPermissionHeld(
  authorization: AccessGrantAuthorization,
  settingsAuthorized: boolean,
  permission: ConnectPermission,
): boolean {
  return permission === "workspace:admin"
    ? settingsAuthorized
    : hasPermission(authorization.grant.permissions, permission);
}

/** For the setups whose start step ran the full workspace settings check. */
const PERSONAL_OWNER_SETTINGS = { personalOwnerSettings: true } as const;

/** {@link requireAccessGrantAuthorization} for a Connect step's permission. */
async function requireConnectAuthorization(
  c: Parameters<typeof requireAccessGrantAuthorization>[0],
  deps: ApiRouteDeps,
  workspaceId: string,
  permission: ConnectPermission,
): Promise<AccessGrantAuthorization> {
  if (permission !== "workspace:admin") {
    return await requireAccessGrantAuthorization(c, deps, workspaceId, permission);
  }
  const authorization = await requireAccessGrantAuthorization(
    c,
    deps,
    workspaceId,
    "workspace:read",
  );
  if (await workspaceSettingsAuthorized(deps, authorization, workspaceId)) return authorization;
  throw new MissingPermissionRefusal("workspace:admin", {
    message: WORKSPACE_SETTINGS_REFUSAL,
  });
}

const canReadAttempt = (
  permissions: Parameters<typeof hasPermission>[0],
  attempt: Parameters<typeof connectSetupPermission>[0],
) => {
  const providerId = attempt.providerId;
  return ["x", "reddit", "mcp-install"].includes(providerId)
    ? hasPermission(permissions, "workspace:read")
    : providerId === "github-app"
      ? hasPermission(permissions, "github:use") || hasPermission(permissions, "github:manage")
      : hasPermission(permissions, "connections:read") ||
        // One's own sign-in attempt is readable with the permission that started it.
        (connectSetupPermission(attempt) === "connections:personal" &&
          hasPermission(permissions, "connections:personal"));
};

function registerConnectCatalogRoute(app: Hono, deps: ApiRouteDeps): void {
  app.get("/v1/workspaces/:workspaceId/connect/catalog", async (c) => {
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      c.req.param("workspaceId"),
      "workspace:read",
    );
    const external = authorization.contextIntegrity;
    const policy = await withOrganizationIntegrationPolicyFence(
      deps.db,
      authorization.grant,
      async (_tx, current) => current,
    );
    const canWrite = hasPermission(authorization.grant.permissions, "connections:write");
    const personalSetup = hasPermission(authorization.grant.permissions, "connections:personal");
    const personal = isPersonalConnectionOwnerPrincipal(authorization);
    // A workspace-owned social account is a workspace setting.
    const workspaceSettings = await workspaceSettingsAuthorized(
      deps,
      authorization,
      c.req.param("workspaceId"),
    );
    // Signing in to one's own account needs only what the attempt will check.
    const canSignInPersonally = (providerId: string) =>
      personal &&
      hasPermission(
        authorization.grant.permissions,
        connectSetupPermission({ providerId, ownership: "personal" }),
      );
    let mcpConfigured = false;
    let credentialConfigured = false;
    try {
      requireEnvironmentEncryption(deps.settings);
      credentialConfigured = deps.settings.integrationsEnabled;
      requireIntegrationsStateSecret(deps.settings);
      mcpConfigured = deps.settings.integrationsEnabled;
    } catch {
      /* Missing operator configuration is catalog readiness, not actor authority. */
    }
    const providers = [
      ...(["x", "reddit"] as const).map((providerId) => {
        let configured = mcpConfigured;
        try {
          socialOAuthClientFor(deps.settings, providerId);
        } catch {
          configured = false;
        }
        const ownership = [
          ...(workspaceSettings ? ["workspace" as const] : []),
          ...(personal ? ["personal" as const] : []),
        ];
        return ConnectProvider.parse({
          id: providerId,
          label: providerId === "x" ? "X" : "Reddit",
          family: "social",
          readiness:
            !external || !ownership.length
              ? "unsupported"
              : configured
                ? "available"
                : "needs_configuration",
          ownership,
          setup: ["oauth"],
        });
      }),
      ConnectProvider.parse({
        id: "mcp-install",
        label: "Install MCP capability",
        family: "mcp",
        readiness:
          !external || !hasPermission(authorization.grant.permissions, "connections:write")
            ? "unsupported"
            : deps.settings.integrationsEnabled
              ? "available"
              : "needs_configuration",
        ownership: ["workspace"],
        setup: ["installation"],
      }),
      ...CORE_INTEGRATION_DEFINITIONS.filter((definition) =>
        integrationAvailable(deps.settings, c.req.param("workspaceId"), definition.id),
      ).map((definition) => {
        const readiness = curatedOAuthReadiness(deps.settings, definition);
        // Without connections:write, a person may still connect their own
        // account (connections:personal), so only personal ownership is offered.
        const ownership = readiness.ownership.filter(
          (owner) => (owner !== "personal" || personal) && (owner === "personal" || canWrite),
        );
        const allowed = canWrite || (personalSetup && ownership.includes("personal"));
        return ConnectProvider.parse({
          id: definition.id,
          label: definition.name,
          family: definition.provider.id,
          readiness:
            !external || !allowed
              ? "unsupported"
              : readiness.configured
                ? "available"
                : "needs_configuration",
          ...(!external
            ? { reason: "A verified user is required by this Connect adapter" }
            : !allowed
              ? { reason: "connections:write permission required" }
              : !readiness.configured
                ? { reason: "Deployment OAuth or encryption configuration is incomplete" }
                : {}),
          ownership,
          setup: ["oauth"],
        });
      }),
      ...(["openapi", "graphql"] as const).map((protocol) =>
        ConnectProvider.parse({
          id: protocol,
          label: protocol === "openapi" ? "OpenAPI service" : "GraphQL service",
          family: protocol,
          readiness:
            !external || !canWrite
              ? "unsupported"
              : deps.settings.integrationsEnabled
                ? "available"
                : "needs_configuration",
          ownership: personal ? ["workspace", "personal"] : ["workspace"],
          setup: [protocol, "installation"],
        }),
      ),
      ConnectProvider.parse({
        id: "slack-bot",
        label: "Slack workspace bot",
        family: "slack",
        readiness:
          !external || !hasPermission(authorization.grant.permissions, "capabilities:manage")
            ? "unsupported"
            : mcpConfigured &&
                deps.settings.slackClientId?.trim() &&
                deps.settings.slackClientSecret?.trim() &&
                deps.settings.slackSigningSecret?.trim()
              ? "available"
              : "needs_configuration",
        ownership: ["workspace"],
        setup: ["oauth"],
      }),
      ConnectProvider.parse({
        id: "gmail",
        ...(!deps.settings.googleConnectorSetupEnabled
          ? { reason: GOOGLE_CONNECTOR_SETUP_UNAVAILABLE }
          : {}),
        label: "Gmail",
        family: "google",
        readiness:
          !external || !canSignInPersonally("gmail")
            ? "unsupported"
            : mcpConfigured && gmailOAuthClientConfigured(deps.settings)
              ? "available"
              : "needs_configuration",
        ownership: personal ? ["personal"] : [],
        setup: ["oauth"],
      }),
      ConnectProvider.parse({
        id: "google-drive",
        label: "Google Drive",
        family: "google",
        ...(!deps.settings.googleConnectorSetupEnabled
          ? { reason: GOOGLE_CONNECTOR_SETUP_UNAVAILABLE }
          : !deps.settings.googleDriveMcpEnabled
            ? {
                reason:
                  "Google Drive setup is unavailable until this deployment completes Google's preview and OAuth requirements.",
              }
            : {}),
        readiness:
          !external || !canSignInPersonally("google-drive")
            ? "unsupported"
            : mcpConfigured && googleDriveOAuthClientConfigured(deps.settings)
              ? "available"
              : "needs_configuration",
        ownership: personal ? ["personal"] : [],
        setup: ["oauth"],
      }),
      ConnectProvider.parse({
        id: "google-calendar",
        label: "Google Calendar",
        family: "google",
        ...(!deps.settings.googleConnectorSetupEnabled
          ? { reason: GOOGLE_CONNECTOR_SETUP_UNAVAILABLE }
          : !deps.settings.googleCalendarEnabled
            ? {
                reason:
                  "Google Calendar setup is unavailable until this deployment adds the Calendar scopes to its Google OAuth app.",
              }
            : {}),
        readiness:
          !external || !canWrite || !personal
            ? "unsupported"
            : mcpConfigured && googleCalendarOAuthClientConfigured(deps.settings)
              ? "available"
              : "needs_configuration",
        ownership: personal ? ["personal"] : [],
        setup: ["oauth"],
      }),
      ConnectProvider.parse({
        id: "slack-personal",
        label: "Slack account",
        family: "slack",
        readiness:
          !external || (!canWrite && !canSignInPersonally("slack-personal"))
            ? "unsupported"
            : mcpConfigured &&
                deps.settings.slackClientId?.trim() &&
                deps.settings.slackClientSecret?.trim()
              ? "available"
              : "needs_configuration",
        ownership: !canWrite
          ? canSignInPersonally("slack-personal")
            ? ["personal"]
            : ["workspace"]
          : personal
            ? ["workspace", "personal"]
            : ["workspace"],
        setup: ["oauth"],
      }),
      ConnectProvider.parse({
        id: "github-personal",
        label: "My GitHub account",
        family: "github",
        readiness:
          !external || !canWrite || !personal
            ? "unsupported"
            : mcpConfigured &&
                deps.settings.githubPersonalOauthEnabled &&
                deps.settings.githubPersonalOauthClientId?.trim() &&
                deps.settings.githubPersonalOauthClientSecret?.trim()
              ? "available"
              : "needs_configuration",
        ownership: personal ? ["personal"] : [],
        setup: ["oauth"],
      }),
      ConnectProvider.parse({
        id: "github-app",
        label: "GitHub App installation",
        family: "github",
        readiness:
          !external || !hasPermission(authorization.grant.permissions, "github:manage")
            ? "unsupported"
            : githubAppMissingSettings(deps.settings).length === 0 &&
                deps.settings.githubAppSlug?.trim()
              ? "available"
              : "needs_configuration",
        ownership: ["workspace"],
        setup: ["oauth", "installation"],
      }),
      ConnectProvider.parse({
        id: "fiken-token",
        label: "Fiken",
        family: "fiken",
        readiness:
          !external || !canWrite
            ? "unsupported"
            : credentialConfigured
              ? "available"
              : "needs_configuration",
        ownership: ["workspace"],
        setup: ["credentials"],
      }),
      ConnectProvider.parse({
        id: "fiken-oauth",
        label: "Fiken (OAuth)",
        family: "fiken",
        readiness:
          !external || !canWrite
            ? "unsupported"
            : mcpConfigured &&
                deps.settings.fikenClientId?.trim() &&
                deps.settings.fikenClientSecret?.trim()
              ? "available"
              : "needs_configuration",
        ownership: ["workspace"],
        setup: ["oauth"],
      }),
      ConnectProvider.parse({
        id: "mcp-oauth",
        label: "MCP server (OAuth)",
        family: "mcp",
        readiness:
          !external || !canWrite
            ? "unsupported"
            : mcpConfigured
              ? "available"
              : "needs_configuration",
        ownership: personal ? ["workspace", "personal"] : ["workspace"],
        setup: ["credentials", "oauth"],
      }),
      ConnectProvider.parse({
        id: "mcp-headers",
        label: "MCP server (custom headers)",
        family: "mcp",
        readiness:
          !external || !canWrite
            ? "unsupported"
            : credentialConfigured
              ? "available"
              : "needs_configuration",
        ownership: personal ? ["workspace", "personal"] : ["workspace"],
        setup: ["credentials"],
      }),
      ConnectProvider.parse({
        id: "mcp-bearer",
        label: "MCP server (bearer credential)",
        family: "mcp",
        readiness:
          !external || !canWrite
            ? "unsupported"
            : credentialConfigured
              ? "available"
              : "needs_configuration",
        ownership: personal ? ["workspace", "personal"] : ["workspace"],
        setup: ["credentials"],
      }),
    ];
    return c.json(
      providers.filter(
        (provider) =>
          policy.mode === "unrestricted" ||
          policy.allowedIntegrationKeys.includes(
            integrationKeyForConnectProvider(provider.id) ?? "",
          ),
      ),
    );
  });
}

function registerConnectAccountsRoute(app: Hono, deps: ApiRouteDeps): void {
  app.get("/v1/workspaces/:workspaceId/connect/accounts", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant } = await requireAccessGrantAuthorization(c, deps, workspaceId, "workspace:read");
    // Read as the inventory does while an integration's backend is switched:
    // a native account of a Nango-backed connector needs its Nango account.
    const connections = hasPermission(grant.permissions, "connections:read")
      ? projectConnectionsForBackends(
          await listConnectionsMetadata(deps.db, workspaceId, grant.subjectId),
          await nangoBackendsFor(deps.db, deps.settings),
        )
      : [];
    const githubInstallations =
      hasPermission(grant.permissions, "github:use") ||
      hasPermission(grant.permissions, "github:manage")
        ? await listGitHubInstallationAccessForWorkspace(deps.db, workspaceId)
        : [];
    const socialConnections = await listSocialConnections(
      deps.db,
      workspaceId,
      200,
      grant.subjectId,
    );
    return c.json([
      ...socialConnections
        .filter((connection) => ["x", "reddit"].includes(connection.provider))
        .map((connection) =>
          ConnectAccount.parse({
            id: `social:${connection.id}`,
            version: connection.version,
            providerId: connection.provider,
            label: connection.accountHandle,
            ownership: connection.ownership,
            status:
              connection.status === "connected"
                ? "connected"
                : connection.status === "disabled"
                  ? "disabled"
                  : "auth_needed",
          }),
        ),
      ...githubInstallations.map((installation) =>
        ConnectAccount.parse({
          id: `github-installation:${installation.installationId}`,
          providerId: "github-app",
          label: installation.accountLogin ?? `Installation ${installation.installationId}`,
          ownership: "workspace",
          status: "connected",
        }),
      ),
      ...connections.flatMap((connection) => {
        if (isPersonalGitHubConnection(connection))
          return [
            ConnectAccount.parse({
              id: connection.id,
              version: connection.version,
              providerId: "github-personal",
              label: String(connection.metadata.githubLogin ?? "GitHub"),
              ownership: "personal",
              status:
                connection.status === "revoked"
                  ? "disabled"
                  : connection.status === "active"
                    ? "connected"
                    : "auth_needed",
            }),
          ];
        if (isOpenGeniSlackBotConnection(connection))
          return [
            ConnectAccount.parse({
              id: connection.id,
              version: connection.version,
              providerId: "slack-bot",
              label: String(connection.metadata.slackTeamName ?? "Slack workspace bot"),
              ownership: "workspace",
              status:
                connection.status === "revoked"
                  ? "disabled"
                  : connection.status === "active"
                    ? "connected"
                    : "auth_needed",
            }),
          ];
        // Retired native Google Drive source connections are not offered.
        if (connection.metadata.credentialRole === GOOGLE_DRIVE_CREDENTIAL_ROLE) return [];
        if (isFikenConnection(connection))
          return [
            ConnectAccount.parse({
              id: connection.id,
              version: connection.version,
              providerId: connection.kind === "oauth2" ? "fiken-oauth" : "fiken-token",
              label: "Fiken",
              ownership: "workspace",
              status:
                connection.status === "revoked"
                  ? "disabled"
                  : connection.status === "active"
                    ? "connected"
                    : "auth_needed",
            }),
          ];
        if (
          connection.kind === "api_key" &&
          ["mcp-bearer", "mcp-headers"].includes(String(connection.metadata.connectAdapter))
        )
          return [
            ConnectAccount.parse({
              id: connection.id,
              version: connection.version,
              providerId: connection.metadata.connectAdapter,
              label: connectionAccountLabel(connection, connection.providerDomain).slice(0, 256),
              ownership: connection.subjectId === null ? "workspace" : "personal",
              status:
                connection.status === "revoked"
                  ? "disabled"
                  : connection.status === "active"
                    ? "connected"
                    : "auth_needed",
            }),
          ];
        // A Nango connection serves its connector's MCP endpoint like a
        // discovered OAuth sign-in does, but is signed in again through its
        // connector's own Connect: marked, so no native reconnect starts.
        const nango = connection.metadata.integrationBackend === "nango";
        if (
          connection.kind === "oauth2" &&
          (connection.metadata.oauthDiscovery || nango) &&
          typeof connection.metadata.mcpUrl === "string"
        )
          return [
            ConnectAccount.parse({
              id: connection.id,
              version: connection.version,
              ...(nango ? { backend: "nango" as const } : {}),
              providerId:
                connection.metadata.mcpUrl === OPENGENI_PERSONAL_SLACK_MCP_URL
                  ? "slack-personal"
                  : connection.metadata.mcpUrl === OFFICIAL_GMAIL_MCP_URL
                    ? "gmail"
                    : connection.metadata.mcpUrl === OFFICIAL_DRIVE_MCP_URL
                      ? "google-drive"
                      : connection.metadata.mcpUrl === OFFICIAL_GOOGLE_CALENDAR_MCP_URL
                        ? "google-calendar"
                        : "mcp-oauth",
              // A Nango row is named by the connector it serves, not the
              // integration platform's domain.
              label: connectionAccountLabel(
                connection,
                connectorProviderDomain(connection.providerDomain),
              ).slice(0, 256),
              ownership: connection.subjectId === null ? "workspace" : "personal",
              status:
                connection.status === "revoked"
                  ? "disabled"
                  : // A native shared Google sign-in is not supported; a
                    // shared Nango account is.
                    !nango &&
                      [
                        OFFICIAL_GMAIL_MCP_URL,
                        OFFICIAL_DRIVE_MCP_URL,
                        OFFICIAL_GOOGLE_CALENDAR_MCP_URL,
                      ].includes(connection.metadata.mcpUrl) &&
                      connection.subjectId === null
                    ? "auth_needed"
                    : connection.status === "active"
                      ? "connected"
                      : "auth_needed",
            }),
          ];
        if (connection.metadata.credentialRole !== API_INTEGRATION_OAUTH_CREDENTIAL_ROLE) return [];
        const ids = connection.metadata.authorizedDefinitionIds;
        if (!Array.isArray(ids)) return [];
        return CORE_INTEGRATION_DEFINITIONS.filter(
          (definition) =>
            integrationAvailable(deps.settings, c.req.param("workspaceId"), definition.id) &&
            ids.includes(definition.id) &&
            definition.provider.id === connection.metadata.providerFamily,
        ).map((definition) =>
          ConnectAccount.parse({
            id: connection.id,
            version: connection.version,
            providerId: definition.id,
            label: String(
              connection.metadata.providerDisplayName ??
                connection.metadata.providerEmail ??
                connection.metadata.providerPrincipalId ??
                connection.id,
            ).slice(0, 256),
            ownership: connection.subjectId === null ? "workspace" : "personal",
            status:
              connection.status === "revoked"
                ? "disabled"
                : connection.status !== "active"
                  ? "auth_needed"
                  : "connected",
          }),
        );
      }),
    ]);
  });
}

function registerAdvanceConnectAttemptRoute(app: Hono, deps: ApiRouteDeps): void {
  const transport = createPinnedIntegrationTransport({
    network: deps.settings,
    ...(deps.apiIntegrationSourceFetch ? { fetchImpl: deps.apiIntegrationSourceFetch } : {}),
  });

  app.post("/v1/workspaces/:workspaceId/connect/attempts/:attemptId/advance", async (c) => {
    const input = await parseRequestJson(c, AdvanceConnectRequest);
    const action = input.action;
    const workspaceId = c.req.param("workspaceId");
    // Adding an MCP server or an API integration is member work
    // (INTEGRATION_SETUP_PERMISSION); auto-approval and changing what is
    // already on stay with integration admins.
    const permission =
      action.type === "install"
        ? "connections:write"
        : action.type === "credentials"
          ? "connections:write"
          : "workspace:read";
    // Resolve the authenticated workspace actor first, then enforce the exact
    // stored provider/action permission below. Setup managers need not also
    // carry the unrelated workspace metadata read permission.
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const continuation = externalActorContinuationForAuthorization(authorization);
    if (!authorization.contextIntegrity)
      throw new HTTPException(403, { message: "Verified Connect authority required" });
    const actor = await connectRequestActor(deps, authorization);
    const scope = actor.scope;
    // Reject invalid caller selections before taking a durable operation claim.
    // Older revisions still go through the receipt-aware claim path for replay.
    const stored = await getConnectAttempt(deps.db, scope, c.req.param("attemptId"));
    const before = stored.attempt;
    assertAgentPreparedConnect(actor, before);
    const advancePermission =
      before.providerId === "mcp-install"
        ? "connections:write"
        : action.type === "credentials"
          ? connectSetupPermission(before)
          : action.type === "install" &&
              (await isOwnAccountInstall(deps.db, deps.settings, scope, before))
            ? "connections:personal"
            : permission;
    if (!hasPermission(authorization.grant.permissions, advancePermission))
      throw new MissingPermissionRefusal(advancePermission);
    // A member adding an MCP server or a workspace integration needs their
    // organization to let members turn on integrations.
    const memberSetup = !hasIntegrationAdminPermission(authorization.grant);
    if (
      memberSetup &&
      (before.providerId === "mcp-install" ||
        (action.type === "install" && advancePermission !== "connections:personal"))
    )
      await requireMemberIntegrationSetupAllowed(deps.db, scope);
    if (before.providerId === "mcp-install") {
      if (action.type !== "credentials")
        throw new HTTPException(422, { message: "Choose an MCP capability" });
      const values = z
        .object({ capabilityId: z.string().min(1).max(512) })
        .strict()
        .parse(action.values);
      return c.json(
        await executeConnectOperation({
          db: deps.db,
          scope,
          attemptId: before.id,
          expectedRevision: input.expectedRevision,
          operationId: input.idempotencyKey,
          inputDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
          authorize: (tx, _attempt, origin) =>
            requireConnectOwnerAuthority(tx, scope, "connections:write", origin),
          execute: async (attempt) => {
            if (attempt.state !== "credential_input")
              throw new HTTPException(409, { message: "Reload MCP setup" });
            const prepared = await prepareCapabilityEnable({
              db: deps.db,
              settings: deps.settings,
              grant: authorization.grant,
              accountId: scope.accountId,
              workspaceId,
              capabilityId: values.capabilityId,
              // Members turn a server on only if it is not on yet.
              ...(memberSetup ? { memberSetup: true } : {}),
              payload: { config: {}, metadata: {}, headers: {} },
              mcpServerLogoStorage: deps.objectStorage,
            });
            return {
              commit: async (tx, current) => {
                await prepared.commit(tx);
                return {
                  ...current,
                  revision: current.revision + 1,
                  state: "complete",
                  completionRequirement: "provider_setup",
                  integrationInstalled: true,
                  nextAction: { type: "none" },
                };
              },
            };
          },
        }),
      );
    }
    if (before.providerId === "github-app") {
      const installationPermission = "github:manage";
      if (!hasPermission(authorization.grant.permissions, installationPermission))
        throw new HTTPException(403, { message: "Installation management permission required" });
      return c.json(
        await executeConnectOperation({
          db: deps.db,
          scope,
          attemptId: before.id,
          expectedRevision: input.expectedRevision,
          operationId: input.idempotencyKey,
          inputDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
          authorize: async (tx, _attempt, origin) => {
            await requireConnectOwnerAuthority(tx, scope, installationPermission, origin);
          },
          execute: async (attempt) =>
            prepareGitHubAppConnectAction(deps, scope, c.req.url, attempt, action),
        }),
      );
    }
    if (["openapi", "graphql"].includes(before.providerId) && action.type === "credentials") {
      const values = z
        .object({
          url: z.string().url().max(2048),
          connectionId: z.string().uuid().or(z.literal("")).optional(),
        })
        .strict()
        .parse(action.values);
      const source =
        before.providerId === "openapi"
          ? { kind: "openapi" as const, url: values.url }
          : { kind: "graphql" as const, endpoint: values.url };
      const connectionId = values.connectionId || undefined;
      return c.json(
        await executeConnectOperation({
          db: deps.db,
          scope,
          attemptId: before.id,
          expectedRevision: input.expectedRevision,
          operationId: input.idempotencyKey,
          inputDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
          // Resolving the source only reads it; the preview is saved in commit.
          releaseClaimOnFailure: true,
          authorize: (tx, _attempt, origin) =>
            requireConnectOwnerAuthority(tx, scope, "connections:write", origin),
          execute: async (attempt) => {
            if (attempt.state !== "credential_input")
              throw new HTTPException(409, { message: "Reload setup before changing the source" });
            const resolved = await resolveForRoute({
              deps,
              transport,
              accountId: scope.accountId,
              workspaceId,
              subjectId: scope.subjectId,
              payload: {
                source,
                ownership: attempt.ownership,
                ...(connectionId ? { connectionId } : {}),
              },
            });
            const account = connectionId
              ? await getConnectionMetadata(deps.db, workspaceId, connectionId, scope.subjectId)
              : null;
            if (
              connectionId &&
              (!account ||
                (account.subjectId === null ? "workspace" : "personal") !== attempt.ownership)
            )
              throw new HTTPException(404, {
                message: "Connection unavailable for the requested ownership",
              });
            if (!account && attempt.ownership === "personal")
              throw new HTTPException(422, {
                message: "Personal installation requires a personal connection",
              });
            if (!account && resolved.preview.auth.kind !== "none")
              throw new HTTPException(422, {
                message: "Select a connection for this authenticated service",
              });
            return {
              commit: async (_tx, current) => ({
                ...current,
                source,
                revision: current.revision + 1,
                state: "preview",
                credentialsCommitted: !!account,
                ...(account
                  ? {
                      account: {
                        id: account.id,
                        version: account.version,
                        providerId: attempt.providerId,
                        label: account.providerDomain,
                        ownership: attempt.ownership,
                        status: "connected" as const,
                      },
                    }
                  : {}),
                nextAction: {
                  type: "preview",
                  previewId: resolved.preview.revisionId,
                  contentHash: resolved.preview.contentSha256,
                  operations: resolved.preview.tools.map((tool) => ({
                    id: tool.id,
                    label: tool.name,
                    kind: tool.safety,
                  })),
                },
              }),
            };
          },
        }),
      );
    }
    if (before.providerId === "fiken-token") {
      if (action.type !== "credentials" || before.ownership !== "workspace")
        throw new HTTPException(422, { message: "Fiken requires workspace-owned token setup" });
      const values = z
        .object({
          apiToken: z.string().min(1).max(16_384),
          defaultCompanySlug: z.string().max(128).optional(),
        })
        .strict()
        .parse(action.values);
      return c.json(
        await executeConnectOperation({
          db: deps.db,
          scope,
          attemptId: before.id,
          expectedRevision: input.expectedRevision,
          operationId: input.idempotencyKey,
          inputDigest: createHmac("sha256", requireEnvironmentEncryption(deps.settings))
            .update(stableJson(input))
            .digest("hex"),
          authorize: (tx, _attempt, origin) =>
            requireConnectOwnerAuthority(tx, scope, "connections:write", origin),
          execute: async (attempt) => {
            if (attempt.state !== "credential_input")
              throw new HTTPException(409, { message: "Reload Fiken setup" });
            const persist = await prepareFikenTokenInstall(
              deps,
              scope,
              {
                apiToken: values.apiToken,
                ...(values.defaultCompanySlug
                  ? { defaultCompanySlug: values.defaultCompanySlug }
                  : {}),
                ...(attempt.account ? { connectionId: attempt.account.id } : {}),
              },
              attempt.account?.version,
            );
            return {
              commit: async (tx, current) => {
                const connection = await persist(tx);
                return {
                  ...current,
                  revision: current.revision + 1,
                  state: "complete",
                  credentialsCommitted: true,
                  nextAction: { type: "none" },
                  account: {
                    id: connection.id,
                    version: connection.version,
                    providerId: "fiken-token",
                    label: "Fiken",
                    ownership: "workspace",
                    status: "connected",
                  },
                };
              },
            };
          },
        }),
      );
    }
    if (["mcp-bearer", "mcp-headers"].includes(before.providerId)) {
      if (action.type !== "credentials")
        throw new HTTPException(422, { message: "MCP credentials required" });
      // The optional name is not a credential: take it out before the
      // credential values are checked, and keep the current name when blank.
      const { [CONNECT_CONNECTION_LABEL_FIELD]: labelValue, ...credentialValues } = action.values;
      const label = normalizeConnectionLabel(labelValue);
      let values: { mcpUrl: string; headers: string } | { mcpUrl: string; token: string };
      if (before.mcpSetup) {
        try {
          values = {
            mcpUrl: before.mcpSetup.endpointUrl,
            headers: JSON.stringify(preparedMcpHeaders(before.mcpSetup, credentialValues)),
          };
        } catch {
          throw new HTTPException(422, { message: "Supply exactly the requested secret fields" });
        }
      } else {
        values =
          before.providerId === "mcp-headers"
            ? z
                .object({
                  mcpUrl: z.string().url().max(4096),
                  headers: z.string().min(2).max(65_536),
                })
                .strict()
                .parse(credentialValues)
            : z
                .object({
                  mcpUrl: z.string().url().max(4096),
                  token: z
                    .string()
                    .min(1)
                    .max(16_384)
                    .regex(/^[^\u0000-\u0020\u007f]+$/),
                })
                .strict()
                .parse(credentialValues);
      }
      let credentialHeaders: Record<string, string>;
      try {
        credentialHeaders =
          "headers" in values
            ? normalizedCredentialHeaders(
                z.record(z.string(), z.string()).parse(JSON.parse(values.headers)),
              )
            : { authorization: `Bearer ${values.token}` };
      } catch {
        throw new HTTPException(422, {
          message: "Supply a JSON object of valid credential headers",
        });
      }
      const destination = new URL(values.mcpUrl);
      if (
        [
          WORKSPACE_OPENROUTER_CONNECTION_DOMAIN,
          VERCEL_AI_GATEWAY_CONNECTION_DOMAIN,
          WORKSPACE_OPPER_CONNECTION_DOMAIN,
        ].some((domain) => domain === destination.hostname)
      )
        throw new HTTPException(422, {
          message: "Use the dedicated workspace provider credential flow",
        });
      if (
        destination.protocol !== "https:" ||
        destination.username ||
        destination.password ||
        destination.hash
      )
        throw new HTTPException(422, {
          message: "MCP credential destination requires HTTPS without userinfo or fragment",
        });
      const encryptionKey = requireEnvironmentEncryption(deps.settings);
      const mcpUrl = destination.toString();
      // A shared service connection: header values that are vault references
      // are stored as the references, and the server reads the values only
      // when it calls the tool. Only a connection shared with the workspace
      // may hold one; it resolves with the workspace's own vault reach.
      const vaultReferences = credentialHeadersHaveSecretReferences(credentialHeaders);
      let references: string[] = [];
      let requestHeaders = credentialHeaders;
      if (vaultReferences) {
        // An agent's prepared setup chooses the endpoint itself, so it never
        // binds a vault key: the connection's reach is wider than the agent's.
        if (actor.preparedOnly)
          throw new HTTPException(403, {
            message: "Only a workspace admin can add a shared key from a vault.",
          });
        if (before.ownership !== "workspace")
          throw new HTTPException(422, {
            message:
              "A key from a vault is for a connection shared with the workspace. Share the connection, or enter the key itself.",
          });
        if (
          !hasIntegrationAdminPermission(actor.grant) ||
          !hasPermission(actor.grant.permissions, "secrets:use", actor.grant.permissionMode)
        )
          throw new HTTPException(403, {
            message: "Only a workspace admin can add a shared key from a vault.",
          });
        try {
          references = credentialHeaderReferences(credentialHeaders);
        } catch {
          throw new HTTPException(422, { message: "Fix the vault reference in the headers." });
        }
        try {
          // Checked now as the connection will read it, so a key in someone's
          // Only me vault or a missing item fails here, not on first use.
          requestHeaders = await resolveServiceConnectionHeaders(
            {
              db: deps.db,
              settings: deps.settings,
              providers: (vaultWorkspaceId) =>
                vaultProviderRegistryFor(deps, { workspaceId: vaultWorkspaceId, subjectId: null }),
            },
            {
              connection: {
                id: null,
                accountId: actor.grant.accountId,
                workspaceId,
                providerDomain: destination.hostname,
              },
              headers: credentialHeaders,
              serverId: "connection_setup",
              toolName: "connection_setup",
              destinationUrl: mcpUrl,
            },
          );
        } catch (error) {
          throw new HTTPException(422, {
            message:
              error instanceof ServiceConnectionCredentialError
                ? error.message
                : "Couldn't read the key from the vault.",
          });
        }
      }
      // An Opengeni API key reads its organization: EU-only content stays in
      // EU-only workspaces.
      await assertMcpCredentialContentFlowAllowed(deps.db, {
        target: { accountId: actor.grant.accountId, workspaceId: actor.grant.workspaceId },
        url: mcpUrl,
        headers: requestHeaders,
      });
      return c.json(
        await executeConnectOperation({
          db: deps.db,
          scope,
          attemptId: before.id,
          expectedRevision: input.expectedRevision,
          operationId: input.idempotencyKey,
          inputDigest: createHmac("sha256", encryptionKey).update(stableJson(input)).digest("hex"),
          beforeOperation: actor.beforeOperation,
          authorize: async (tx, attempt, origin) => {
            // Finishing an agent-prepared key setup is member work: it saves a
            // credential and turns the server on only if it is not on yet.
            await requireConnectOwnerAuthority(tx, scope, "connections:write", origin);
          },
          execute: async (attempt) => {
            if (attempt.state !== "credential_input")
              throw new HTTPException(409, { message: "Reload the current credential setup" });
            let activation: Awaited<ReturnType<typeof prepareMcpConnectionActivation>> | undefined;
            if (attempt.mcpSetup) {
              try {
                activation = await prepareMcpConnectionActivation({
                  grant: actor.grant,
                  settings: deps.settings,
                  setup: attempt.mcpSetup,
                  ownership: attempt.ownership,
                  headers: requestHeaders,
                  ...(deps.mcpCapabilityProbe ? { probe: deps.mcpCapabilityProbe } : {}),
                  logoStorage: deps.objectStorage,
                });
              } catch {
                // No credential/catalog write has occurred. Settle this exact
                // operation without recording provider text or secret values.
                return {
                  commit: async (_tx, current) => ({
                    ...current,
                    revision: current.revision + 1,
                    error: {
                      code: "mcp_verification_failed",
                      message:
                        "Could not verify the MCP connection. Check the key and server, then submit again.",
                      retryable: false,
                    },
                  }),
                };
              }
            }
            const credentialEncrypted = encryptEnvironmentValue(
              encryptionKey,
              JSON.stringify({ headers: credentialHeaders }),
            );
            return {
              commit: async (tx, current) => {
                const existing = current.account
                  ? await getConnectionMetadata(
                      tx,
                      workspaceId,
                      current.account.id,
                      scope.subjectId,
                    )
                  : null;
                if (
                  current.account &&
                  (!existing ||
                    existing.metadata.connectAdapter !== current.providerId ||
                    existing.metadata.mcpUrl !== mcpUrl ||
                    existing.version !== current.account.version ||
                    (existing.subjectId === null ? "workspace" : "personal") !== current.ownership)
                )
                  throw new HTTPException(409, {
                    message: "MCP account changed; reload before replacing credentials",
                  });
                const metadata = {
                  connectAdapter: current.providerId,
                  mcpUrl,
                  resource: mcpUrl,
                  // References only, never a value: shown to admins as the key it uses.
                  ...(vaultReferences
                    ? {
                        credentialSource: VAULT_CREDENTIAL_SOURCE,
                        credentialReferences: references,
                      }
                    : {}),
                };
                const subjectId = current.ownership === "personal" ? scope.subjectId : null;
                const connection = existing
                  ? await updateConnection(tx, {
                      workspaceId,
                      connectionId: existing.id,
                      expectedVersion: existing.version,
                      visibleToSubjectId: scope.subjectId,
                      subjectId,
                      providerDomain: destination.hostname,
                      kind: "api_key",
                      status: "active",
                      credentialEncrypted,
                      grantedScopes: [],
                      expiresAt: null,
                      metadata,
                      ...(label ? { label } : {}),
                      updatedBySubjectId: scope.subjectId,
                    })
                  : await createConnection(tx, {
                      accountId: scope.accountId,
                      workspaceId,
                      subjectId,
                      providerDomain: destination.hostname,
                      kind: "api_key",
                      credentialEncrypted,
                      grantedScopes: [],
                      expiresAt: null,
                      metadata,
                      ...(label ? { label } : {}),
                      createdBySubjectId: scope.subjectId,
                    });
                if (!connection) throw new HTTPException(409, { message: "MCP account changed" });
                if (activation) await activation.commit(tx, connection);
                const { error: _error, ...settled } = current;
                return {
                  ...settled,
                  revision: current.revision + 1,
                  state: "complete",
                  credentialsCommitted: true,
                  ...(activation
                    ? {
                        integrationInstalled: true,
                        completionRequirement: "integration" as const,
                        mcpCapabilityId: activation.capabilityId,
                      }
                    : {}),
                  nextAction: { type: "none" },
                  account: {
                    id: connection.id,
                    version: connection.version,
                    providerId: current.providerId,
                    label: connectionAccountLabel(connection, connection.providerDomain).slice(
                      0,
                      256,
                    ),
                    ownership: current.ownership,
                    status: "connected",
                  },
                };
              },
            };
          },
        }),
      );
    }
    if (
      ["mcp-oauth", "slack-personal", "gmail", "google-drive", "google-calendar"].includes(
        before.providerId,
      )
    ) {
      if (action.type !== "credentials")
        throw new HTTPException(422, { message: "MCP OAuth requires a server URL" });
      const values =
        before.providerId === "slack-personal"
          ? { mcpUrl: OPENGENI_PERSONAL_SLACK_MCP_URL }
          : before.providerId === "gmail"
            ? { mcpUrl: OFFICIAL_GMAIL_MCP_URL }
            : before.providerId === "google-drive"
              ? { mcpUrl: OFFICIAL_DRIVE_MCP_URL }
              : before.providerId === "google-calendar"
                ? { mcpUrl: OFFICIAL_GOOGLE_CALENDAR_MCP_URL }
                : z
                    .object({ mcpUrl: z.string().url().max(4096) })
                    .strict()
                    .parse(action.values);
      return c.json(
        await executeConnectOperation({
          db: deps.db,
          scope,
          attemptId: before.id,
          expectedRevision: input.expectedRevision,
          operationId: input.idempotencyKey,
          inputDigest: createHmac("sha256", requireIntegrationsStateSecret(deps.settings))
            .update(stableJson(input))
            .digest("hex"),
          authorize: (tx, _attempt, origin) =>
            requireConnectOwnerAuthority(tx, scope, connectSetupPermission(before), origin),
          execute: async (attempt) => {
            if (attempt.state !== "credential_input")
              throw new HTTPException(409, { message: "Reload the current connection setup" });
            const started = await startMcpOAuth(deps, {
              ...scope,
              ...(before.providerId === "gmail" ||
              before.providerId === "google-drive" ||
              before.providerId === "google-calendar" ||
              before.providerId === "slack-personal"
                ? { integrationKey: before.providerId }
                : {}),
              ...(continuation ? { externalContinuation: continuation } : {}),
              connectAttemptId: attempt.id,
              personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(authorization),
              browserBinding: oauthBrowserBindingForStart(c, deps.settings, authorization, {
                externalContinuation: continuation,
              }),
              requestUrl: c.req.url,
              payload: {
                requestedScopes: attempt.requestedScopes ? [...attempt.requestedScopes] : [],
                mcpUrl: values.mcpUrl,
                ownership: attempt.ownership,
                returnUrl: stored.returnUrl,
                ...(attempt.account
                  ? { connectionId: attempt.account.id }
                  : { newAccount: true as const }),
              },
            });
            const authorizationUrl = started.authorizationUrl;
            if (!authorizationUrl)
              throw new HTTPException(502, {
                message: "provider did not return an authorization URL",
              });
            return {
              commit: async (_tx, current) => ({
                ...current,
                revision: current.revision + 1,
                state: "requires_user_action",
                nextAction: { type: "authorize", url: authorizationUrl },
              }),
            };
          },
        }),
      );
    }
    if (action.type !== "retry" && action.type !== "install")
      throw new HTTPException(422, {
        message: "this provider action is not supported by curated OAuth",
      });
    if (before.revision === input.expectedRevision) {
      if (
        (!before.source && (!before.credentialsCommitted || !before.account)) ||
        !["connected_but_incomplete", "preview"].includes(before.state)
      )
        throw new HTTPException(409, { message: "connection is not ready for preview or install" });
      if (action.type === "install") {
        const preview = before.nextAction;
        if (
          preview.type !== "preview" ||
          preview.previewId !== action.previewId ||
          preview.contentHash !== action.contentHash ||
          action.operationIds.some(
            (id) => !preview.operations.some((operation) => operation.id === id),
          )
        )
          throw new HTTPException(409, {
            message: "review the current preview before installation",
          });
      }
    }
    return c.json(
      await executeConnectOperation({
        db: deps.db,
        scope,
        attemptId: c.req.param("attemptId"),
        expectedRevision: input.expectedRevision,
        operationId: input.idempotencyKey,
        inputDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
        // Preview and install have no non-repeatable remote effects (they read
        // the source and may refresh the saved account's token); the install
        // is written in commit's one transaction. A failure (for example the
        // install refused by the database) leaves the attempt ready to advance
        // again rather than refused as in flight.
        releaseClaimOnFailure: true,
        authorize: (tx, _attempt, origin) =>
          requireConnectOwnerAuthority(tx, scope, advancePermission, origin),
        execute: async (attempt) => {
          if (
            (!attempt.source && (!attempt.credentialsCommitted || !attempt.account)) ||
            !["connected_but_incomplete", "preview"].includes(attempt.state)
          )
            throw new HTTPException(409, {
              message: "connection is not ready for preview or install",
            });
          if (
            action.type === "install" &&
            (attempt.nextAction.type !== "preview" ||
              attempt.nextAction.previewId !== action.previewId ||
              attempt.nextAction.contentHash !== action.contentHash)
          )
            throw new HTTPException(409, {
              message: "review the current preview before installation",
            });
          const previewRequest = {
            source: attempt.source ?? {
              kind: "definition" as const,
              definitionId: attempt.providerId,
            },
            ...(attempt.account ? { connectionId: attempt.account.id } : {}),
            ownership: attempt.ownership,
          };
          const resolved = await resolveForRoute({
            deps,
            transport,
            accountId: scope.accountId,
            workspaceId,
            subjectId: scope.subjectId,
            payload: previewRequest,
          });
          const preparedPreview = (changed = false) => ({
            commit: async () => ({
              ...attempt,
              error: changed
                ? {
                    code: "source_changed",
                    message: "The source changed; review the new operations before installing.",
                    retryable: true,
                  }
                : undefined,
              revision: attempt.revision + 1,
              state: "preview" as const,
              nextAction: {
                type: "preview" as const,
                previewId: resolved.preview.revisionId,
                contentHash: resolved.preview.contentSha256,
                operations: resolved.preview.tools.map((tool) => ({
                  id: tool.id,
                  label: tool.name,
                  kind: tool.safety,
                })),
              },
            }),
          });
          if (action.type === "retry") return preparedPreview();
          // Always pass the explicit selection; omission must never select all tools.
          const payload = InstallApiIntegrationRequest.parse({
            ...previewRequest,
            expectedRevisionId: action.previewId,
            expectedContentSha256: action.contentHash,
            allowedTools: action.operationIds,
            ...attempt.installationTarget,
          });
          let installation: ReturnType<typeof validatedIntegrationInstallInput>;
          try {
            installation = {
              ...validatedIntegrationInstallInput(
                authorization.grant,
                workspaceId,
                payload,
                resolved,
              ),
              // A member's add is create only. Reconnecting one's own account
              // (connections:personal) keeps its own rules.
              ...(memberSetup && advancePermission !== "connections:personal"
                ? { memberCreate: true }
                : {}),
            };
          } catch (error) {
            // The shared validator's 409 means the reviewed source changed.
            // No installation write has run; persist a fresh, unselected preview.
            if (error instanceof HTTPException && error.status === 409)
              return preparedPreview(true);
            throw error;
          }
          return {
            commit: async (tx) => {
              await installApiIntegration(tx, installation).catch((error: unknown) => {
                if (error instanceof IntegrationChangeRequiresAdminError)
                  throw new MissingPermissionRefusal("capabilities:manage", {
                    message: error.message,
                  });
                throw error;
              });
              return {
                ...attempt,
                error: undefined,
                revision: attempt.revision + 1,
                state: "complete" as const,
                integrationInstalled: true,
                nextAction: { type: "none" as const },
              };
            },
          };
        },
      }),
    );
  });
}

function registerCancelConnectAttemptRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.post("/v1/workspaces/:workspaceId/connect/attempts/:attemptId/cancel", async (c) => {
    const input = await parseRequestJson(c, ConnectOperationRequest);
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const actor = await connectRequestActor(deps, authorization);
    const scope = actor.scope;
    const settingsAuthorized = await workspaceSettingsAuthorized(deps, authorization, workspaceId);
    return c.json(
      await executeConnectOperation({
        db: deps.db,
        scope,
        attemptId: c.req.param("attemptId"),
        expectedRevision: input.expectedRevision,
        operationId: input.idempotencyKey,
        inputDigest: createHash("sha256")
          .update(stableJson({ ...input, action: "cancel" }))
          .digest("hex"),
        purpose: "cancellation",
        beforeOperation: actor.beforeOperation,
        authorize: async (tx, attempt, origin) => {
          assertAgentPreparedConnect(actor, attempt);
          const permission =
            attempt.providerId === "mcp-install"
              ? "connections:write"
              : ["x", "reddit"].includes(attempt.providerId)
                ? attempt.ownership === "workspace"
                  ? "workspace:admin"
                  : "workspace:read"
                : attempt.providerId === "github-app"
                  ? "github:manage"
                  : attempt.providerId === "slack-bot"
                    ? "capabilities:manage"
                    : connectSetupPermission(attempt);
          if (!connectPermissionHeld(authorization, settingsAuthorized, permission))
            throw new MissingPermissionRefusal(
              permission,
              permission === "workspace:admin" ? { message: WORKSPACE_SETTINGS_REFUSAL } : {},
            );
          await requireConnectOwnerAuthority(
            tx,
            scope,
            permission,
            origin,
            permission === "workspace:admin" ? PERSONAL_OWNER_SETTINGS : {},
          );
        },
        execute: async () => ({
          commit: async (_tx, current) => ({
            ...current,
            revision: current.revision + 1,
            state: "cancelled",
            nextAction: { type: "none" },
          }),
        }),
      }),
    );
  });

  // Public and content-free: the sign-in popup's last page (finishInPopup).
  app.get(CONNECT_FINISHED_PATH, () =>
    connectFinishedPage(parseConnectResultPageTextJson(deps.settings.connectResultPageTextJson)),
  );
}

function registerCreateConnectAttemptRoute(app: Hono, deps: ApiRouteDeps): void {
  app.post("/v1/workspaces/:workspaceId/connect/attempts", async (c) => {
    if (!deps.settings.integrationsEnabled)
      throw new HTTPException(403, { message: "integrations disabled" });
    const workspaceId = c.req.param("workspaceId");
    const { finishInPopup, ...requested } = await parseRequestJson(c, BeginConnectRequest);
    // A sign-in started in the desktop app finishes in the person's browser;
    // return that browser to the console's hand-back page, which reopens the
    // app. The browser's Origin names the console that made this request. A
    // sign-in in a popup ends on a page that closes the popup, never on a
    // second copy of the host page.
    const input = c.req.header(OPENGENI_DESKTOP_APP_HEADER)
      ? {
          ...requested,
          returnUrl: desktopAppReturnUrl(requested.returnUrl, c.req.header("origin") ?? null),
        }
      : finishInPopup
        ? {
            ...requested,
            returnUrl: `${integrationBaseUrl(deps.settings.publicBaseUrl, c.req.url)}${CONNECT_FINISHED_PATH}`,
          }
        : requested;
    const setupPermission =
      input.providerId === "mcp-install"
        ? "connections:write"
        : ["x", "reddit"].includes(input.providerId)
          ? input.ownership === "workspace"
            ? "workspace:admin"
            : "workspace:read"
          : input.providerId === "github-app"
            ? "github:manage"
            : // The workspace Slack bot configures the whole workspace, so installing it is
              // integration administration even though Members hold connections:write.
              input.providerId === "slack-bot"
              ? "capabilities:manage"
              : connectSetupPermission(input);
    const authorization = await requireConnectAuthorization(c, deps, workspaceId, setupPermission);
    // requireConnectAuthorization ran the full settings check for workspace:admin.
    const setupOwnerOptions = setupPermission === "workspace:admin" ? PERSONAL_OWNER_SETTINGS : {};
    const continuation = externalActorContinuationForAuthorization(authorization);
    if (!authorization.contextIntegrity)
      throw new HTTPException(403, {
        message: "Verified Connect authority required",
      });
    // The native Atlassian and Google Drive source connectors were removed with
    // Integration Knowledge sync; their provider ids stay accepted until the
    // next SDK major. Atlassian and Google Drive connect through MCP.
    if (["atlassian", "google-drive-knowledge", "google-drive-publish"].includes(input.providerId))
      throw new HTTPException(410, { message: KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE });
    if (
      ["gmail", "google-drive", "google-calendar"].includes(input.providerId) &&
      input.ownership !== "personal"
    )
      throw new HTTPException(422, { message: "Google connections must be personal-owned" });
    // Additional access is asked for only by reconnecting an OAuth MCP account;
    // the OAuth start bounds it by the reviewed connector's permission list.
    if (input.requestedScopes && !connectProviderAcceptsRequestedScopes(input.providerId))
      throw new HTTPException(422, {
        message: "This connector cannot ask for additional access when reconnecting",
      });
    let target: URL;
    try {
      target = new URL(input.returnUrl);
    } catch {
      throw new HTTPException(400, { message: "invalid return URL" });
    }
    if (
      !["https:", "http:"].includes(target.protocol) ||
      target.username ||
      target.password ||
      /[\u0000-\u0020\u007f]/.test(input.returnUrl)
    )
      throw new HTTPException(400, { message: "invalid return URL" });
    requireConnectReturnUrl(c, deps.settings, authorization, target);
    const actor = await connectRequestActor(deps, authorization);
    const scope = actor.scope;
    assertAgentPreparedConnect(actor, input);
    return c.json(
      await (async () => {
        // Remote setup preparation stays outside the policy and actor transactions.
        // Repeat both admissions when persisting the resulting attempt.
        const tx = deps.db;
        const admit = () =>
          withOrganizationIntegrationPolicyFence(deps.db, scope, async (policyTx, policy) => {
            await actor.beforeOperation?.(policyTx);
            return withWorkspaceSubjectRls(
              policyTx,
              workspaceId,
              scope.subjectId,
              async (actorTx) => {
                await requireConnectOwnerAuthority(
                  actorTx,
                  scope,
                  setupPermission,
                  null,
                  setupOwnerOptions,
                );
                const replay = await getConnectBeginReplay(actorTx, scope, {
                  idempotencyKey: input.idempotencyKey,
                  requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
                  returnUrl: input.returnUrl,
                  ...(continuation ? { externalContinuation: continuation } : {}),
                });
                if (replay) return replay;
                assertOrganizationIntegrationAllowed(
                  policy,
                  integrationKeyForConnectProvider(input.providerId),
                );
                return null;
              },
            );
          });
        const replay = await admit();
        if (replay) return replay;
        const beginConnectAttempt = async (
          _db: Parameters<typeof persistConnectAttempt>[0],
          _scope: Parameters<typeof persistConnectAttempt>[1],
          attemptInput: Parameters<typeof persistConnectAttempt>[2],
        ) =>
          withOrganizationIntegrationPolicyFence(deps.db, scope, async (policyTx, policy) => {
            await actor.beforeOperation?.(policyTx);
            return withWorkspaceSubjectRls(
              policyTx,
              workspaceId,
              scope.subjectId,
              async (actorTx) => {
                await requireConnectOwnerAuthority(
                  actorTx,
                  scope,
                  setupPermission,
                  null,
                  setupOwnerOptions,
                );
                return persistConnectAttempt(actorTx, scope, {
                  ...attemptInput,
                  authorizeAcquisition: async () => {
                    assertOrganizationIntegrationAllowed(
                      policy,
                      integrationKeyForConnectProvider(input.providerId),
                    );
                  },
                });
              },
            );
          });
        const id = randomUUID();
        if (input.providerId === "mcp-install") {
          if (
            input.ownership !== "workspace" ||
            input.reconnectAccountId ||
            input.installationTarget
          )
            throw new HTTPException(422, {
              message: "MCP capabilities are workspace installations, not credential accounts",
            });
          const catalog = await buildCapabilityCatalog({
            db: tx,
            workspaceId,
            settings: deps.settings,
            subjectId: scope.subjectId,
          });
          const options = catalog.items
            .filter(
              (item) =>
                item.kind === "mcp" &&
                item.surfaceType !== "codex_apps" &&
                item.runtime.available &&
                item.authKind === "none",
            )
            .map((item) => ({ value: item.id, label: item.name }));
          if (options.length > 1000)
            throw new HTTPException(422, {
              message: "MCP catalog exceeds the setup chooser limit",
            });
          return beginConnectAttempt(tx, scope, {
            ...(continuation ? { externalContinuation: continuation } : {}),
            idempotencyKey: input.idempotencyKey,
            requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
            returnUrl: input.returnUrl,
            attempt: {
              id,
              workspaceId,
              providerId: input.providerId,
              ownership: "workspace",
              revision: 1,
              state: "credential_input",
              credentialsCommitted: false,
              integrationInstalled: false,
              completionRequirement: "provider_setup",
              nextAction: {
                type: "credentials",
                fields: [
                  {
                    name: "capabilityId",
                    label: "MCP capability",
                    required: true,
                    secret: false,
                    options,
                  },
                ],
              },
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            },
          });
        }
        if (input.providerId === "x" || input.providerId === "reddit") {
          if (input.installationTarget)
            throw new HTTPException(422, {
              message: "Social setup does not create an API installation",
            });
          if (input.ownership === "personal" && !scope.personalOwnerVerified)
            throw new HTTPException(403, { message: "Personal ownership unavailable" });
          const reconnectId = input.reconnectAccountId?.startsWith("social:")
            ? input.reconnectAccountId.slice("social:".length)
            : null;
          const existing =
            reconnectId && z.string().uuid().safeParse(reconnectId).success
              ? await getSocialConnection(tx, workspaceId, reconnectId, scope.subjectId)
              : null;
          if (
            input.reconnectAccountId &&
            (!existing ||
              existing.provider !== input.providerId ||
              existing.ownership !== input.ownership ||
              !existing.version ||
              !existing.externalAccountId)
          )
            throw new HTTPException(409, {
              message: "Social account changed or cannot be safely reconnected",
            });
          const started = await startSocialOAuth(
            { db: tx, settings: deps.settings, observability: deps.observability },
            {
              accountId: scope.accountId,
              workspaceId,
              subjectId: scope.subjectId,
              personalOwnershipAllowed: scope.personalOwnerVerified,
              connectAttemptId: id,
              requestUrl: c.req.url,
              payload: { provider: input.providerId, ownership: input.ownership },
            },
          );
          if (!started.authorizationUrl)
            throw new HTTPException(503, { message: "Social authorization is unavailable" });
          return beginConnectAttempt(tx, scope, {
            ...(continuation ? { externalContinuation: continuation } : {}),
            idempotencyKey: input.idempotencyKey,
            requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
            returnUrl: input.returnUrl,
            attempt: {
              id,
              workspaceId,
              providerId: input.providerId,
              ownership: input.ownership,
              revision: 1,
              state: "requires_user_action",
              credentialsCommitted: false,
              integrationInstalled: false,
              completionRequirement: "connection",
              ...(existing
                ? {
                    account: {
                      id: `social:${existing.id}`,
                      version: existing.version!,
                      providerId: input.providerId,
                      label: existing.accountHandle,
                      ownership: input.ownership,
                      status: "auth_needed" as const,
                    },
                  }
                : {}),
              nextAction: { type: "authorize", url: started.authorizationUrl },
              expiresAt: started.expiresAt,
            },
          });
        }
        if (input.providerId === "github-app") {
          if (input.ownership !== "workspace" || input.installationTarget)
            throw new HTTPException(422, {
              message:
                "GitHub App setup requires workspace ownership and explicit installation selection",
            });
          // Repairing a linked installation goes straight to its fix.
          const navigation = input.reconnectAccountId
            ? await githubAppRepairNavigation(deps, scope, id, c.req.url, input.reconnectAccountId)
            : {
                ...githubAppConnectNavigation(deps, scope, id, c.req.url, "discover"),
                account: undefined,
              };
          return beginConnectAttempt(tx, scope, {
            ...(continuation ? { externalContinuation: continuation } : {}),
            idempotencyKey: input.idempotencyKey,
            requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
            returnUrl: input.returnUrl,
            attempt: {
              id,
              workspaceId,
              providerId: input.providerId,
              ownership: "workspace",
              revision: 1,
              state: "requires_user_action",
              credentialsCommitted: false,
              integrationInstalled: false,
              completionRequirement: "provider_setup",
              ...(navigation.account ? { account: navigation.account } : {}),
              nextAction: { type: "authorize", url: navigation.authorizationUrl },
              expiresAt: navigation.expiresAt,
            },
          });
        }
        if (["openapi", "graphql"].includes(input.providerId)) {
          if (input.reconnectAccountId)
            throw new HTTPException(422, { message: "Select the service connection during setup" });
          if (input.ownership === "personal" && !scope.personalOwnerVerified)
            throw new HTTPException(403, { message: "personal ownership unavailable" });
          const choices = hasPermission(authorization.grant.permissions, "connections:read")
            ? (await listConnectionsMetadata(tx, workspaceId, scope.subjectId))
                .filter(
                  (connection) =>
                    connection.status === "active" &&
                    (input.ownership === "workspace"
                      ? connection.subjectId === null
                      : connection.subjectId === scope.subjectId),
                )
                .map((connection) => ({
                  value: connection.id,
                  label: `${connection.providerDomain} · ${connection.id}`,
                }))
            : [];
          if (choices.length > 1000)
            throw new HTTPException(422, {
              message: "Account inventory exceeds the setup chooser limit",
            });
          return beginConnectAttempt(tx, scope, {
            ...(continuation ? { externalContinuation: continuation } : {}),
            idempotencyKey: input.idempotencyKey,
            requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
            returnUrl: input.returnUrl,
            attempt: {
              id,
              workspaceId,
              providerId: input.providerId,
              ownership: input.ownership,
              revision: 1,
              state: "credential_input",
              credentialsCommitted: false,
              integrationInstalled: false,
              completionRequirement: "integration",
              installationTarget: input.installationTarget ?? {
                instanceKey: `account-${id}`,
                displayName: input.providerId === "openapi" ? "OpenAPI service" : "GraphQL service",
              },
              nextAction: {
                type: "credentials",
                fields: [
                  {
                    name: "url",
                    label:
                      input.providerId === "openapi"
                        ? "OpenAPI document URL"
                        : "GraphQL endpoint URL",
                    required: true,
                    secret: false,
                  },
                  {
                    name: "connectionId",
                    label: "Service account (optional for public services)",
                    required: false,
                    secret: false,
                    options: choices,
                  },
                ],
              },
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
            },
          });
        }
        if (
          input.installationTarget &&
          [
            "mcp-oauth",
            "slack-personal",
            "gmail",
            "google-drive",
            "google-calendar",
            "mcp-bearer",
            "mcp-headers",
            "fiken-token",
            "fiken-oauth",
            "slack-bot",
            "github-personal",
          ].includes(input.providerId)
        )
          throw new HTTPException(422, {
            message: "MCP credential setup does not install an API integration instance",
          });
        if (
          [
            "mcp-oauth",
            "slack-personal",
            "gmail",
            "google-drive",
            "google-calendar",
            "mcp-bearer",
            "mcp-headers",
            "fiken-token",
          ].includes(input.providerId)
        ) {
          if (input.providerId === "fiken-token" && input.ownership !== "workspace")
            throw new HTTPException(422, { message: "Fiken is workspace-owned" });
          requireEnvironmentEncryption(deps.settings);
          if (
            ["mcp-oauth", "slack-personal", "gmail", "google-drive", "google-calendar"].includes(
              input.providerId,
            )
          )
            requireIntegrationsStateSecret(deps.settings);
          const existing = input.reconnectAccountId
            ? await getConnectionMetadata(
                tx,
                workspaceId,
                input.reconnectAccountId,
                scope.subjectId,
              )
            : null;
          // A Nango row reconnects only while its integration is still served
          // through Nango; after a switch back to native it is not this
          // connector's account any more.
          const nangoBacked =
            existing?.metadata.integrationBackend === "nango" &&
            typeof existing.metadata.mcpUrl === "string" &&
            (
              await nangoIntegrationForConnectTarget(
                { db: deps.db, settings: deps.settings },
                existing.metadata.mcpUrl,
              )
            )?.integrationKey === existing.metadata.nangoIntegrationKey;
          if (
            input.reconnectAccountId &&
            (!existing ||
              (input.providerId === "fiken-token"
                ? !isFikenConnection(existing)
                : [
                      "mcp-oauth",
                      "slack-personal",
                      "gmail",
                      "google-drive",
                      "google-calendar",
                    ].includes(input.providerId)
                  ? existing.kind !== "oauth2" ||
                    // A Nango-backed account has no OAuth discovery of its own;
                    // startMcpOAuth reconnects it through Nango Connect.
                    (!existing.metadata.oauthDiscovery && !nangoBacked) ||
                    (input.providerId === "slack-personal" &&
                      existing.metadata.mcpUrl !== OPENGENI_PERSONAL_SLACK_MCP_URL) ||
                    (input.providerId === "gmail" &&
                      existing.metadata.mcpUrl !== OFFICIAL_GMAIL_MCP_URL) ||
                    (input.providerId === "google-drive" &&
                      existing.metadata.mcpUrl !== OFFICIAL_DRIVE_MCP_URL) ||
                    (input.providerId === "google-calendar" &&
                      existing.metadata.mcpUrl !== OFFICIAL_GOOGLE_CALENDAR_MCP_URL)
                  : existing.kind !== "api_key" ||
                    existing.metadata.connectAdapter !== input.providerId) ||
              (existing.subjectId === null ? "workspace" : "personal") !== input.ownership)
          )
            throw new HTTPException(404, { message: "MCP account not found for this ownership" });
          if (input.ownership === "personal" && !scope.personalOwnerVerified)
            throw new HTTPException(403, { message: "personal ownership unavailable" });
          return beginConnectAttempt(tx, scope, {
            ...(continuation ? { externalContinuation: continuation } : {}),
            idempotencyKey: input.idempotencyKey,
            requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
            returnUrl: input.returnUrl,
            attempt: {
              id,
              workspaceId,
              providerId: input.providerId,
              ownership: input.ownership,
              revision: 1,
              state: "credential_input",
              credentialsCommitted: false,
              integrationInstalled: false,
              completionRequirement: input.mcpSetup ? "integration" : "connection",
              ...(input.mcpSetup ? { mcpSetup: input.mcpSetup } : {}),
              ...(input.requestedScopes ? { requestedScopes: [...input.requestedScopes] } : {}),
              ...(existing
                ? {
                    account: {
                      id: existing.id,
                      version: existing.version,
                      providerId: input.providerId,
                      label: connectionAccountLabel(existing, existing.providerDomain).slice(
                        0,
                        256,
                      ),
                      ownership: input.ownership,
                      status: "auth_needed" as const,
                    },
                  }
                : {}),
              nextAction: {
                type: "credentials",
                fields: [
                  ...(input.mcpSetup
                    ? input.mcpSetup.secretFields.map((field) => ({
                        name: field.id,
                        label: field.label,
                        required: true,
                        secret: true,
                      }))
                    : ["slack-personal", "gmail", "google-drive", "google-calendar"].includes(
                          input.providerId,
                        )
                      ? []
                      : input.providerId === "fiken-token"
                        ? [
                            {
                              name: "apiToken",
                              label: "Fiken API token",
                              required: true,
                              secret: true,
                            },
                            {
                              name: "defaultCompanySlug",
                              label: "Default company slug (optional)",
                              required: false,
                              secret: false,
                            },
                          ]
                        : [
                            {
                              name: "mcpUrl",
                              label: "MCP server URL",
                              required: true,
                              secret: false,
                            },
                            ...(input.providerId === "mcp-bearer"
                              ? [
                                  {
                                    name: "token",
                                    label: "Bearer credential",
                                    required: true,
                                    secret: true,
                                  },
                                ]
                              : input.providerId === "mcp-headers"
                                ? [
                                    {
                                      name: "headers",
                                      label: "Credential headers (JSON)",
                                      required: true,
                                      secret: true,
                                    },
                                  ]
                                : []),
                          ]),
                  // A key tells nobody which account it is, so the person
                  // may name it: people and agents then tell it apart from
                  // another key for the same server.
                  ...(["mcp-bearer", "mcp-headers"].includes(input.providerId)
                    ? [
                        {
                          name: CONNECT_CONNECTION_LABEL_FIELD,
                          label: existing
                            ? "Name (optional, keeps the current one)"
                            : "Name (optional)",
                          required: false,
                          secret: false,
                        },
                      ]
                    : []),
                ],
              },
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
            },
          });
        }
        if (
          ["fiken-oauth", "slack-bot"].includes(input.providerId) &&
          input.ownership !== "workspace"
        )
          throw new HTTPException(422, { message: "This connector is workspace-owned" });
        if (
          ["github-personal"].includes(input.providerId) &&
          (input.ownership !== "personal" || !isPersonalConnectionOwnerPrincipal(authorization))
        )
          throw new HTTPException(422, { message: "This connector requires personal ownership" });
        const started =
          input.providerId === "github-personal"
            ? await startPersonalGitHubOAuth(
                { ...deps, db: tx },
                {
                  access: authorization,
                  workspaceId,
                  connectAttemptId: id,
                  ...(input.reconnectAccountId ? { connectionId: input.reconnectAccountId } : {}),
                  browserBinding: personalGitHubBrowserBinding(c, deps.settings, authorization),
                },
              )
            : input.providerId === "slack-bot"
              ? await startSlackBotInstall(
                  { ...deps, db: tx },
                  {
                    ...scope,
                    personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(authorization),
                    requestUrl: c.req.url,
                    connectAttemptId: id,
                    ...(input.reconnectAccountId ? { connectionId: input.reconnectAccountId } : {}),
                  },
                )
              : input.providerId === "fiken-oauth"
                ? await startFikenOAuth(
                    { ...deps, db: tx },
                    {
                      ...scope,
                      personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(authorization),
                      requestUrl: c.req.url,
                      connectAttemptId: id,
                      payload: input.reconnectAccountId
                        ? { connectionId: input.reconnectAccountId }
                        : {},
                    },
                  )
                : await startApiIntegrationProviderOAuth(
                    { ...deps, db: tx },
                    {
                      ...scope,
                      personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(authorization),
                      browserBinding: oauthBrowserBindingForStart(c, deps.settings, authorization, {
                        externalContinuation: continuation,
                      }),
                      ...(continuation ? { externalContinuation: continuation } : {}),
                      connectAttemptId: id,
                      // Lets the callback finish setup with exactly this request's rights.
                      finishPermissions: curatedConnectFinishPermissions((permission) =>
                        permission === "capabilities:manage"
                          ? hasIntegrationAdminPermission(authorization.grant)
                          : hasPermission(
                              authorization.grant.permissions,
                              permission,
                              authorization.grant.permissionMode,
                            ),
                      ),
                      requestUrl: c.req.url,
                      payload: {
                        definitionId: input.providerId,
                        ownership: input.ownership,
                        ...(input.reconnectAccountId
                          ? { connectionId: input.reconnectAccountId }
                          : {}),
                      },
                    },
                  );
        if (!started.authorizationUrl)
          throw new HTTPException(502, { message: "provider did not return an authorization URL" });
        const reconnect = input.reconnectAccountId
          ? await getConnectionMetadata(tx, workspaceId, input.reconnectAccountId, scope.subjectId)
          : null;
        // One organization approval for every Microsoft service this workspace offers.
        const definition = CORE_INTEGRATION_DEFINITIONS.find(
          (candidate) => candidate.id === input.providerId,
        );
        const organizationApprovalUrl = definition
          ? await microsoftOrganizationApprovalUrlForWorkspace(
              deps,
              { accountId: scope.accountId, workspaceId },
              definition,
              integrationBaseUrl(deps.settings.publicBaseUrl, c.req.url),
            )
          : null;
        return beginConnectAttempt(tx, scope, {
          ...(continuation ? { externalContinuation: continuation } : {}),
          idempotencyKey: input.idempotencyKey,
          requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
          returnUrl: input.returnUrl,
          attempt: {
            id,
            workspaceId,
            providerId: input.providerId,
            ownership: input.ownership,
            revision: 1,
            state: "requires_user_action",
            credentialsCommitted: false,
            integrationInstalled: false,
            completionRequirement: ["github-personal", "slack-bot", "fiken-oauth"].includes(
              input.providerId,
            )
              ? "connection"
              : "integration",
            ...(["github-personal", "slack-bot", "fiken-oauth"].includes(input.providerId)
              ? {}
              : {
                  installationTarget: input.installationTarget ?? {
                    instanceKey: `account-${id}`,
                    displayName: definition?.name ?? input.providerId,
                  },
                }),
            ...(reconnect
              ? {
                  account: {
                    id: reconnect.id,
                    version: reconnect.version,
                    providerId: input.providerId,
                    label: connectionAccountLabel(reconnect, reconnect.providerDomain),
                    ownership: input.ownership,
                    status: "auth_needed" as const,
                  },
                }
              : {}),
            nextAction: {
              type: "authorize",
              url: started.authorizationUrl,
              ...(organizationApprovalUrl ? { organizationApprovalUrl } : {}),
            },
            expiresAt: started.expiresAt,
          },
        });
      })(),
    );
  });
}

function registerConnectAttemptReadRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.get("/v1/workspaces/:workspaceId/connect/attempts", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const actor = await connectRequestActor(deps, authorization);
    const { grant } = actor;
    return c.json(
      (await listPendingConnectAttempts(deps.db, actor.scope)).filter(
        (attempt) =>
          canReadAttempt(grant.permissions, attempt) &&
          (!actor.preparedOnly || (attempt.providerId === "mcp-headers" && attempt.mcpSetup)),
      ),
    );
  });

  // Finishes the caller's built-in integration setups that saved an account
  // but never added its tools (the app was closed before the last step),
  // with exactly the caller's own rights. The app calls it when Capabilities
  // opens; it returns the setups it completed.
  app.post("/v1/workspaces/:workspaceId/connect/attempts/finish", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const actor = await connectRequestActor(deps, authorization);
    if (actor.preparedOnly) return c.json([]);
    const finishPermissions = curatedConnectFinishPermissions((permission) =>
      permission === "capabilities:manage"
        ? hasIntegrationAdminPermission(authorization.grant)
        : hasPermission(
            authorization.grant.permissions,
            permission,
            authorization.grant.permissionMode,
          ),
    );
    return c.json(await finishUnfinishedCuratedSetups(deps, actor.scope, finishPermissions));
  });

  app.get("/v1/workspaces/:workspaceId/connect/attempts/:attemptId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const actor = await connectRequestActor(deps, authorization);
    const { grant } = actor;
    const { attempt } = await getConnectAttempt(deps.db, actor.scope, c.req.param("attemptId"));
    assertAgentPreparedConnect(actor, attempt);
    if (!canReadAttempt(grant.permissions, attempt))
      throw new HTTPException(403, { message: "Connect read permission required" });
    return c.json(attempt);
  });
}

/** Shared durable setup entry. Provider completion is distinct from
 * subsequent preview/install; never report an OAuth token as a ready integration. */
export function registerConnectRoutes(app: Hono, deps: ApiRouteDeps): void {
  registerConnectCatalogRoute(app, deps);
  registerConnectAccountsRoute(app, deps);
  registerAdvanceConnectAttemptRoute(app, deps);
  registerCancelConnectAttemptRoutes(app, deps);
  registerCreateConnectAttemptRoute(app, deps);
  registerConnectAttemptReadRoutes(app, deps);
}
