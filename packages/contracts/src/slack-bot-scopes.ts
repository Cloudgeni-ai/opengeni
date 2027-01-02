import { OPENGENI_SLACK_REST_USER_SCOPES } from "./slack-rest-mcp";

export const OPENGENI_SLACK_BOT_REQUIRED_SCOPES = [
  "app_mentions:read",
  "canvases:read",
  "channels:history",
  "channels:read",
  "chat:write",
  "commands",
  "files:read",
  "groups:history",
  "groups:read",
  "im:history",
  "im:read",
  "im:write",
  "mpim:history",
  "mpim:read",
  "users:read",
] as const;

/** Read-only scope needed only for the optional emoji-reaction summon surface. */
export const OPENGENI_SLACK_REACTION_REQUIRED_SCOPE = "reactions:read" as const;

/** Optional grant for explicit retained-file delivery to a task's Slack thread. */
export const OPENGENI_SLACK_FILE_UPLOAD_REQUIRED_SCOPE = "files:write" as const;

/**
 * Optional grant that lets a bot chat post under its own name and avatar
 * instead of the app's. Slack still marks every such post as the app's.
 */
export const OPENGENI_SLACK_BOT_IDENTITY_SCOPE = "chat:write.customize" as const;

/**
 * Bot-token search scopes for Slack's Real-time Search API
 * (`assistant.search.context`). Slack accepts these as BOT scopes, so
 * workspace-wide public search runs under the bot identity and never needs a
 * human proxy token. Private-channel, DM, and MPIM search remain user-token
 * only and belong exclusively to the personal hosted-MCP grant.
 */
export const OPENGENI_SLACK_BOT_SEARCH_SCOPES = [
  "search:read.public",
  "search:read.files",
  "search:read.users",
] as const;

/**
 * Scopes requested by the managed and generated self-hosted manifests.
 *
 * `reactions:read`, `files:write`, `chat:write.customize`, and the bot search
 * scopes are not part of the base eligibility contract: legacy installations
 * may continue using existing Slack interactions and tools while the reaction
 * setting stays disabled, bot search and file delivery stay unavailable, bots
 * post as the app, and the tools ask an admin to reinstall.
 */
export const OPENGENI_SLACK_BOT_REQUESTED_SCOPES = [
  ...OPENGENI_SLACK_BOT_REQUIRED_SCOPES,
  OPENGENI_SLACK_REACTION_REQUIRED_SCOPE,
  OPENGENI_SLACK_FILE_UPLOAD_REQUIRED_SCOPE,
  OPENGENI_SLACK_BOT_IDENTITY_SCOPE,
] as const;

export function openGeniSlackBotRequestedScopes(mode: "limited" | "full" = "limited"): string[] {
  return [
    ...OPENGENI_SLACK_BOT_REQUESTED_SCOPES,
    ...(mode === "full" ? OPENGENI_SLACK_BOT_SEARCH_SCOPES : []),
  ];
}

export const OPENGENI_SLACK_BOT_EVENTS = [
  "app_home_opened",
  "app_mention",
  "message.channels",
  "message.groups",
  "message.im",
  "message.mpim",
  "reaction_added",
] as const;

/**
 * Events Slack sends for the people who connected their own account, for the
 * "Slack (your DMs)" event source. They reach the same address as the bot's
 * events and cover the same kinds of conversation, so intake decides for each
 * message whose conversation it is.
 */
export const OPENGENI_SLACK_USER_EVENTS = ["message.im", "message.mpim"] as const;

/** What a person's Slack connection must allow for the "Slack (your DMs)" event source. */
export const OPENGENI_SLACK_DIRECT_MESSAGE_EVENT_SCOPES = [
  "im:history",
  "im:read",
  "mpim:history",
  "mpim:read",
  "users:read",
] as const;

/** User grants required by the reviewed Slack API MCP tools. */
export const OPENGENI_SLACK_MCP_USER_SCOPES = OPENGENI_SLACK_REST_USER_SCOPES;

export const OPENGENI_MANAGED_PUBLIC_BASE_URL = "https://app.opengeni.ai" as const;

export type OpenGeniSlackBotManifestOptions = Readonly<{
  appName?: string;
  botDisplayName?: string;
  slashCommand?: string;
  shortcutName?: string;
  accessMode?: "limited" | "full";
}>;

function normalizedSlackManifestText(
  value: string | undefined,
  fallback: string,
  label: string,
  maxLength: number,
): string {
  const normalized = value?.trim() || fallback;
  if (normalized.length > maxLength || /[\r\n\0]/u.test(normalized)) {
    throw new Error(`Slack bot manifest ${label} must be at most ${maxLength} plain characters`);
  }
  return normalized;
}

function normalizedSlackCommand(value: string | undefined): string {
  const command = value?.trim() || "/opengeni";
  if (!/^\/[a-z0-9_-]{1,31}$/u.test(command)) {
    throw new Error(
      "Slack bot manifest slash command must start with / and contain at most 31 lowercase letters, digits, hyphens, or underscores",
    );
  }
  return command;
}

function normalizedSlackManifestBaseUrl(publicBaseUrl: string): string {
  const parsed = new URL(publicBaseUrl);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new Error("Slack bot manifest public base URL must be credential-free HTTPS");
  }
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/$/, "");
}

