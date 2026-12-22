import { CORE_INTEGRATION_DEFINITIONS } from "@opengeni/capabilities";
import {
  API_INTEGRATION_OAUTH_CREDENTIAL_ROLE,
  OPENGENI_PERSONAL_SLACK_MCP_URL,
  connectorProviderDomain,
} from "@opengeni/contracts";
import { ConnectAccount, ConnectProvider } from "@opengeni/contracts/connect";
import { connectionAccountLabel } from "@opengeni/contracts/connection-account-label";
import { GOOGLE_DRIVE_CREDENTIAL_ROLE } from "@opengeni/contracts/google-drive";
import { isPersonalGitHubConnection } from "@opengeni/contracts/personal-github";
import {
  type ApiRouteDeps,
  connectSetupPermission,
  hasPermission,
  integrationKeyForConnectProvider,
  isFikenConnection,
  isOpenGeniSlackBotConnection,
  nangoBackendsFor,
  projectConnectionsForBackends,
  requireAccessGrantAuthorization,
  requireEnvironmentEncryption,
  workspaceSettingsAuthorized,
} from "@opengeni/core";
import {
  listConnectionsMetadata,
  listGitHubInstallationAccessForWorkspace,
  listSocialConnections,
} from "@opengeni/db";
import { withOrganizationIntegrationPolicyFence } from "@opengeni/db/organization-integration-policy";
import { githubAppMissingSettings } from "@opengeni/github";
import type { Hono } from "hono";
import { isPersonalConnectionOwnerPrincipal } from "../../connection-ownership";
import { GOOGLE_CONNECTOR_SETUP_UNAVAILABLE } from "../../integrations/google-connector-availability";
import {
  gmailOAuthClientConfigured,
  googleCalendarOAuthClientConfigured,
  googleDriveOAuthClientConfigured,
} from "../../integrations/oauth-client/client-registration";
import { requireIntegrationsStateSecret } from "../../integrations/oauth-state-reference";
import {
  OFFICIAL_DRIVE_MCP_URL,
  OFFICIAL_GMAIL_MCP_URL,
  OFFICIAL_GOOGLE_CALENDAR_MCP_URL,
} from "../../integrations/oauth-profiles";
import { curatedOAuthReadiness } from "../../integrations/provider-oauth";
import { socialOAuthClientFor } from "../../integrations/social-oauth";
import { integrationAvailable } from "../../integrations/teams-rollout";

export function registerConnectCatalogRoute(app: Hono, deps: ApiRouteDeps): void {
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

export function registerConnectAccountsRoute(app: Hono, deps: ApiRouteDeps): void {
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
