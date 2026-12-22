import { MAX_NESTED_AGENT_DEPTH, OpenGeniSlackBotDisplayName } from "@opengeni/contracts";
import { isIP } from "node:net";
import { z } from "zod";
import { EnvBoolean } from "./env-values";

export const integrationFields = {
  integrationsEnabled: EnvBoolean.default(false),
  // Operator gate for unverified Gmail/Drive OAuth acquisition; sign-in and refresh are independent.
  googleConnectorSetupEnabled: EnvBoolean.default(true),
  googleDriveMcpEnabled: EnvBoolean.default(false),
  // Google Calendar shares the Gmail OAuth client; enable once its consent screen lists the Calendar scopes.
  googleCalendarEnabled: EnvBoolean.default(false),
  microsoftTeamsToolsEnabled: EnvBoolean.default(false),
  // Pre-registered multi-tenant Microsoft Entra app for Microsoft Dynamics MCP
  // environments (Dataverse/Dynamics 365 Sales, and Finance & Operations).
  // Microsoft offers no dynamic client registration for these servers.
  microsoftDynamicsClientId: z.string().optional(),
  microsoftDynamicsClientSecret: z.string().optional(),
  microsoftTeamsAllowedWorkspaceIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        : value,
    z.array(z.string().uuid()).default([]),
  ),
  teamsBotEnabled: EnvBoolean.default(false),
  teamsBotAllowedTenantIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        : value,
    z.array(z.string().uuid()).default([]),
  ),
  teamsBotAllowedChannelIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        : value,
    z
      .array(
        z
          .string()
          .max(550)
          .refine(
            (value) =>
              value[36] === ":" &&
              z.string().uuid().safeParse(value.slice(0, 36)).success &&
              value.slice(37).length > 0,
          ),
      )
      .default([]),
  ),
  teamsBotAllowedGroupChatIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        : value,
    z
      .array(
        z
          .string()
          .max(550)
          .refine(
            (value) =>
              value[36] === ":" &&
              z.string().uuid().safeParse(value.slice(0, 36)).success &&
              value.slice(37).length > 0,
          ),
      )
      .default([]),
  ),
  teamsBotSetupAdminIds: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((id) => id.trim().toLowerCase())
            .filter(Boolean)
        : value,
    z
      .array(
        z
          .string()
          .regex(/^[0-9a-f-]{36}:[0-9a-f-]{36}$/)
          .refine((value) =>
            value.split(":").every((id) => z.string().uuid().safeParse(id).success),
          ),
      )
      .default([]),
  ),
  // Lets a Microsoft 365 Global or Teams Administrator of an admitted tenant
  // connect it from Teams without an operator allowlist entry.
  teamsBotSelfServeSetupEnabled: EnvBoolean.default(false),
  // Teams 1:1 chats reach every workspace of the connected organization the
  // linked person can start work in (switch, "in <Workspace>: …", agents by
  // name), as Slack routing does, within the organization admin's "Available
  // in Opengeni" setting, and any active full member of that organization may
  // link. Off keeps the installation's workspace and the person's Personal
  // workspace. Turn on only once no previous-release replica serves traffic.
  // Env: OPENGENI_TEAMS_WORKSPACE_ROUTING_ENABLED.
  teamsWorkspaceRoutingEnabled: EnvBoolean.default(false),
  // Lets organization owners and admins save and roll back organization
  // instructions (docs/workspace-instruction-policies.md). Turn workers from
  // before organization instructions never compose them, so a saved rule
  // would be silently ignored by any turn such a worker runs. Turn on only
  // once every turn worker (and every image a rollback could restore) runs a
  // release that composes organization instructions. Reading stays available.
  // Env: OPENGENI_ORGANIZATION_INSTRUCTIONS_ENABLED.
  organizationInstructionsEnabled: EnvBoolean.default(false),
  teamsBotClientId: z.string().uuid().optional(),
  teamsBotClientSecret: z.string().min(1).optional(),
  teamsBotTenantId: z.string().uuid().optional(),
  // The app name the Teams bot uses for itself (welcome, help). Keep it the
  // same as the package's name.short (OPENGENI_TEAMS_APP_NAME there too).
  teamsAppName: z.string().trim().min(1).max(30).default("Opengeni"),
  integrationsStateSecret: z.string().optional(),
  integrationsAllowPrivateNetworkTargets: EnvBoolean.default(false),
  // OpenAI-compatible model endpoints only: http and private, LAN and
  // localhost base URLs (a model server on the same computer or network).
  // The local deployment profiles turn it on; hosted deployments leave it off.
  modelEndpointsAllowPrivateNetworkTargets: EnvBoolean.default(false),
  // Where a localhost model endpoint is reached when Opengeni runs in a
  // container: the computer the container runs on. The Kubernetes local
  // profiles set the node's IP; Docker uses host.docker.internal by itself.
  // A hostname or IP address only (no port, scheme or path).
  modelEndpointsLocalhostAddress: z
    .string()
    .trim()
    .min(1)
    .refine(
      (value) =>
        isIP(value.replace(/^\[|\]$/g, "")) !== 0 ||
        /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(value),
      "OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS must be a hostname or IP address, without a port",
    )
    .optional(),
  integrationsPrivateNetworkAllowedHosts: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((host) => host.trim())
            .filter(Boolean)
        : value,
    z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(
            /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?(?::[0-9]{1,5})?$/,
            "Expected an exact hostname, optionally followed by :port",
          )
          .refine((entry) => {
            const [hostname, port] = entry.split(":");
            return (
              hostname!.length <= 253 &&
              (port === undefined || (Number(port) > 0 && Number(port) <= 65535))
            );
          }, "Invalid hostname or port"),
      )
      .default([]),
  ),
  // Privacy limits a deployment (for example a product that embeds Opengeni)
  // sets for every organization. They only narrow what organizations choose:
  // Only me chats and schedules off in shared workspaces, new chats and
  // schedules always starting as Workspace, and admins always seeing that
  // other people's Only me schedules exist.
  privacyOnlyMeAllowed: EnvBoolean.default(true),
  privacyWorkspaceDefaultRequired: EnvBoolean.default(false),
  privacyAdminScheduleSummariesRequired: EnvBoolean.default(false),
  // Read-only chat share links: a person can create a link to a chat that
  // anyone holding it can read without signing in. Off, nobody can create
  // one and existing links stop opening.
  privacyChatShareLinksAllowed: EnvBoolean.default(true),
  integrationsOauthClientsJson: z.string().default("{}"),
  // The deployment's own words, in its own language, for the small pages the
  // API shows outside any app: where a sign-in popup ends, and where an
  // administrator lands after approving the app. See
  // parseConnectResultPageTextJson.
  connectResultPageTextJson: z.string().optional(),
  gmailWatchTopicName: z
    .string()
    .regex(/^projects\/[^/]+\/topics\/[^/]+$/u)
    .optional(),
  slackClientId: z.string().optional(),
  slackClientSecret: z.string().optional(),
  slackSigningSecret: z.string().optional(),
  // Unlisted apps share Slack’s restricted history/replies quota across all tokens.
  slackAccessMode: z.enum(["limited", "full"]).default("limited"),
  slackBotDisplayName: OpenGeniSlackBotDisplayName.default("Opengeni"),
  slackCommand: z
    .string()
    .trim()
    .regex(/^\/[a-z0-9_-]{1,31}$/u)
    .default("/opengeni"),
  // Lets a workspace admin create this deployment's Slack app from the app
  // (Slack's create-from-manifest page) while none is configured.
  // Self-hosted installs set it; the hosted service configures its app.
  slackAppManifestSetupEnabled: EnvBoolean.default(false),
  fikenClientId: z.string().optional(),
  fikenClientSecret: z.string().optional(),
  googleDriveWorkspaceEventsEnabled: EnvBoolean.optional(),
  // Undefined is meaningful: the migration boundary persists the product
  // default of 3 when no deployment override is supplied.
  maxNestedAgentDepth: z.coerce.number().int().nonnegative().max(MAX_NESTED_AGENT_DEPTH).optional(),
  // Operator OAuth apps for first-party social connectors, keyed by provider
  // id ("x", "reddit"): {"x":{"clientId":"...","clientSecret":"..."}}.
  socialOauthClientsJson: z.string().default("{}"),
  // Nango-backed integrations (docs/nango.md). Nango stays completely off
  // unless the environment secret key is configured; the per-integration
  // backend switch in the database is the allowlist below this ceiling.
  nangoSecretKey: z.string().trim().min(1).optional(),
  nangoApiBaseUrl: z.string().url().default("https://api.nango.dev"),
  // Environment Settings > Webhooks > Signing key; required to accept webhooks.
  nangoWebhookSigningKey: z.string().trim().min(1).optional(),
};