/** Canonical managed/self-hosted Slack app manifest. Slack accepts JSON manifests. */
export function buildOpenGeniSlackBotManifest(
  publicBaseUrl: string,
  options: OpenGeniSlackBotManifestOptions = {},
) {
  const baseUrl = normalizedSlackManifestBaseUrl(publicBaseUrl);
  const appName = normalizedSlackManifestText(options.appName, "Opengeni", "app name", 35);
  const botDisplayName = normalizedSlackManifestText(
    options.botDisplayName,
    "Opengeni",
    "bot display name",
    80,
  );
  const slashCommand = normalizedSlackCommand(options.slashCommand);
  const shortcutName = normalizedSlackManifestText(
    options.shortcutName,
    "Ask Opengeni",
    "shortcut name",
    35,
  );
  return {
    display_information: { name: appName },
    features: {
      app_home: {
        home_tab_enabled: true,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      bot_user: { display_name: botDisplayName, always_online: false },
      slash_commands: [
        {
          command: slashCommand,
          description: "Start an Opengeni task in this channel",
          should_escape: false,
          url: `${baseUrl}/v1/integrations/slack/commands`,
        },
      ],
      shortcuts: [
        {
          callback_id: "opengeni_message",
          description: "Start an Opengeni task from this Slack message",
          name: shortcutName,
          type: "message",
        },
      ],
    },
    oauth_config: {
      redirect_urls: [
        `${baseUrl}/v1/integrations/oauth/callback`,
        `${baseUrl}/v1/integrations/slack/callback`,
      ],
      scopes: {
        bot: openGeniSlackBotRequestedScopes(options.accessMode),
        user: [...OPENGENI_SLACK_MCP_USER_SCOPES],
      },
    },
    settings: {
      event_subscriptions: {
        bot_events: [...OPENGENI_SLACK_BOT_EVENTS],
        user_events: [...OPENGENI_SLACK_USER_EVENTS],
        request_url: `${baseUrl}/v1/integrations/slack/events`,
      },
      interactivity: {
        is_enabled: true,
        request_url: `${baseUrl}/v1/integrations/slack/interactions`,
      },
      is_mcp_enabled: true,
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  } as const;
}

/**
 * Optional bot grants used by the shipped read/identity and task-file-delivery
 * surfaces. Every other unrequired scope fails closed, including unknown future
 * Slack scopes, so verification, core routing, and UI eligibility cannot drift.
 */
export const OPENGENI_SLACK_BOT_SAFE_OPTIONAL_SCOPES = [
  "team:read",
  OPENGENI_SLACK_REACTION_REQUIRED_SCOPE,
  OPENGENI_SLACK_FILE_UPLOAD_REQUIRED_SCOPE,
  OPENGENI_SLACK_BOT_IDENTITY_SCOPE,
  ...OPENGENI_SLACK_BOT_SEARCH_SCOPES,
] as const;

export function hasOpenGeniSlackFileUploadScope(grantedScopes: readonly string[]): boolean {
  return grantedScopes.includes(OPENGENI_SLACK_FILE_UPLOAD_REQUIRED_SCOPE);
}

export function hasOpenGeniSlackBotIdentityScope(grantedScopes: readonly string[]): boolean {
  return grantedScopes.includes(OPENGENI_SLACK_BOT_IDENTITY_SCOPE);
}

export function hasOpenGeniSlackBotSearchScopes(grantedScopes: readonly string[]): boolean {
  return OPENGENI_SLACK_BOT_SEARCH_SCOPES.every((scope) => grantedScopes.includes(scope));
}

/** @deprecated Use evaluateOpenGeniSlackBotScopes; an allowlist is the policy. */
export const OPENGENI_SLACK_BOT_FORBIDDEN_SCOPES = ["channels:join", "chat:write.public"] as const;

export type OpenGeniSlackBotScopePolicy = {
  accepted: boolean;
  missingRequired: string[];
  unsupported: string[];
};

function isOpenGeniSlackBotScopeAllowed(scope: string): boolean {
  return (
    (OPENGENI_SLACK_BOT_REQUIRED_SCOPES as readonly string[]).includes(scope) ||
    (OPENGENI_SLACK_BOT_SAFE_OPTIONAL_SCOPES as readonly string[]).includes(scope)
  );
}

export function areOpenGeniSlackBotScopesAccepted(grantedScopes: readonly string[]): boolean {
  return (
    OPENGENI_SLACK_BOT_REQUIRED_SCOPES.every((scope) => grantedScopes.includes(scope)) &&
    grantedScopes.every(isOpenGeniSlackBotScopeAllowed)
  );
}

export function hasOpenGeniSlackReactionScope(grantedScopes: readonly string[]): boolean {
  return grantedScopes.includes(OPENGENI_SLACK_REACTION_REQUIRED_SCOPE);
}

export function evaluateOpenGeniSlackBotScopes(
  grantedScopes: readonly string[],
): OpenGeniSlackBotScopePolicy {
  const granted = new Set(grantedScopes);
  const missingRequired = OPENGENI_SLACK_BOT_REQUIRED_SCOPES.filter((scope) => !granted.has(scope));
  const unsupported = [...granted].filter((scope) => !isOpenGeniSlackBotScopeAllowed(scope)).sort();
  return {
    accepted: areOpenGeniSlackBotScopesAccepted(grantedScopes),
    missingRequired,
    unsupported,
  };
}
