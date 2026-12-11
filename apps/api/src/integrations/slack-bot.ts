import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { environmentsEncryptionKeyBytes, type Settings } from "@opengeni/config";
import {
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  OPENGENI_SLACK_BOT_REQUIRED_SCOPES,
  OPENGENI_SLACK_FILE_UPLOAD_REQUIRED_SCOPE,
  evaluateOpenGeniSlackBotScopes,
  hasOpenGeniSlackBotIdentityScope,
  hasOpenGeniSlackFileUploadScope,
  hasOpenGeniSlackBotSearchScopes,
  hasOpenGeniSlackReactionScope,
  type AccessGrant,
  type ConnectionMetadata,
  type OpenGeniSlackBotDisplayName,
  type OpenGeniSlackBotConnectionMetadata,
} from "@opengeni/contracts";
import {
  grantHasAgentAttemptAuthority,
  isOpenGeniSlackBotConnection,
  isTrustedScheduledSlackBotSession,
  openGeniSlackBotMetadata,
  requireOpenGeniSlackBotConnection,
  scheduledSlackBotConnectionId,
} from "@opengeni/core";
import {
  buildConnectionTokenResolver,
  buildSlackApiRateLimiter,
  claimSlackBotDeleteOperation,
  claimSlackBotPostOperation,
  claimSlackBotUpdateOperation,
  completeSlackBotDeleteOperation,
  completeSlackBotPostOperation,
  completeSlackBotUpdateOperation,
  getScheduledTask,
  getSession,
  getSessionBotIdentity,
  getSlackAgentForSession,
  getSlackBotPostOperation,
  availableSlackBotConnectionMetadata,
  hasAvailableSlackBot,
  sharedOrganizationSlackBots,
  prepareBotMessage,
  readPreparedBotMessage,
  recordSlackBotDirectMessage,
  recordSlackBotDirectMessageThread,
  sessionSlackBotDirectMessageChannel,
  getSlackInteractionForSession,
  type PreparedBotMessage,
  freezeAgentLearningPolicy,
  markSlackBotDeleteOperationProviderStarted,
  markSlackBotPostOperationProviderStarted,
  recordAuditEvent,
  releaseSlackBotDeleteOperationClaim,
  releaseSlackBotPostOperationClaim,
  releaseSlackBotUpdateOperationClaim,
  setConnectionStatus,
  type Database,
} from "@opengeni/db";
import {
  readResponseBodyBounded,
  readResponseJsonBounded,
  type FetchLike,
} from "@opengeni/network";
import { HTTPException } from "hono/http-exception";
import sharp from "sharp";
import { sessionAvatarImageUrl } from "./session-avatar-image";

const SLACK_API_BASE = "https://slack.com/api/";
const SLACK_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const SLACK_FILE_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;
export const SLACK_REACTION_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
// Base64 plus MCP metadata must stay below the runtime's 1 MiB model-result cap.
export const SLACK_MCP_IMAGE_MAX_BYTES = 640 * 1024;
const SLACK_FILE_CONTENT_PAGE_CHARS = 50_000;
const SLACK_TIMEOUT_MS = 10_000;
const MAX_CHANNEL_PAGE = 200;
const MAX_HISTORY_PAGE = 100;
const MAX_THREAD_PAGE = 100;
const MAX_REACTION_CONTEXT_MESSAGES = 15;
const MAX_REACTION_CONTEXT_PAGES = 8;
const MAX_REACTION_CONTEXT_SEEN_MESSAGES =
  MAX_REACTION_CONTEXT_MESSAGES * MAX_REACTION_CONTEXT_PAGES;
// Leave headroom for PostgreSQL jsonb's canonical text spacing under the
// database's independent 128 KiB CHECK constraint.
const MAX_REACTION_CONTEXT_CHECKPOINT_BYTES = 120 * 1024;
const MAX_REACTION_CONTEXT_CHECKPOINT_AGE_MS = 24 * 60 * 60_000;
const MAX_REACTION_CONTEXT_CHECKPOINT_CLOCK_SKEW_MS = 5 * 60_000;
const MAX_REACTION_CONTEXT_CHECKPOINT_FILE_LABEL_CHARS = 1_500;
const MAX_REACTION_CONTEXT_CHECKPOINT_FILES = 16;
const SLACK_REACTION_CONTEXT_CHECKPOINT_VERSION = 1;
const MAX_USER_PAGE = 200;
/** Slack caps `assistant.search.context` at 20 results per request. */
const MAX_SEARCH_PAGE = 20;
/** Bounded projection cap for one search result's content excerpt. */
const MAX_SEARCH_CONTENT_CHARS = 2_000;
/** Matches the MCP input schema's cap; Slack signals its own via query_too_long. */
const MAX_SEARCH_QUERY_CHARS = 500;
const MAX_FILE_PAGE = 200;
const MAX_FILE_CURSOR_LENGTH = 1_024;
const SLACK_FILE_CURSOR_VERSION = "files-v1";
const MAX_PROJECTED_TEXT = 4_000;
const SLACK_POST_CLAIM_LEASE_MS = 30_000;
const MAX_SLACK_POST_RECONCILIATION_PAGES = 8;
const SLACK_UPDATE_CLAIM_LEASE_MS = 30_000;
const SLACK_DELETE_CLAIM_LEASE_MS = 30_000;
const MAX_SLACK_BLOCKS = 50;
const MAX_SLACK_BLOCK_BYTES = 32 * 1024;
const SLACK_PRIVATE_FILE_HOSTS = new Set(["files.slack.com", "slack.com"]);
const SLACK_REACTION_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

type SlackPayload = Record<string, unknown> & { ok?: unknown; error?: unknown };

export type SlackFilesListPage = { count: number; page: number };

export type SlackFilesCursorContext = {
  connectionId: string;
  key: Uint8Array;
};

export type VerifiedOpenGeniSlackBot = {
  grantedScopes: string[];
  metadata: OpenGeniSlackBotConnectionMetadata;
};

export type PreparedSlackReactionImage = Readonly<{
  fileId: string;
  filename: string;
  declaredMimeType: string;
  declaredSizeBytes: number | null;
  downloadUrl: URL | null;
}>;

export type DownloadedSlackReactionImage = Readonly<{
  fileId: string;
  filename: string;
  contentType: "image/png" | "image/jpeg" | "image/webp";
  bytes: Uint8Array;
}>;

export type ExchangedOpenGeniSlackAuthorization = Readonly<{
  accessToken: string;
  appId: string;
}>;

export async function exchangeOpenGeniSlackAuthorizationCode(
  input: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  },
  fetchImpl: FetchLike = fetch,
): Promise<ExchangedOpenGeniSlackAuthorization> {
  const body = new URLSearchParams({
    code: input.code,
    client_id: input.clientId,
    client_secret: input.clientSecret,
    redirect_uri: input.redirectUri,
  });
  let response: Response;
  try {
    response = await fetchImpl(`${SLACK_API_BASE}oauth.v2.access`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    });
  } catch {
    throw new HTTPException(502, {
      message: "Slack installation token exchange failed",
    });
  }
  if (!response.ok) {
    throw new HTTPException(502, {
      message: "Slack installation token exchange failed",
    });
  }
  const payload = await readResponseJsonBounded<unknown>(
    response,
    SLACK_RESPONSE_MAX_BYTES,
    "Slack OAuth response",
  );
  const record = slackRecord(payload);
  if (!record || record.ok !== true) {
    throw new SlackBotProviderError(slackString(record?.error) || "oauth_exchange_failed");
  }
  const accessToken = slackString(record.access_token);
  if (!accessToken?.startsWith("xoxb-")) {
    throw new HTTPException(502, {
      message: "Slack installation did not return a bot token",
    });
  }
  const appId = slackString(record.app_id);
  if (!appId) {
    throw new HTTPException(502, {
      message: "Slack installation did not return an app identity",
    });
  }
  return { accessToken, appId };
}

export type SlackBotReceipt = {
  credentialRole: typeof OPENGENI_SLACK_BOT_CREDENTIAL_ROLE;
  credentialLabel: typeof OPENGENI_SLACK_BOT_CREDENTIAL_LABEL;
  connectionId: string;
  slackTeamId: string;
  operation: SlackBotOperation;
  operationId?: string;
  clientMessageId?: string;
};

export type SlackMessageBlock =
  | {
      type: "section";
      block_id?: string;
      text: { type: "mrkdwn" | "plain_text"; text: string; emoji?: boolean };
      accessory?: { type: "image"; image_url: string; alt_text: string };
    }
  | {
      type: "actions";
      block_id: string;
      elements: Array<
        | {
            type: "button";
            action_id: string;
            value: string;
            text: { type: "plain_text"; text: string; emoji?: boolean };
            /** A link button: Slack opens it and still sends the action. */
            url?: string;
            style?: "primary" | "danger";
          }
        | {
            type: "static_select";
            action_id: string;
            placeholder: { type: "plain_text"; text: string; emoji?: boolean };
            option_groups: Array<{
              label: { type: "plain_text"; text: string; emoji?: boolean };
              options: Array<{
                text: { type: "plain_text"; text: string; emoji?: boolean };
                value: string;
              }>;
            }>;
          }
      >;
    }
  | {
      type: "context";
      block_id?: string;
      elements: Array<{ type: "mrkdwn" | "plain_text"; text: string; emoji?: boolean }>;
    }
  | { type: "divider" };

export type SlackHomeBlock =
  | {
      type: "header";
      block_id?: string;
      text: { type: "plain_text"; text: string; emoji?: boolean };
    }
  | {
      type: "section";
      block_id?: string;
      text: { type: "mrkdwn" | "plain_text"; text: string; emoji?: boolean };
      accessory?:
        | {
            type: "button";
            action_id: string;
            text: { type: "plain_text"; text: string; emoji?: boolean };
            url: string;
          }
        | { type: "image"; image_url: string; alt_text: string };
    }
  | {
      type: "context";
      block_id?: string;
      elements: Array<{ type: "mrkdwn" | "plain_text"; text: string; emoji?: boolean }>;
    }
  | {
      type: "actions";
      block_id: string;
      elements: Array<
        | {
            type: "button";
            action_id: string;
            text: { type: "plain_text"; text: string; emoji?: boolean };
            url: string;
            style?: "primary" | "danger";
          }
        | {
            type: "button";
            action_id: string;
            text: { type: "plain_text"; text: string; emoji?: boolean };
            value: string;
            style?: "primary" | "danger";
          }
      >;
    }
  | { type: "divider" };

type SlackBotOperation =
  | "channels.list"
  | "search.context"
  | "channel_history.read"
  | "thread_replies.read"
  | "users.list"
  | "files.list"
  | "file.info"
  | "file.content.read"
  | "file.upload"
  | "home.publish"
  | "view.open"
  | "dm.open"
  | "message.post"
  | "message.update"
  | "message.delete";

type SlackBotContext = {
  accountId: string;
  workspaceId: string;
  subjectId: string | null;
  sessionId?: string | null;
  scheduledTaskId?: string | null;
};

type SlackCallAuthority = Readonly<{ operation: SlackBotOperation }>;
type SlackProviderAuthorization = () => Promise<boolean | void>;

export type SlackReactionContextCheckpointBinding = {
  inboxId: string;
  accountId: string;
  workspaceId: string;
  connectionId: string;
  providerEventId: string;
  providerMessageId: string;
  slackTeamId: string;
  slackChannelId: string;
  slackMessageTs: string;
};

type SlackReactionCheckpointMessage = {
  timestamp: string;
  userId: string;
  botId: string;
  threadTimestamp: string;
  text: string;
  files: Array<{ id: string; label: string }>;
};

type SlackReactionContextCheckpointUnsigned = {
  version: typeof SLACK_REACTION_CONTEXT_CHECKPOINT_VERSION;
  binding: SlackReactionContextCheckpointBinding;
  state: {
    createdAtMs: number;
    pageCount: number;
    nextCursor: string;
    seenCursors: string[];
    seenMessageTimestamps: string[];
    threadTimestamp: string | null;
    messages: SlackReactionCheckpointMessage[];
  };
};

export type SlackReactionContextCheckpoint = SlackReactionContextCheckpointUnsigned & {
  signature: string;
};

export class SlackBotProviderError extends Error {
  constructor(
    readonly code: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(`Slack bot request failed: ${safeSlackCode(code)}`);
    this.name = "SlackBotProviderError";
  }
}

export function slackHistoryRateLimited(error: unknown): error is SlackBotProviderError {
  return (
    error instanceof SlackBotProviderError &&
    (error.code === "http_429" || error.code === "rate_limited" || error.code === "ratelimited")
  );
}

/**
 * The post or update ledger already binds this operation id to different
 * request bytes. Raised from the durable claim, before any Slack write, so a
 * caller that knows an earlier release wrote other bytes for the same operation
 * may retry once with those bytes.
 */
export class SlackBotOperationConflictError extends Error {
  constructor(kind: "post" | "update" | "delete") {
    super(`operationId is already bound to a different Slack ${kind} request`);
    this.name = "SlackBotOperationConflictError";
  }
}

/** Only Slack's one-time HTTPS upload endpoint may receive retained bytes. */
export function slackFileUploadUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SlackBotProviderError("invalid_upload_url");
  }
  if (
    value.length > 4096 ||
    url.protocol !== "https:" ||
    url.hostname !== "files.slack.com" ||
    url.port !== "" ||
    url.username ||
    url.password ||
    url.hash ||
    !url.pathname.startsWith("/upload/v1/")
  ) {
    throw new SlackBotProviderError("invalid_upload_url");
  }
  return url;
}

/** A channel listing alone is not proof of delivery to the requested thread. */
export function slackFileSharedToThread(
  value: unknown,
  input: { fileId: string; channelId: string; threadTimestamp: string; botUserId: string },
): boolean {
  const file = slackRecord(value);
  if (file?.id !== input.fileId || file.user !== input.botUserId) return false;
  const shares = slackRecord(file.shares);
  return ["public", "private"].some((kind) => {
    const entries = slackRecord(shares?.[kind])?.[input.channelId];
    return (
      Array.isArray(entries) &&
      entries.some((entry) => slackRecord(entry)?.thread_ts === input.threadTimestamp)
    );
  });
}

export async function authorizeSlackSharedImageRead(
  channel: {
    isArchived: boolean;
    isShared: boolean;
    isExternallyShared: boolean;
    isOrgShared: boolean;
    isPendingExternallyShared: boolean;
    isMpim: boolean;
  },
  authorizeSharedRead: (() => Promise<void>) | undefined,
): Promise<void> {
  if (channel.isArchived) {
    throw new SlackBotProviderError("is_archived");
  }
  if (
    !channel.isShared &&
    !channel.isExternallyShared &&
    !channel.isOrgShared &&
    !channel.isPendingExternallyShared &&
    !channel.isMpim
  ) {
    throw new SlackBotProviderError("slack_connect_unsupported");
  }
  if (!authorizeSharedRead) {
    throw new SlackBotProviderError("slack_connect_unsupported");
  }
  await authorizeSharedRead();
}

const SLACK_CREDENTIAL_REJECTION_CODES = new Set([
  "account_inactive",
  "invalid_auth",
  "not_authed",
  "token_expired",
  "token_revoked",
]);

function slackCredentialRejected(error: unknown): error is SlackBotProviderError {
  return error instanceof SlackBotProviderError && SLACK_CREDENTIAL_REJECTION_CODES.has(error.code);
}

export type SlackBotCredentialVerificationFailureReason = "scope_mismatch" | "identity_mismatch";

export class SlackBotCredentialVerificationError extends HTTPException {
  constructor(
    readonly failureReason: SlackBotCredentialVerificationFailureReason,
    message: string,
  ) {
    super(422, { message });
    this.name = "SlackBotCredentialVerificationError";
  }
}

/**
 * Validates a write-only xoxb credential before it can enter encrypted storage.
 * The OAuth exchange's app_id is the immutable app authority. Slack bot profile
 * names are mutable presentation data and may lag manifest/App Home changes, so
 * they must not decide whether a credential belongs to this installation.
 */
export async function verifyOpenGeniSlackBotCredential(
  token: string,
  expected: Readonly<{
    appId: string;
    displayName: OpenGeniSlackBotDisplayName;
  }>,
  fetchImpl: FetchLike = fetch,
  now: Date = new Date(),
): Promise<VerifiedOpenGeniSlackBot> {
  const authResponse = await slackApiFetch(fetchImpl, "auth.test", token, {});
  const grantedScopes = parseGrantedScopes(authResponse.response.headers.get("x-oauth-scopes"));
  assertOpenGeniSlackBotScopes(grantedScopes);
  const auth = authResponse.payload;
  const slackTeamId = requiredSlackString(auth.team_id, "team_id");
  const slackTeamName = requiredSlackString(auth.team, "team");
  const botUserId = requiredSlackString(auth.user_id, "user_id");
  const botId = requiredSlackString(auth.bot_id, "bot_id");

  const userResponse = await slackApiFetch(fetchImpl, "users.info", token, {
    user: botUserId,
  });
  const user = slackRecord(userResponse.payload.user);
  if (!user || user.is_bot !== true || user.deleted === true) {
    throw new SlackBotCredentialVerificationError(
      "identity_mismatch",
      "Slack credential must identify an active bot user",
    );
  }
  const profile = slackRecord(user.profile);
  const installedAppId = slackString(profile?.api_app_id);
  if (installedAppId !== expected.appId) {
    throw new SlackBotCredentialVerificationError(
      "identity_mismatch",
      "Slack credential does not belong to the authorized Slack app",
    );
  }

  return {
    grantedScopes,
    metadata: {
      credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
      slackTeamId,
      slackTeamName,
      botUserId,
      botId,
      botDisplayName: expected.displayName,
      verifiedAt: now.toISOString(),
    },
  };
}

/**
 * Whether this workspace has an active Opengeni Slack bot it can use: one
 * installed here, or one an organization administrator shared with it. The
 * first-party MCP lists the `slack_bot_*` tools only when it does, so a chat
 * in a workspace without a bot is offered the Slack Connect card instead of
 * tools that can only fail. The same installs the tools' own connection
 * resolver selects, read in one statement on each tool listing; it never
 * reads credentials. A failed read keeps the tools listed, as they were
 * before this check existed.
 */
export async function slackBotToolsAvailable(
  db: Database,
  scope: { accountId: string; workspaceId: string },
): Promise<boolean> {
  try {
    return await hasAvailableSlackBot(db, scope);
  } catch (error) {
    console.warn("[slack-bot] bot availability unavailable; listing bot tools", {
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

export async function resolveSlackBotConnectionForTool(input: {
  db: Database;
  grant: AccessGrant;
  sessionId: string | null;
  requestedConnectionId?: string;
}): Promise<{
  connection: ConnectionMetadata;
  metadata: OpenGeniSlackBotConnectionMetadata;
  context: SlackBotContext;
  sharingGeneration?: number;
  authorizeOrganizationAccess?: SlackProviderAuthorization;
}> {
  const session = input.sessionId
    ? await getSession(input.db, input.grant.workspaceId, input.sessionId)
    : null;
  if (input.sessionId && !session) {
    throw new Error("signed Slack bot session was not found");
  }
  const boundConnectionId = scheduledSlackBotConnectionId(session?.metadata);
  if (boundConnectionId && (!session || !isTrustedScheduledSlackBotSession(session))) {
    throw new Error("Opengeni Slack bot routing metadata is not scheduler-authorized");
  }
  const usesLegacyDefault = boundConnectionId && !input.requestedConnectionId;
  if (!usesLegacyDefault && !input.grant.permissions.includes("connections:read")) {
    throw new Error("connections:read is required to select an Opengeni Slack bot connection");
  }
  let connectionId = input.requestedConnectionId ?? boundConnectionId;
  if (!connectionId) {
    const activeConnections = (
      await availableSlackBotConnectionMetadata(input.db, input.grant)
    ).filter(
      (connection) => connection.status === "active" && isOpenGeniSlackBotConnection(connection),
    );
    if (activeConnections.length === 0) {
      throw new Error(
        "No active Opengeni bot is available. Connect it in Capabilities or ask an organization administrator to share the installed bot.",
      );
    }
    if (activeConnections.length > 1) {
      const principals = new Set(
        activeConnections.map((candidate) => {
          const metadata = openGeniSlackBotMetadata(candidate.metadata)!;
          return `${metadata.slackTeamId}:${metadata.botId}:${metadata.botUserId}`;
        }),
      );
      if (principals.size > 1) {
        throw new Error(
          `Choose connectionId because multiple Opengeni bots are available: ${activeConnections
            .slice(0, 20)
            .map((bot) => `${openGeniSlackBotMetadataLabel(bot)} (${bot.id})`)
            .join(", ")}`,
        );
      }
    }
    connectionId = activeConnections[0]!.id;
  }
  const connection = await requireOpenGeniSlackBotConnection(
    input.db,
    input.grant.workspaceId,
    connectionId,
  );
  const metadata = openGeniSlackBotMetadata(connection.metadata);
  if (!metadata) {
    throw new Error("Opengeni Slack bot connection metadata is invalid");
  }
  const sharingGeneration =
    connection.workspaceId === input.grant.workspaceId
      ? 0
      : Number(connection.metadata.organizationSharingGeneration);
  return {
    connection,
    metadata,
    sharingGeneration,
    ...(connection.workspaceId !== input.grant.workspaceId
      ? {
          authorizeOrganizationAccess: async () =>
            (await sharedOrganizationSlackBots(input.db, input.grant)).some(
              (share) =>
                share.connectionId === connection.id &&
                share.homeWorkspaceId === connection.workspaceId &&
                share.generation === sharingGeneration &&
                share.connectionVersion === connection.version,
            ),
        }
      : {}),
    context: {
      accountId: input.grant.accountId,
      workspaceId: connection.workspaceId,
      subjectId: input.grant.subjectId,
      sessionId: input.sessionId,
      scheduledTaskId:
        typeof session?.metadata.scheduledTaskId === "string"
          ? session.metadata.scheduledTaskId
          : null,
    },
  };
}

function openGeniSlackBotMetadataLabel(connection: ConnectionMetadata): string {
  const metadata = openGeniSlackBotMetadata(connection.metadata);
  return metadata?.slackTeamName ?? "Slack workspace";
}

/**
 * The one destination a scheduled run may post to as the Opengeni bot: the
 * channel a person chose on the task, through the bot connection frozen on the
 * run's session. The agent never supplies a channel. Every call re-reads the
 * task, so a person clearing or changing the channel takes effect at once.
 */
export async function resolveScheduledSlackBotPostTarget(input: {
  db: Database;
  grant: AccessGrant;
  sessionId: string | null;
}): Promise<
  Awaited<ReturnType<typeof resolveSlackBotConnectionForTool>> & {
    scheduledTaskId: string;
    channelId: string;
  }
> {
  const refuse = (reason: string): never => {
    throw new Error(`Posting to the task's Slack channel is unavailable: ${reason}`);
  };
  if (!input.sessionId) refuse("this is not a scheduled task run");
  const session = await getSession(input.db, input.grant.workspaceId, input.sessionId!);
  if (!session || !isTrustedScheduledSlackBotSession(session)) {
    refuse("this is not a scheduled task run with an Opengeni Slack bot");
  }
  const connectionId = scheduledSlackBotConnectionId(session!.metadata)!;
  const scheduledTaskId = String(session!.metadata.scheduledTaskId);
  const task = await getScheduledTask(input.db, input.grant.workspaceId, scheduledTaskId);
  if (!task) refuse("the scheduled task was deleted");
  if (task!.runMode === "existing_session") refuse("the task continues an existing chat");
  if (task!.agentConfig.slackBotConnectionId !== connectionId) {
    refuse("the task no longer uses this Opengeni Slack bot");
  }
  const channelId = task!.agentConfig.slackBotChannelId;
  if (!channelId) refuse("no one has chosen a Slack channel for this task");
  const resolved = await resolveSlackBotConnectionForTool({
    db: input.db,
    grant: input.grant,
    sessionId: input.sessionId,
  });
  return { ...resolved, scheduledTaskId, channelId: channelId! };
}

/**
 * Save one message for the task's channel without sending it. The returned id
 * is server-owned and becomes the Slack post operation id, so retrying the
 * send can never post the same message twice.
 */
export async function prepareScheduledSlackBotPost(input: {
  db: Database;
  grant: AccessGrant;
  sessionId: string | null;
  text: string;
  threadTimestamp?: string | undefined;
}) {
  const target = await resolveScheduledSlackBotPostTarget(input);
  const message = await prepareBotMessage(input.db, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    sessionId: input.sessionId!,
    scheduledTaskId: target.scheduledTaskId,
    connectionId: target.connection.id,
    connectionVersion: target.connection.version,
    homeWorkspaceId: target.connection.workspaceId,
    sharingGeneration: target.sharingGeneration ?? 0,
    channelId: target.channelId,
    threadTimestamp: input.threadTimestamp ?? null,
    text: input.text,
  });
  return {
    messageId: message.id,
    identity: "workspace_bot" as const,
    channelId: message.channelId,
    threadTimestamp: message.threadTimestamp,
    text: message.text,
    sent: false,
  };
}

/** Every chat uses the same bot capability. Old schedules may retain their
 * saved destination as a default when no explicit destination is supplied.
 *
 * A message to one person (`userId`) is checked here and saved with the
 * person's id as its destination; sending opens the bot's direct message with
 * them and posts through the same ledger as a channel message. A new direct
 * message ends with a link to the chat that sent it; the link is part of the
 * saved text, so every retry sends the same bytes. */
export async function prepareSlackBotPost(input: {
  db: Database;
  grant: AccessGrant;
  sessionId: string | null;
  text: string;
  channelId?: string;
  userId?: string;
  connectionId?: string;
  threadTimestamp?: string;
  /** Needed only for `userId`, which reads Slack while preparing. */
  settings?: Settings;
  slackFetch?: typeof fetch;
  authorizeProviderRequest?: SlackProviderAuthorization;
}) {
  if (!input.sessionId) throw new Error("Bot posting requires a chat");
  const session = await getSession(input.db, input.grant.workspaceId, input.sessionId);
  if (!session) throw new Error("Bot posting chat is unavailable");
  if (
    isTrustedScheduledSlackBotSession(session) &&
    !input.channelId &&
    !input.userId &&
    !input.connectionId
  ) {
    return prepareScheduledSlackBotPost(input);
  }
  await authorizeOrdinaryBotPosting(input);
  if (!input.grant.permissions.includes("connections:read"))
    throw new Error("connections:read is required to post as the bot");
  if (input.channelId && input.userId)
    throw new Error("Give either channelId or userId, not both.");
  if (!input.channelId && !input.userId)
    throw new Error(
      "Choose the Slack channel, or a person's user ID, for this bot message. Use connectionId to choose between Slack workspaces.",
    );
  const target = await resolveSlackBotConnectionForTool({
    db: input.db,
    grant: input.grant,
    sessionId: input.sessionId,
    ...(input.connectionId ? { requestedConnectionId: input.connectionId } : {}),
  });
  let channelId = input.channelId!;
  let text = input.text;
  let recipientName: string | null = null;
  if (input.userId) {
    if (!input.settings) throw new Error("Slack settings are required to message a person");
    // The link is known before Slack is asked anything, so refuse an
    // over-long message without opening the conversation.
    const link = input.threadTimestamp
      ? null
      : slackBotChatLink(input.settings, input.grant.workspaceId, input.sessionId);
    if (link) {
      text = `${text}\n\n${link}`;
      if (text.length > SLACK_BOT_MESSAGE_TEXT_MAX) {
        throw new Error(
          `Shorten the message by ${text.length - SLACK_BOT_MESSAGE_TEXT_MAX} characters to leave room for its link to this chat.`,
        );
      }
    }
    const client = createOpenGeniSlackBotClient(
      {
        db: input.db,
        settings: input.settings,
        ...(input.slackFetch ? { slackFetch: input.slackFetch } : {}),
        ...(input.authorizeProviderRequest
          ? { authorizeProviderRequest: input.authorizeProviderRequest }
          : {}),
      },
      target,
    );
    recipientName = (await client.requireMessageableMember(input.userId)).name;
    channelId = input.userId;
  }
  const message = await prepareBotMessage(input.db, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    sessionId: input.sessionId,
    scheduledTaskId: null,
    connectionId: target.connection.id,
    connectionVersion: target.connection.version,
    homeWorkspaceId: target.connection.workspaceId,
    sharingGeneration: target.sharingGeneration ?? 0,
    channelId,
    threadTimestamp: input.threadTimestamp ?? null,
    text,
  });
  if (input.userId) {
    // The approval card names the person from this row.
    await recordSlackBotDirectMessage(input.db, {
      ...directMessageIdentity(input.grant, input.sessionId, message),
      slackUserName: recipientName,
    });
  }
  return {
    messageId: message.id,
    identity: "organization_bot" as const,
    channelId: message.channelId,
    threadTimestamp: message.threadTimestamp,
    text: message.text,
    sent: false,
  };
}

/** A prepared message saved for one person: its destination is their user id. */
function isPersonTarget(channelId: string) {
  return /^[UW][A-Z0-9]{2,63}$/.test(channelId);
}

/**
 * A bot direct message also holds the person's private requests to their own
 * agents, so a chat reads one only where it came from (a chat started in that
 * direct message) or, for a thread, one it sent there itself. Channels are
 * unchanged. A chat knows a direct message it sent by the person's id, so a
 * thread is also named that way; the returned channel is the Slack
 * conversation to read, which callers never show.
 */
export async function requireReadableSlackBotConversation(input: {
  db: Database;
  grant: AccessGrant;
  sessionId: string | null;
  target: { connection: Pick<ConnectionMetadata, "id" | "workspaceId"> };
  channelId: string;
  threadTimestamp?: string;
}): Promise<string> {
  const person = isPersonTarget(input.channelId);
  if (!person && !input.channelId.startsWith("D")) return input.channelId;
  if (input.sessionId) {
    if (!person) {
      const origin = await getSlackInteractionForSession(input.db, {
        accountId: input.grant.accountId,
        workspaceId: input.grant.workspaceId,
        sessionId: input.sessionId,
      });
      if (
        origin?.connectionId === input.target.connection.id &&
        origin.slackChannelId === input.channelId
      ) {
        return input.channelId;
      }
    }
    if (input.threadTimestamp) {
      const sent = await sessionSlackBotDirectMessageChannel(input.db, {
        accountId: input.grant.accountId,
        workspaceId: input.target.connection.workspaceId,
        connectionId: input.target.connection.id,
        sessionId: input.sessionId,
        slackThreadTs: input.threadTimestamp,
        conversation: person
          ? { slackUserId: input.channelId }
          : { slackChannelId: input.channelId },
      });
      if (sent) return sent;
    }
  }
  throw new Error(
    "This chat can read a direct message only if it started there, or a thread of a direct message it sent.",
  );
}

/**
 * The thread a sent direct message belongs to, for routing replies to this
 * chat: the message's own when it started one, or the thread it replied in
 * when this chat already holds that thread. A reply in someone else's thread
 * claims nothing.
 */
async function sentDirectMessageThread(
  db: Database,
  identity: ReturnType<typeof directMessageIdentity>,
  threadTimestamp: string | null,
  posted: { channelId: string; timestamp: string },
) {
  if (!threadTimestamp) return posted.timestamp;
  const held = await sessionSlackBotDirectMessageChannel(db, {
    ...identity,
    slackThreadTs: threadTimestamp,
    conversation: { slackChannelId: posted.channelId },
  });
  return held ? threadTimestamp : null;
}

async function recordSentDirectMessageThread(
  db: Database,
  identity: ReturnType<typeof directMessageIdentity>,
  threadTimestamp: string | null,
  posted: { channelId: string; timestamp: string },
) {
  const slackThreadTs = await sentDirectMessageThread(db, identity, threadTimestamp, posted);
  if (!slackThreadTs) return;
  await recordSlackBotDirectMessageThread(db, {
    ...identity,
    slackChannelId: posted.channelId,
    slackThreadTs,
  });
}

/** The direct-message row of a prepared message, kept with the bot's connection. */
function directMessageIdentity(
  grant: AccessGrant,
  sessionId: string,
  message: Pick<PreparedBotMessage, "id" | "connectionId" | "homeWorkspaceId" | "channelId">,
) {
  return {
    accountId: grant.accountId,
    workspaceId: message.homeWorkspaceId,
    connectionId: message.connectionId,
    messageId: message.id,
    sessionWorkspaceId: grant.workspaceId,
    sessionId,
    slackUserId: message.channelId,
  };
}

/**
 * The post-ledger operation id of a prepared direct message. It differs from
 * the prepared message id so that a server on the previous release, which
 * looks the ledger up by message id, never finds the completed post and
 * returns its conversation id; that server refuses the person's id instead.
 */
export function slackBotDirectMessageOperationId(messageId: string) {
  return derivedSlackBotOperationId("slack-bot-direct-message", messageId);
}

function derivedSlackBotOperationId(namespace: string, id: string) {
  // Operation ids are UUIDs, which callers may spell in either case.
  const hash = createHash("sha256").update(`opengeni:${namespace}:${id.toLowerCase()}`).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Slack's limit for a message's text, which the prepared-message ledger also enforces. */
const SLACK_BOT_MESSAGE_TEXT_MAX = 40_000;

/** An Opengeni web URL that is safe to put in a Slack message, or null. */
export function safeSlackWebUrl(
  settings: Pick<Settings, "webBaseUrl" | "publicBaseUrl">,
  pathname: string,
): string | null {
  const base = settings.webBaseUrl ?? settings.publicBaseUrl;
  if (!base) return null;
  try {
    const url = new URL(pathname, base);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

/** The line a direct message ends with: a link to the chat that sent it. */
function slackBotChatLink(
  settings: Pick<Settings, "webBaseUrl" | "publicBaseUrl">,
  workspaceId: string,
  sessionId: string,
): string | null {
  const url = safeSlackWebUrl(
    settings,
    `/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}`,
  );
  return url ? `<${url}|Open in Opengeni>` : null;
}

/** The saved server-owned identity, destination, text and sharing generation
 * are immutable. Neither a reconnect nor a revoked/re-enabled share redirects it. */
export async function sendSlackBotPost(input: {
  db: Database;
  settings: Settings;
  grant: AccessGrant;
  sessionId: string | null;
  messageId: string;
  slackFetch?: typeof fetch;
  authorizeProviderRequest?: SlackProviderAuthorization;
}) {
  return { ...(await sendPreparedSlackBotPost(input)), postedAs: SLACK_BOT_POSTED_AS };
}

/**
 * Who a bot send was posted as. A personal Slack send states its own sender
 * the same way, so the two can't be confused when telling someone what was
 * posted.
 */
const SLACK_BOT_POSTED_AS = {
  identity: "opengeni_slack_bot",
  summary:
    "Posted by the Opengeni Slack app's bot, not by any person's Slack account. Slack shows the app, or the agent name it posted under, as the sender.",
} as const;

async function sendPreparedSlackBotPost(input: {
  db: Database;
  settings: Settings;
  grant: AccessGrant;
  sessionId: string | null;
  messageId: string;
  slackFetch?: typeof fetch;
  authorizeProviderRequest?: SlackProviderAuthorization;
}) {
  if (!input.sessionId) throw new Error("Bot posting requires a chat");
  const message = await readPreparedBotMessage(input.db, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    sessionId: input.sessionId,
    id: input.messageId,
  });
  if (!message) throw new Error("This prepared bot message does not exist in this chat");
  if (message.scheduledTaskId) return sendScheduledSlackBotPost(input);
  await authorizeOrdinaryBotPosting(input);
  // A direct message's conversation id stays server-side: the read tools
  // accept direct messages, and that conversation also holds the person's
  // private requests to their agent. Results name the person instead.
  const person = isPersonTarget(message.channelId) ? message.channelId : null;
  const operationId = person ? slackBotDirectMessageOperationId(message.id) : message.id;
  const earlier = await getSlackBotPostOperation(
    input.db,
    message.homeWorkspaceId,
    message.connectionId,
    operationId,
  );
  if (earlier?.status === "completed") {
    const completed = completedPreparedBotPost(message, earlier, operationId);
    if (!person) return completed;
    // Repairs a thread an interrupted send posted but did not record.
    if (earlier.slackChannelId && earlier.slackMessageTimestamp) {
      await recordSentDirectMessageThread(
        input.db,
        directMessageIdentity(input.grant, input.sessionId, message),
        message.threadTimestamp,
        { channelId: earlier.slackChannelId, timestamp: earlier.slackMessageTimestamp },
      );
    }
    return { ...completed, channelId: person };
  }
  if (!input.grant.permissions.includes("connections:read"))
    throw new Error("connections:read is required to post as the bot");
  const target = await resolveSlackBotConnectionForTool({
    db: input.db,
    grant: input.grant,
    sessionId: input.sessionId,
    requestedConnectionId: message.connectionId,
  });
  if (
    message.connectionVersion !== target.connection.version ||
    message.homeWorkspaceId !== target.connection.workspaceId ||
    message.sharingGeneration !== (target.sharingGeneration ?? 0)
  ) {
    throw new Error(
      "Bot access changed after this message was prepared. It was not sent again; an earlier interrupted send may already have posted it.",
    );
  }
  const client = createOpenGeniSlackBotClient(input, target);
  const identity = await client.sessionIdentity(input.grant.workspaceId, input.sessionId);
  if (person) {
    const posted = await client.postMessage({
      operationId,
      userId: person,
      ...(message.threadTimestamp ? { threadTimestamp: message.threadTimestamp } : {}),
      text: message.text,
      ...(identity ? { identity } : {}),
    });
    // A reply in the message's thread goes to this chat.
    await recordSentDirectMessageThread(
      input.db,
      directMessageIdentity(input.grant, input.sessionId, message),
      message.threadTimestamp,
      posted,
    );
    return { ...posted, channelId: person };
  }
  return client.postMessage({
    operationId: message.id,
    channelId: message.channelId,
    ...(message.threadTimestamp ? { threadTimestamp: message.threadTimestamp } : {}),
    text: message.text,
    requireActiveNonSharedChannel: true,
    ...(identity ? { identity } : {}),
  });
}

async function authorizeOrdinaryBotPosting(input: {
  db: Database;
  grant: AccessGrant;
  sessionId: string | null;
}) {
  if (!grantHasAgentAttemptAuthority(input.grant)) return;
  const { sessionId, turnId, attemptId, executionGeneration } = input.grant.metadata ?? {};
  if (
    typeof sessionId !== "string" ||
    sessionId !== input.sessionId ||
    typeof turnId !== "string" ||
    typeof attemptId !== "string" ||
    typeof executionGeneration !== "number" ||
    !Number.isSafeInteger(executionGeneration) ||
    executionGeneration < 1
  )
    throw new Error("Exact live agent attempt required for bot posting");
  await freezeAgentLearningPolicy(input.db, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    actor: { kind: "agent", sessionId, turnId, attemptId, executionGeneration },
  });
}

function completedPreparedBotPost(
  message: Awaited<ReturnType<typeof readPreparedBotMessage>> & {},
  operation: { slackChannelId: string | null; slackMessageTimestamp: string | null },
  operationId = message.id,
) {
  return {
    channelId: operation.slackChannelId,
    timestamp: operation.slackMessageTimestamp,
    threadTimestamp: message.threadTimestamp,
    alreadySent: true,
    receipt: {
      credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
      connectionId: message.connectionId,
      operation: "message.post",
      operationId,
      clientMessageId: operationId,
    },
  };
}

/**
 * Send a message this run prepared, exactly as saved. The destination must
 * still be the task's channel and the bot connection unchanged; otherwise the
 * send is refused rather than redirected.
 */
export async function sendScheduledSlackBotPost(input: {
  db: Database;
  settings: Settings;
  grant: AccessGrant;
  sessionId: string | null;
  messageId: string;
  slackFetch?: typeof fetch;
  authorizeProviderRequest?: SlackProviderAuthorization;
}) {
  if (!input.sessionId) throw new Error("Bot posting requires a chat");
  const saved = await readPreparedBotMessage(input.db, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    sessionId: input.sessionId,
    id: input.messageId,
  });
  if (saved) {
    const earlier = await getSlackBotPostOperation(
      input.db,
      saved.homeWorkspaceId,
      saved.connectionId,
      saved.id,
    );
    if (earlier?.status === "completed") return completedPreparedBotPost(saved, earlier);
  }
  const target = await resolveScheduledSlackBotPostTarget(input);
  const message = await readPreparedBotMessage(input.db, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    sessionId: input.sessionId!,
    id: input.messageId,
  });
  if (!message) {
    throw new Error("This prepared Slack message does not exist in this chat");
  }
  const channelChanged =
    message.channelId !== target.channelId || message.scheduledTaskId !== target.scheduledTaskId;
  const botChanged =
    message.connectionId !== target.connection.id ||
    message.connectionVersion !== target.connection.version ||
    message.homeWorkspaceId !== target.connection.workspaceId ||
    message.sharingGeneration !== (target.sharingGeneration ?? 0);
  const client = createOpenGeniSlackBotClient(
    {
      db: input.db,
      settings: input.settings,
      ...(input.slackFetch ? { slackFetch: input.slackFetch } : {}),
      ...(input.authorizeProviderRequest
        ? { authorizeProviderRequest: input.authorizeProviderRequest }
        : {}),
      authorizeBotMutation: async () => {
        const current = await resolveScheduledSlackBotPostTarget(input);
        if (
          current.channelId !== message.channelId ||
          current.connection.id !== message.connectionId ||
          current.connection.version !== message.connectionVersion ||
          (current.sharingGeneration ?? 0) !== message.sharingGeneration
        )
          throw new Error(
            "The task's bot destination changed before sending; the message was not sent again",
          );
      },
    },
    target,
  );
  const identity = await client.sessionIdentity(input.grant.workspaceId, input.sessionId);
  const post = () =>
    client.postMessage({
      operationId: message.id,
      channelId: message.channelId,
      ...(message.threadTimestamp ? { threadTimestamp: message.threadTimestamp } : {}),
      text: message.text,
      requireActiveNonSharedChannel: true,
      ...(identity ? { identity } : {}),
    });
  if (!channelChanged && !botChanged) return await post();
  // The destination moved after this message was prepared, so it is never sent
  // now. Say truthfully whether an earlier send already reached Slack, so the
  // agent does not post the same content again believing nothing was sent.
  const earlier = await getSlackBotPostOperation(
    input.db,
    message.homeWorkspaceId,
    message.connectionId,
    message.id,
  );
  if (earlier?.status === "completed" && message.connectionId === target.connection.id) {
    // Replays the recorded result from the post ledger; no Slack call is made.
    return await post();
  }
  const reason = channelChanged
    ? "The task's Slack channel changed after this message was prepared"
    : "The Opengeni Slack bot changed after this message was prepared";
  if (earlier?.status === "completed") {
    throw new Error(`${reason}. It had already been posted, so it was not sent again.`);
  }
  if (earlier && earlier.status !== "pending") {
    throw new Error(
      `${reason}. An earlier send was interrupted, so it may already have been posted to the previous channel; it was not sent again.`,
    );
  }
  throw new Error(`${reason}, so it was not sent. Prepare a new message for the current channel.`);
}

/**
 * Check, with the bot's token, that a person's chosen task channel is one the
 * bot is a member of, active, and not shared with another organization.
 */
export async function verifyScheduledTaskSlackChannel(
  deps: { db: Database; settings: Settings; slackFetch?: typeof fetch },
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    connectionId: string;
    channelId: string;
  },
): Promise<void> {
  const client = await createOpenGeniSlackBotInteractionClient(deps, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    connectionId: input.connectionId,
    subjectId: input.subjectId,
  });
  let channel: Awaited<ReturnType<OpenGeniSlackBotClient["verifyChannelAccess"]>>;
  try {
    channel = await client.verifyChannelAccess(input.channelId);
  } catch (error) {
    throw new HTTPException(422, {
      message: `The Opengeni bot cannot post in that Slack channel. Invite it to the channel first. (${safeFailureCode(error)})`,
    });
  }
  if (
    channel.isDirectMessage ||
    channel.isArchived ||
    channel.isShared ||
    channel.isExternallyShared ||
    channel.isOrgShared
  ) {
    throw new HTTPException(422, {
      message:
        "Scheduled posts need an active Slack channel that is not shared with another organization",
    });
  }
}

/** Slack's limit on a post's custom display name. */
const SLACK_BOT_USERNAME_MAX = 80;
/** Slack refuses a post (`invalid_arguments`) whose `icon_url` is longer. */
const SLACK_BOT_ICON_URL_MAX = 255;

export type SlackBotPostIdentity = { username: string; iconUrl?: string };

export class OpenGeniSlackBotClient {
  private readonly resolveCredential: ReturnType<typeof buildConnectionTokenResolver>;
  private readonly rateLimit: ReturnType<typeof buildSlackApiRateLimiter>;

  constructor(
    private readonly db: Database,
    private readonly settings: Settings,
    private readonly connection: ConnectionMetadata,
    private readonly metadata: OpenGeniSlackBotConnectionMetadata,
    private readonly context: SlackBotContext,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly authorizeProviderRequest?: SlackProviderAuthorization,
    private readonly authorizeBotAccess?: (method: string) => Promise<boolean | void>,
  ) {
    this.resolveCredential = buildConnectionTokenResolver(db, settings);
    this.rateLimit = buildSlackApiRateLimiter(db, settings);
  }

  private historyPageLimit(approvedLimit: number): number {
    return this.settings.slackAccessMode === "full" ? approvedLimit : 15;
  }

  private postReconciliationPageLimit(): number {
    // Ambiguous writes stay unknown when the one bounded pilot page cannot
    // prove the provider identity. Never crawl or resend an unknown message.
    return this.settings.slackAccessMode === "full" ? MAX_SLACK_POST_RECONCILIATION_PAGES : 1;
  }

  async listChannels(input: { limit?: number; cursor?: string } = {}) {
    return await this.withAudit("channels.list", async (headers) => {
      const payload = await this.call(headers, "conversations.list", {
        types: "public_channel,private_channel",
        exclude_archived: "true",
        limit: String(boundedInt(input.limit, MAX_CHANNEL_PAGE, 100)),
        ...(input.cursor ? { cursor: input.cursor } : {}),
      });
      return {
        channels: slackArray(payload.channels)
          .map(projectChannel)
          .filter((channel): channel is NonNullable<typeof channel> => channel !== null),
        nextCursor: responseCursor(payload),
      };
    });
  }

  async verifyChannelAccess(channelId: string) {
    const headers = await this.headersFor("channel_history.read");
    return await this.requireMemberChannel(headers, channelId);
  }

  /** Server-only upload preparation; the temporary URL never enters a tool result. */
  async allocateFileUpload(input: {
    channelId: string;
    privateRecipientSlackUserId?: string;
    filename: string;
    sizeBytes: number;
  }) {
    this.requireFileUploadScope();
    return this.withAudit("file.upload", async (authority) => {
      await this.requireActiveNonSharedMemberChannel(
        authority,
        input.channelId,
        input.privateRecipientSlackUserId,
      );
      const payload = await this.call(authority, "files.getUploadURLExternal", {
        filename: input.filename,
        length: String(input.sizeBytes),
      });
      const fileId = slackString(payload.file_id);
      const uploadUrl = slackString(payload.upload_url);
      if (!fileId || !/^F[A-Z0-9]{1,63}$/.test(fileId) || !uploadUrl) {
        throw new SlackBotProviderError("invalid_upload_response");
      }
      return { fileId, uploadUrl: slackFileUploadUrl(uploadUrl) };
    });
  }

  async transferFileUpload(input: {
    channelId: string;
    privateRecipientSlackUserId?: string;
    uploadUrl: URL;
    bytes: Uint8Array;
  }) {
    this.requireFileUploadScope();
    const uploadUrl = slackFileUploadUrl(input.uploadUrl.toString());
    return this.withAudit("file.upload", async (authority) => {
      await this.requireActiveNonSharedMemberChannel(
        authority,
        input.channelId,
        input.privateRecipientSlackUserId,
      );
      // Reauthorize this exact destination and live attempt immediately before
      // I/O, but do NOT forward the bot token to Slack's temporary upload URL.
      await this.headersForDestination("file.upload", uploadUrl.toString());
      let response: Response;
      try {
        response = await this.fetchImpl(uploadUrl, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: Buffer.from(input.bytes),
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
      } catch {
        throw new SlackBotProviderError("upload_transport_error");
      }
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) {
        throw new SlackBotProviderError(
          `upload_http_${response.status}`,
          slackRetryAfterMs(response),
        );
      }
      return { uploaded: true };
    });
  }

  async completeFileUpload(input: {
    channelId: string;
    privateRecipientSlackUserId?: string;
    threadTimestamp: string;
    fileId: string;
    title: string;
  }) {
    this.requireFileUploadScope();
    return this.withAudit("file.upload", async (authority) => {
      await this.requireActiveNonSharedMemberChannel(
        authority,
        input.channelId,
        input.privateRecipientSlackUserId,
      );
      const payload = await this.call(authority, "files.completeUploadExternal", {
        files: JSON.stringify([{ id: input.fileId, title: input.title }]),
        channel_id: input.channelId,
        thread_ts: input.threadTimestamp,
      });
      if (
        !Array.isArray(payload.files) ||
        !payload.files.some((file) => slackRecord(file)?.id === input.fileId)
      ) {
        throw new SlackBotProviderError("invalid_upload_completion_response");
      }
      return { fileId: input.fileId };
    });
  }

  async reconcileFileUpload(input: {
    channelId: string;
    privateRecipientSlackUserId?: string;
    threadTimestamp: string;
    fileId: string;
  }) {
    this.requireFileUploadScope();
    return this.withAudit("file.upload", async (authority) => {
      await this.requireActiveNonSharedMemberChannel(
        authority,
        input.channelId,
        input.privateRecipientSlackUserId,
      );
      let payload: SlackPayload;
      try {
        payload = await this.call(authority, "files.info", { file: input.fileId });
      } catch (error) {
        if (error instanceof SlackBotProviderError && error.code === "file_not_found")
          return { shared: false };
        throw error;
      }
      return {
        shared: slackFileSharedToThread(payload.file, {
          ...input,
          botUserId: this.metadata.botUserId,
        }),
      };
    });
  }

  private requireFileUploadScope() {
    if (!hasOpenGeniSlackFileUploadScope(this.connection.grantedScopes)) {
      throw new SlackBotProviderError("slack_bot_file_upload_scope_missing");
    }
  }

  /**
   * Replace one Slack user's private App Home view. `views.publish` is a
   * naturally convergent replace operation: Slack event retries may safely
   * repeat the exact bounded view without creating duplicate provider state.
   */
  async publishHomeView(input: { userId: string; blocks: SlackHomeBlock[]; hash?: string | null }) {
    const userId = requiredSlackString(input.userId, "user_id");
    const blocks = validateSlackHomeBlocks(input.blocks);
    const hash = input.hash ? requiredSlackString(input.hash, "hash") : null;
    return await this.withAudit("home.publish", async (headers) => {
      const payload = await this.call(headers, "views.publish", {
        user_id: userId,
        view: JSON.stringify({ type: "home", blocks }),
        ...(hash ? { hash } : {}),
      });
      return {
        viewId: requiredSlackString(slackRecord(payload.view)?.id, "view.id"),
      };
    });
  }

  /**
   * Open a modal for the person whose click or command carried `triggerId`.
   * Slack accepts a trigger once, within three seconds, so this is never
   * retried; the caller falls back to a plain reply.
   */
  async openView(input: { triggerId: string; view: Record<string, unknown> }) {
    const triggerId = requiredSlackString(input.triggerId, "trigger_id");
    const view = JSON.stringify(input.view);
    if (Buffer.byteLength(view, "utf8") > 48 * 1024) {
      throw new RangeError("Slack modal exceeds the supported byte size");
    }
    return await this.withAudit("view.open", async (headers) => {
      const payload = await this.call(headers, "views.open", { trigger_id: triggerId, view });
      return { viewId: requiredSlackString(slackRecord(payload.view)?.id, "view.id") };
    });
  }

  /** The channel id of the bot's direct message with one person. */
  async openDirectMessage(userId: string) {
    const user = requiredSlackString(userId, "user_id");
    return await this.withAudit("dm.open", (headers) => this.openConversationWith(headers, user));
  }

  private async openConversationWith(headers: SlackCallAuthority, user: string) {
    const opened = await this.call(headers, "conversations.open", { users: user });
    return { channelId: requiredSlackString(slackRecord(opened.channel)?.id, "channel.id") };
  }

  /**
   * Check a person an agent writes to. Only people in this Slack workspace:
   * apps, bots, deactivated people and people from other organizations
   * (Slack Connect) are refused, before any conversation is opened.
   */
  async requireMessageableMember(userId: string) {
    const user = requiredSlackString(userId, "user_id");
    return await this.withAudit("users.list", async (headers) => {
      const payload = await this.call(headers, "users.info", { user });
      const record = slackRecord(payload.user);
      const member = projectSlackTaskPolicyUser(payload.user, this.metadata.slackTeamId);
      if (!record || !member || member.id !== user) {
        throw new SlackBotProviderError("user_not_found");
      }
      if (record.is_bot === true || record.is_app_user === true || user === "USLACKBOT") {
        throw new Error(`${user} is an app or bot in Slack; the bot only messages people.`);
      }
      if (record.deleted === true) {
        throw new Error(`${user} is deactivated in Slack.`);
      }
      // Enterprise Grid names a person's home workspace in team_id and every
      // workspace they belong to in enterprise_user.teams.
      const enterpriseTeams = slackRecord(record.enterprise_user)?.teams;
      const gridMember =
        record.is_external !== true &&
        Array.isArray(enterpriseTeams) &&
        enterpriseTeams.includes(this.metadata.slackTeamId);
      // Unknown counts as outside: Slack names the team of every person it returns.
      if ((member.isExternal !== false && !gridMember) || record.is_stranger === true) {
        throw new Error(
          `${user} is not a member of this Slack workspace (for example a Slack Connect user); the bot only messages its own members.`,
        );
      }
      const profile = slackRecord(record.profile);
      return {
        userId: user,
        // Shown on the send approval card.
        name:
          boundedSlackString(profile?.real_name, 256) ||
          boundedSlackString(profile?.display_name, 256) ||
          boundedSlackString(record.name, 256) ||
          null,
      };
    });
  }

  async slackTaskPolicyFacts(channelId: string, userId: string) {
    return await this.withAudit("channel_history.read", async (headers) => {
      const conversation = await this.requireMemberChannel(headers, channelId);
      const governed =
        conversation.isShared ||
        conversation.isExternallyShared ||
        conversation.isOrgShared ||
        conversation.isPendingExternallyShared ||
        conversation.isMpim;
      if (!governed) return { conversation, initiator: null };
      const payload = await this.call(headers, "users.info", { user: userId });
      const initiator = projectSlackTaskPolicyUser(payload.user, this.metadata.slackTeamId);
      if (!initiator || initiator.id !== userId) {
        throw new SlackBotProviderError("slack_task_initiator_unavailable");
      }
      return { conversation, initiator };
    });
  }

  /**
   * Live facts for someone asking an open Slack agent: the conversation, and
   * who they are in Slack from `users.info` (always read, unlike the task
   * policy). Guest and external facts are null when Slack did not say, so a
   * caller can fail closed.
   */
  async slackOpenAgentAskerFacts(channelId: string, userId: string) {
    return await this.withAudit("channel_history.read", async (headers) => {
      const conversation = await this.requireMemberChannel(headers, channelId);
      const payload = await this.call(headers, "users.info", { user: userId });
      const user = slackRecord(payload.user);
      const asker = projectSlackTaskPolicyUser(payload.user, this.metadata.slackTeamId);
      if (!asker || asker.id !== userId) {
        throw new SlackBotProviderError("slack_task_initiator_unavailable");
      }
      return {
        conversation,
        asker: {
          ...asker,
          isBot: user?.is_bot === true || user?.is_app_user === true,
          deleted: user?.deleted === true,
          isStranger: user?.is_stranger === true,
        },
      };
    });
  }

  /**
   * One Slack person's profile facts for update messages: time zone, and
   * whether they are deactivated, a guest, external or an app. On the app's
   * own user, `apiAppId` names the installed Slack app.
   */
  async userProfileFacts(userId: string) {
    return await this.withAudit("users.list", async (headers) => {
      const payload = await this.call(headers, "users.info", { user: userId });
      const user = slackRecord(payload.user);
      const policy = projectSlackTaskPolicyUser(payload.user, this.metadata.slackTeamId);
      if (!user || !policy || policy.id !== userId) {
        throw new SlackBotProviderError("user_not_found");
      }
      const tzOffset = user.tz_offset;
      return {
        id: policy.id,
        tz: nullableBoundedSlackString(user.tz, 128),
        tzOffset:
          typeof tzOffset === "number" && Number.isInteger(tzOffset) && Math.abs(tzOffset) <= 86_400
            ? tzOffset
            : null,
        deleted: user.deleted === true,
        isBot: user.is_bot === true || user.id === "USLACKBOT",
        // Unknown counts as excluded: update messages only go to people
        // Slack says are full members of this team.
        isGuest: policy.isGuest !== false,
        isExternal: policy.isExternal !== false || user.is_stranger === true,
        apiAppId: nullableBoundedSlackString(slackRecord(user.profile)?.api_app_id, 64),
      };
    });
  }

  /**
   * Names for people a message mentions, so the request reads "@Sam" rather
   * than "<@U0123>": the Slack display name, else the real name, else the
   * username. Best effort: someone Slack doesn't return is left out.
   */
  async userDisplayNames(userIds: readonly string[]) {
    return await this.withAudit("users.list", async (headers) => {
      const looked = await Promise.all(
        userIds.map(async (userId) => {
          try {
            const payload = await this.call(headers, "users.info", { user: userId });
            const user = projectUser(payload.user);
            const name = user?.displayName || user?.realName || user?.name;
            return user?.id === userId && name ? { id: userId, name } : null;
          } catch {
            // Shown as written.
            return null;
          }
        }),
      );
      return { names: looked.filter((entry) => entry !== null) };
    });
  }

  /**
   * How a Slack account is named when someone confirms linking it to
   * themselves: "@Kari (Kari Nordmann, kari.n) in Acme Slack". Display and
   * real names are chosen by their owner, so the username, unique in this
   * Slack workspace, is included too. Null when Slack doesn't return the user.
   */
  async userLinkLabel(userId: string) {
    return await this.withAudit("users.list", async (headers) => {
      const payload = await this.call(headers, "users.info", { user: userId });
      const user = projectUser(payload.user);
      const primary = user?.id === userId && (user.displayName || user.realName || user.name);
      if (!user || !primary) return { label: null };
      const others = [...new Set([user.realName, user.name])].filter(
        (name) => name && name !== primary,
      );
      const label = `@${primary}${others.length > 0 ? ` (${others.join(", ")})` : ""} in ${
        this.metadata.slackTeamName
      } Slack`;
      return { label: label.slice(0, 256) };
    });
  }

  async channelHistory(input: {
    channelId: string;
    limit?: number;
    cursor?: string;
    latest?: string;
    inclusive?: boolean;
    authorizeRead?: () => Promise<void>;
  }) {
    return await this.withAudit("channel_history.read", async (headers) => {
      const info = await this.requireMemberChannel(headers, input.channelId);
      await input.authorizeRead?.();
      const payload = await this.call(headers, "conversations.history", {
        channel: input.channelId,
        limit: String(
          boundedInt(
            input.limit,
            this.historyPageLimit(MAX_HISTORY_PAGE),
            this.historyPageLimit(50),
          ),
        ),
        ...(input.cursor ? { cursor: input.cursor } : {}),
        ...(input.latest ? { latest: input.latest } : {}),
        ...(input.latest && input.inclusive ? { inclusive: "true" } : {}),
      });
      return {
        channel: info,
        messages: slackArray(payload.messages).map(projectMessage),
        nextCursor: responseCursor(payload),
      };
    });
  }

  async threadReplies(input: {
    channelId: string;
    threadTimestamp: string;
    limit?: number;
    cursor?: string;
    oldest?: string;
    latest?: string;
    inclusive?: boolean;
    authorizeRead?: () => Promise<void>;
  }) {
    return await this.withAudit("thread_replies.read", async (headers) => {
      const info = await this.requireMemberChannel(headers, input.channelId);
      await input.authorizeRead?.();
      const payload = await this.call(headers, "conversations.replies", {
        channel: input.channelId,
        ts: input.threadTimestamp,
        limit: String(
          boundedInt(
            input.limit,
            this.historyPageLimit(MAX_THREAD_PAGE),
            this.historyPageLimit(50),
          ),
        ),
        ...(input.cursor ? { cursor: input.cursor } : {}),
        ...(input.oldest ? { oldest: input.oldest } : {}),
        ...(input.latest ? { latest: input.latest } : {}),
        ...((input.oldest || input.latest) && input.inclusive ? { inclusive: "true" } : {}),
      });
      return {
        channel: info,
        threadTimestamp: input.threadTimestamp,
        messages: slackArray(payload.messages).map(projectMessage),
        nextCursor: responseCursor(payload),
      };
    });
  }

  async reactionMessageContext(input: {
    channelId: string;
    messageTimestamp: string;
    checkpoint: unknown | null;
    checkpointBinding: SlackReactionContextCheckpointBinding;
  }) {
    return await this.withAudit("thread_replies.read", async (headers) => {
      const checkpointKey = environmentsEncryptionKeyBytes(this.settings);
      if (!checkpointKey) throw new Error("connection encryption is not configured");
      assertSlackReactionCheckpointBinding(
        input.checkpointBinding,
        this.context,
        this.connection.id,
        this.metadata.slackTeamId,
        input.channelId,
        input.messageTimestamp,
      );
      // Validate historical inbox checkpoints, but never use retained context as
      // current provider truth or continue the old full-thread scan.
      if (input.checkpoint) {
        parseSlackReactionContextCheckpoint(
          input.checkpoint,
          input.checkpointBinding,
          checkpointKey,
        );
      }
      const info = await this.requireMemberChannel(headers, input.channelId);
      if (info.isShared || info.isExternallyShared || info.isOrgShared) {
        throw new SlackBotProviderError("slack_connect_unsupported");
      }
      if (!hasOpenGeniSlackReactionScope(this.connection.grantedScopes)) {
        throw new SlackBotProviderError("slack_bot_reaction_scope_missing");
      }
      // This method is used only for a validated reaction summon. reactions.get
      // supplies that exact reacted message even when it is far into a thread;
      // it is not an alternate transport for arbitrary conversation history.
      const reacted = await this.call(headers, "reactions.get", {
        channel: input.channelId,
        timestamp: input.messageTimestamp,
        full: "true",
      });
      if (reacted.type !== "message" || reacted.channel !== input.channelId) {
        throw new SlackBotProviderError("message_not_found");
      }
      const reactedMessage = projectMessage(reacted.message);
      if (reactedMessage.timestamp !== input.messageTimestamp) {
        throw new SlackBotProviderError("message_not_found");
      }
      const threadTimestamp = reactedMessage.threadTimestamp || reactedMessage.timestamp;
      let messages = [reactedMessage];
      let nextCursor: string | null = null;
      let contextUnavailable = false;
      try {
        const payload = await this.call(headers, "conversations.replies", {
          channel: input.channelId,
          ts: threadTimestamp,
          latest: reactedMessage.timestamp,
          inclusive: "true",
          limit: String(MAX_REACTION_CONTEXT_MESSAGES),
        });
        const pageMessages = slackArray(payload.messages)
          .map(projectMessage)
          .filter((message) => message.timestamp.length > 0);
        // Fresh exact message content wins over any duplicate context entry.
        messages = [
          ...pageMessages.filter((message) => message.timestamp !== reactedMessage.timestamp),
          reactedMessage,
        ];
        nextCursor = responseCursor(payload);
      } catch (error) {
        if (!slackHistoryRateLimited(error)) throw error;
        contextUnavailable = true;
      }
      const boundedMessages = selectSlackReactionContextMessages(
        messages,
        reactedMessage.timestamp,
      );
      return {
        channel: info,
        threadTimestamp,
        reactedMessage,
        messages: boundedMessages,
        truncated:
          contextUnavailable || nextCursor !== null || messages.length > boundedMessages.length,
        ...(contextUnavailable ? { contextUnavailable: true } : {}),
      };
    });
  }

  /**
   * Re-fetch and authorize the exact reacted-message files before any byte or
   * workspace-storage mutation. The returned private URLs are process-local
   * capabilities only and must never be persisted, logged, or projected into
   * session input.
   */
  async prepareReactionImageDownloads(input: {
    channelId: string;
    files: readonly { id: string; name: string; title: string }[];
    authorizeSharedRead?: () => Promise<void>;
  }): Promise<PreparedSlackReactionImage[]> {
    const result = await this.withAudit("file.content.read", async (headers) => {
      if (input.authorizeSharedRead) {
        const channel = await this.requireMemberChannel(headers, input.channelId);
        await authorizeSlackSharedImageRead(channel, input.authorizeSharedRead);
      } else {
        await this.requireActiveNonSharedMemberChannel(headers, input.channelId);
      }
      const prepared: PreparedSlackReactionImage[] = [];
      for (const candidate of input.files) {
        await input.authorizeSharedRead?.();
        const payload = await this.call(headers, "files.info", { file: candidate.id });
        const fileRecord = slackRecord(payload.file);
        const file = projectFile(fileRecord);
        if (!fileRecord || !file || file.id !== candidate.id) {
          throw new SlackBotProviderError("file_not_found");
        }
        if (!fileIsSharedToChannel(fileRecord, input.channelId)) {
          throw new SlackBotProviderError("file_not_shared_to_channel");
        }
        let downloadUrl: URL | null = null;
        try {
          downloadUrl = privateSlackFileUrl(fileRecord);
        } catch {
          // A malformed provider URL is a per-file omission, not permission to
          // send a credential to a different destination.
        }
        prepared.push(
          Object.freeze({
            fileId: file.id,
            filename: file.name || file.title || candidate.name || candidate.title || file.id,
            declaredMimeType: normalizedContentType(file.mimetype),
            declaredSizeBytes: file.size,
            downloadUrl,
          }),
        );
      }
      return { files: prepared };
    });
    return result.files;
  }

  /** Download and fully validate one previously authorized Slack image. */
  async downloadReactionImage(
    input: PreparedSlackReactionImage,
    authorizeSharedRead?: () => Promise<void>,
  ): Promise<DownloadedSlackReactionImage> {
    return await this.withAudit("file.content.read", async () => {
      if (!SLACK_REACTION_IMAGE_MIME_TYPES.has(input.declaredMimeType)) {
        throw new SlackBotProviderError("unsupported_file_type");
      }
      if (!input.downloadUrl) throw new SlackBotProviderError("file_content_unavailable");
      if (
        input.declaredSizeBytes !== null &&
        (input.declaredSizeBytes < 1 || input.declaredSizeBytes > SLACK_REACTION_IMAGE_MAX_BYTES)
      ) {
        throw new SlackBotProviderError("invalid_file_size");
      }
      const response = await this.fetchPrivateFile(
        input.downloadUrl,
        "file.content.read",
        authorizeSharedRead,
      );
      const responseContentType = normalizedContentType(response.headers.get("content-type"));
      if (!SLACK_REACTION_IMAGE_MIME_TYPES.has(responseContentType)) {
        await response.body?.cancel().catch(() => undefined);
        throw new SlackBotProviderError("unsupported_file_type");
      }
      let bytes: Uint8Array;
      try {
        bytes = await readResponseBodyBounded(
          response,
          SLACK_REACTION_IMAGE_MAX_BYTES,
          "Slack image content",
        );
      } catch {
        throw new SlackBotProviderError("invalid_file_content");
      }
      const sniffed = sniffSlackReactionImageMime(bytes);
      if (!sniffed) throw new SlackBotProviderError("invalid_file_content");
      if (input.declaredMimeType !== sniffed || responseContentType !== sniffed) {
        throw new SlackBotProviderError("file_content_type_mismatch");
      }
      if (input.declaredSizeBytes !== null && input.declaredSizeBytes !== bytes.byteLength) {
        throw new SlackBotProviderError("file_size_mismatch");
      }
      return Object.freeze({
        fileId: input.fileId,
        filename: input.filename,
        contentType: sniffed,
        bytes,
      });
    });
  }

  async listUsers(input: { limit?: number; cursor?: string } = {}) {
    return await this.withAudit("users.list", async (headers) => {
      const payload = await this.call(headers, "users.list", {
        limit: String(boundedInt(input.limit, MAX_USER_PAGE, 100)),
        ...(input.cursor ? { cursor: input.cursor } : {}),
      });
      return {
        users: slackArray(payload.members)
          .map(projectUser)
          .filter((user): user is NonNullable<typeof user> => user !== null),
        nextCursor: responseCursor(payload),
      };
    });
  }

  /**
   * Public search in a trusted Slack interaction through Real-time Search
   * (`assistant.search.context`) under the bot identity. Unlisted deployments
   * cannot use this API; approved deployments also need Slack's action token.
   *
   * The bot never carries private-search authority: `channel_types` is pinned
   * to `public_channel` server-side regardless of caller input, so private
   * channels, DMs, and MPIMs remain reachable only through a member's personal
   * hosted-MCP grant. An install predating the search scopes fails closed with
   * a reinstall hint instead of leaking Slack's `missing_scope` error.
   */
  async searchContext(input: {
    query: string;
    /** Server-owned Slack interaction token, never an agent tool argument. */
    actionToken?: string;
    contentTypes?: readonly ("messages" | "files" | "channels")[];
    includeBots?: boolean;
    /** UNIX seconds bounds on message timestamps. */
    before?: number;
    after?: number;
    sort?: "score" | "timestamp";
    sortDir?: "asc" | "desc";
    cursor?: string;
    limit?: number;
  }) {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query || query.length > MAX_SEARCH_QUERY_CHARS) {
      throw new SlackBotProviderError("invalid_query");
    }
    const contentTypes = input.contentTypes?.length
      ? [...new Set(input.contentTypes)]
      : ["messages"];
    return await this.withAudit("search.context", async (headers) => {
      if (this.settings.slackAccessMode !== "full") {
        throw new SlackBotProviderError("slack_bot_search_unavailable");
      }
      if (!input.actionToken) {
        throw new SlackBotProviderError("slack_bot_search_action_required");
      }
      // Inside the audit boundary so a fail-closed denial on a legacy install
      // leaves the same `failed` evidence as a provider rejection.
      if (!hasOpenGeniSlackBotSearchScopes(this.connection.grantedScopes)) {
        throw new SlackBotProviderError("slack_bot_search_scopes_missing");
      }
      const payload = await this.call(headers, "assistant.search.context", {
        query,
        action_token: input.actionToken,
        channel_types: "public_channel",
        content_types: contentTypes.join(","),
        ...(input.includeBots ? { include_bots: "true" } : {}),
        ...(input.before !== undefined ? { before: String(Math.trunc(input.before)) } : {}),
        ...(input.after !== undefined ? { after: String(Math.trunc(input.after)) } : {}),
        ...(input.sort ? { sort: input.sort } : {}),
        ...(input.sortDir ? { sort_dir: input.sortDir } : {}),
        ...(input.cursor ? { cursor: input.cursor } : {}),
        limit: String(boundedInt(input.limit, MAX_SEARCH_PAGE, MAX_SEARCH_PAGE)),
      });
      const results = slackRecord(payload.results);
      return {
        messages: slackArray(results?.messages)
          .map(projectSearchMessage)
          .filter((message): message is NonNullable<typeof message> => message !== null),
        files: slackArray(results?.files)
          .map(projectSearchFile)
          .filter((file): file is NonNullable<typeof file> => file !== null),
        channels: slackArray(results?.channels)
          .map(projectSearchChannel)
          .filter((channel): channel is NonNullable<typeof channel> => channel !== null),
        nextCursor: responseCursor(payload),
      };
    });
  }

  async listFiles(input: { channelId: string; limit?: number; cursor?: string }) {
    return await this.withAudit("files.list", async (headers) => {
      const requestedPage = this.fileListPage(input);
      const info = await this.requireMemberChannel(headers, input.channelId);
      const payload = await this.call(headers, "files.list", {
        channel: input.channelId,
        count: String(requestedPage.count),
        page: String(requestedPage.page),
      });
      const files = slackArray(payload.files)
        .map(projectFile)
        .filter((file): file is NonNullable<typeof file> => file !== null);
      const nextPage = nextSlackFilesListPage(payload, requestedPage, files.length);
      return {
        channel: info,
        files,
        nextCursor:
          nextPage === null
            ? null
            : this.fileListCursor({
                channelId: input.channelId,
                count: requestedPage.count,
                page: nextPage,
              }),
      };
    });
  }

  async fileInfo(input: { channelId: string; fileId: string; parentFileId?: string }) {
    return await this.withAudit("file.info", async (headers) => {
      const info = await this.requireMemberChannel(headers, input.channelId);
      const { file } = await this.requireFileForChannel(headers, "file.info", input);
      return { channel: info, file };
    });
  }

  async fileContent(input: {
    channelId: string;
    fileId: string;
    parentFileId?: string;
    offset?: number;
  }) {
    return await this.withAudit("file.content.read", async (headers) => {
      const info = await this.requireMemberChannel(headers, input.channelId);
      const { fileRecord, file, parentFileRecord } = await this.requireFileForChannel(
        headers,
        "file.content.read",
        input,
      );
      if (SLACK_REACTION_IMAGE_MIME_TYPES.has(normalizedContentType(file.mimetype))) {
        if (input.offset !== undefined && input.offset !== 0) {
          throw new SlackBotProviderError("invalid_file_offset");
        }
        // A context file is read only on explicit request. Keep the same
        // non-shared channel boundary and byte validation as invocation images.
        await this.requireActiveNonSharedMemberChannel(headers, input.channelId);
        if (!fileIsSharedToChannel(fileRecord, input.channelId)) {
          throw new SlackBotProviderError("file_not_shared_to_channel");
        }
        if (file.size !== null && (file.size < 1 || file.size > SLACK_REACTION_IMAGE_MAX_BYTES)) {
          throw new SlackBotProviderError("invalid_file_size");
        }
        if (file.size !== null && file.size > SLACK_MCP_IMAGE_MAX_BYTES) {
          throw new SlackBotProviderError("image_result_too_large");
        }
        const image = await this.downloadReactionImage({
          fileId: file.id,
          filename: file.name || file.title || file.id,
          declaredMimeType: normalizedContentType(file.mimetype),
          declaredSizeBytes: file.size,
          downloadUrl: privateSlackFileUrl(fileRecord),
        });
        if (image.bytes.byteLength > SLACK_MCP_IMAGE_MAX_BYTES) {
          throw new SlackBotProviderError("image_result_too_large");
        }
        await validateSlackMcpImage(image.bytes);
        return { channel: info, file, image };
      }
      const embeddedTranscript = embeddedHuddleTranscription(fileRecord, parentFileRecord);
      const { contentType, content } =
        embeddedTranscript ?? (await this.readPrivateFileText(fileRecord, "file.content.read"));
      const offset =
        typeof input.offset === "number" && Number.isInteger(input.offset) && input.offset >= 0
          ? input.offset
          : 0;
      if (offset > content.length) {
        throw new SlackBotProviderError("invalid_file_offset");
      }
      const page = content.slice(offset, offset + SLACK_FILE_CONTENT_PAGE_CHARS);
      const nextOffset = offset + page.length < content.length ? offset + page.length : null;
      return {
        channel: info,
        file,
        contentType,
        offset,
        content: page,
        nextOffset,
        truncated: nextOffset !== null,
      };
    });
  }

  /**
   * How a bot chat signs its posts: its name and avatar instead of the app's.
   * Only a chat with an avatar is a bot here, and only when this Slack app was
   * granted `chat:write.customize`; otherwise posts stay the app's. Slack still
   * labels every such post as an app message.
   */
  async sessionIdentity(
    workspaceId: string,
    sessionId: string | null | undefined,
  ): Promise<SlackBotPostIdentity | undefined> {
    if (!sessionId || !hasOpenGeniSlackBotIdentityScope(this.connection.grantedScopes)) {
      return undefined;
    }
    // A Slack agent's chat posts as the agent, whatever the chat is titled.
    // Once the agent is deleted its chats post as the app.
    const slackAgent = await getSlackAgentForSession(this.db, { workspaceId, sessionId }).catch(
      () => null,
    );
    if (slackAgent?.agentChat) {
      if (!slackAgent.agent) return undefined;
      return this.postIdentity(slackAgent.agent.targetWorkspaceId, {
        title: slackAgent.agent.name,
        avatar: slackAgent.agent.avatar,
      });
    }
    const bot = await getSessionBotIdentity(this.db, workspaceId, sessionId).catch(() => null);
    if (!bot?.avatar || !bot.title) return undefined;
    return this.postIdentity(workspaceId, { title: bot.title, avatar: bot.avatar });
  }

  /** How posts are signed with a given name and avatar. Requires the identity scope. */
  postIdentity(
    workspaceId: string,
    bot: { title: string; avatar: Parameters<typeof sessionAvatarImageUrl>[2]["avatar"] },
  ): SlackBotPostIdentity {
    const username = [...bot.title.replace(/\s+/gu, " ")].slice(0, SLACK_BOT_USERNAME_MAX).join("");
    const secret = this.settings.slackSigningSecret;
    const base = this.settings.publicBaseUrl;
    return {
      username,
      ...(secret && base
        ? { iconUrl: sessionAvatarImageUrl(base, secret, { workspaceId, avatar: bot.avatar }) }
        : {}),
    };
  }

  /**
   * Internal server-owned delivery only. Generic model-facing MCP callers do
   * not have a trustworthy durable logical-delivery identity and must never
   * reach this method with a caller-generated operation ID.
   */
  async postMessage(input: {
    operationId: string;
    channelId?: string;
    userId?: string;
    threadTimestamp?: string;
    text: string;
    blocks?: SlackMessageBlock[];
    requireActiveNonSharedChannel?: boolean;
    /** A bot chat's own name and picture, from {@link sessionIdentity}. */
    identity?: SlackBotPostIdentity;
  }) {
    const operation = "message.post" as const;
    const claimHolderId = crypto.randomUUID();
    let claimAcquired = false;
    let providerCallStarted = false;
    let outcomeUnknown = false;
    try {
      const headers = await this.headersFor(operation);
      let channelId = input.channelId;
      if (input.userId) {
        channelId = (await this.openConversationWith(headers, input.userId)).channelId;
      } else if (channelId && !input.requireActiveNonSharedChannel) {
        await this.requireMemberChannel(headers, channelId);
      }
      if (!channelId) {
        throw new Error("exactly one of channelId or userId is required");
      }
      const targetKind = input.userId ? "user" : "channel";
      const targetId = input.userId ?? input.channelId!;
      const blocks = validateSlackMessageBlocks(input.blocks);
      const wireBlocks = slackMessageWireBlocks(blocks);
      const requestDigest = this.postRequestDigest({
        operationId: input.operationId,
        targetKind,
        targetId,
        ...(input.threadTimestamp ? { threadTimestamp: input.threadTimestamp } : {}),
        text: input.text,
        ...(blocks ? { blocks } : {}),
      });
      const claim = await claimSlackBotPostOperation(this.db, {
        accountId: this.context.accountId,
        workspaceId: this.context.workspaceId,
        connectionId: this.connection.id,
        operationId: input.operationId,
        targetKind,
        targetId,
        requestDigest,
        claimHolderId,
        claimLeaseMs: SLACK_POST_CLAIM_LEASE_MS,
      });
      if (claim.kind === "connection_not_found") {
        throw new Error("Opengeni Slack bot connection no longer exists");
      }
      if (claim.kind === "conflict") {
        throw new SlackBotOperationConflictError("post");
      }
      if (claim.kind === "in_progress") {
        throw new Error("Slack post operation is already in progress; retry the same operationId");
      }
      if (claim.kind === "completed") {
        return this.completedPostResult(claim.operation, input.operationId, input.threadTimestamp);
      }
      claimAcquired = true;
      outcomeUnknown = claim.kind === "reconcile";
      if (claim.kind === "reconcile") {
        const reconciled = await this.reconcilePostMessage({
          operationId: input.operationId,
          channelId,
          ...(input.threadTimestamp ? { threadTimestamp: input.threadTimestamp } : {}),
          text: input.text,
        });
        const completed = await completeSlackBotPostOperation(this.db, {
          accountId: this.context.accountId,
          workspaceId: this.context.workspaceId,
          connectionId: this.connection.id,
          operationId: input.operationId,
          claimHolderId,
          slackChannelId: channelId,
          slackMessageTimestamp: reconciled.timestamp,
          subjectId: this.context.subjectId,
          auditMetadata: this.auditMetadata(operation, "succeeded", undefined, input.operationId),
        });
        if (completed.kind !== "completed") {
          throw new Error("Slack post reconciliation lost its durable operation claim");
        }
        claimAcquired = false;
        return this.completedPostResult(
          completed.operation,
          input.operationId,
          input.threadTimestamp,
        );
      }
      if (input.requireActiveNonSharedChannel) {
        if (input.userId || !input.channelId) {
          throw new Error("active non-shared channel validation requires channelId");
        }
        await this.requireActiveNonSharedMemberChannel(headers, channelId);
      }
      const providerStarted = await markSlackBotPostOperationProviderStarted(this.db, {
        accountId: this.context.accountId,
        workspaceId: this.context.workspaceId,
        connectionId: this.connection.id,
        operationId: input.operationId,
        claimHolderId,
      });
      if (!providerStarted) {
        throw new Error("Slack post operation lost its durable claim before provider call");
      }
      providerCallStarted = true;
      const message = {
        channel: channelId,
        text: input.text,
        ...(wireBlocks ? { blocks: JSON.stringify(wireBlocks) } : {}),
        client_msg_id: input.operationId,
        unfurl_links: "false",
        unfurl_media: "false",
        ...(input.threadTimestamp ? { thread_ts: input.threadTimestamp } : {}),
      };
      // A bot chat's name and picture; a picture link Slack would refuse is
      // left off. The identity isn't part of the request digest.
      const identity =
        input.identity && hasOpenGeniSlackBotIdentityScope(this.connection.grantedScopes)
          ? {
              username: input.identity.username,
              ...(input.identity.iconUrl && input.identity.iconUrl.length <= SLACK_BOT_ICON_URL_MAX
                ? { icon_url: input.identity.iconUrl }
                : {}),
            }
          : null;
      let posted: SlackPayload;
      try {
        posted = await this.call(headers, "chat.postMessage", { ...message, ...identity });
      } catch (error) {
        // Slack refused the post outright, so nothing was posted: when the
        // name or picture may be why, post once more as the app itself, so
        // the message still arrives.
        if (
          !identity ||
          !(error instanceof SlackBotProviderError) ||
          error.code !== "invalid_arguments"
        ) {
          throw error;
        }
        posted = await this.call(headers, "chat.postMessage", message);
      }
      const slackChannelId = requiredSlackString(posted.channel, "channel");
      const slackMessageTimestamp = requiredSlackString(posted.ts, "ts");
      const completed = await completeSlackBotPostOperation(this.db, {
        accountId: this.context.accountId,
        workspaceId: this.context.workspaceId,
        connectionId: this.connection.id,
        operationId: input.operationId,
        claimHolderId,
        slackChannelId,
        slackMessageTimestamp,
        subjectId: this.context.subjectId,
        auditMetadata: this.auditMetadata(operation, "succeeded", undefined, input.operationId),
      });
      if (completed.kind !== "completed") {
        throw new Error("Slack post completion lost its durable operation claim");
      }
      claimAcquired = false;
      return this.completedPostResult(
        completed.operation,
        input.operationId,
        input.threadTimestamp,
      );
    } catch (error) {
      const failureCode = safeFailureCode(error);
      const ambiguous = providerCallStarted && slackMutationOutcomeMayBeAmbiguous(error);
      if (claimAcquired) {
        await releaseSlackBotPostOperationClaim(this.db, {
          accountId: this.context.accountId,
          workspaceId: this.context.workspaceId,
          connectionId: this.connection.id,
          operationId: input.operationId,
          claimHolderId,
          outcomeUnknown: outcomeUnknown || ambiguous,
          failureCode,
        }).catch(() => undefined);
      }
      await this.recordAudit(
        operation,
        outcomeUnknown || ambiguous ? "ambiguous" : "failed",
        failureCode,
        input.operationId,
      );
      throw error;
    }
  }

  async updateMessage(input: {
    operationId: string;
    channelId: string;
    timestamp: string;
    text: string;
    blocks?: SlackMessageBlock[];
  }): Promise<{ channelId: string; timestamp: string; receipt: SlackBotReceipt }> {
    const operation = "message.update" as const;
    const claimHolderId = crypto.randomUUID();
    let claimAcquired = false;
    let providerCallStarted = false;
    const blocks = validateSlackMessageBlocks(input.blocks);
    try {
      const wireBlocks = slackMessageWireBlocks(blocks);
      const headers = await this.headersFor(operation);
      await this.requireMemberChannel(headers, input.channelId);
      const requestDigest = this.updateRequestDigest({ ...input, ...(blocks ? { blocks } : {}) });
      const claim = await claimSlackBotUpdateOperation(this.db, {
        accountId: this.context.accountId,
        workspaceId: this.context.workspaceId,
        connectionId: this.connection.id,
        operationId: input.operationId,
        slackChannelId: input.channelId,
        slackMessageTimestamp: input.timestamp,
        requestDigest,
        claimHolderId,
        claimLeaseMs: SLACK_UPDATE_CLAIM_LEASE_MS,
      });
      if (claim.kind === "connection_not_found") {
        throw new Error("Opengeni Slack bot connection no longer exists");
      }
      if (claim.kind === "conflict") {
        throw new SlackBotOperationConflictError("update");
      }
      if (claim.kind === "in_progress") {
        throw new Error(
          "Slack update operation is already in progress; retry the same operationId",
        );
      }
      if (claim.kind === "completed") {
        return {
          channelId: claim.operation.slackChannelId,
          timestamp: claim.operation.slackMessageTimestamp,
          receipt: this.receipt(operation, input.operationId),
        };
      }
      claimAcquired = true;
      providerCallStarted = true;
      const updated = await this.call(headers, "chat.update", {
        channel: input.channelId,
        ts: input.timestamp,
        text: input.text,
        ...(wireBlocks ? { blocks: JSON.stringify(wireBlocks) } : {}),
      });
      const slackChannelId = requiredSlackString(updated.channel, "channel");
      const slackMessageTimestamp = requiredSlackString(updated.ts, "ts");
      if (slackChannelId !== input.channelId || slackMessageTimestamp !== input.timestamp) {
        throw new SlackBotProviderError("message_update_identity_mismatch");
      }
      const completed = await completeSlackBotUpdateOperation(this.db, {
        accountId: this.context.accountId,
        workspaceId: this.context.workspaceId,
        connectionId: this.connection.id,
        operationId: input.operationId,
        claimHolderId,
        subjectId: this.context.subjectId,
        auditMetadata: this.auditMetadata(operation, "succeeded", undefined, input.operationId),
      });
      if (completed !== "completed") {
        throw new Error("Slack update completion lost its durable operation claim");
      }
      claimAcquired = false;
      return {
        channelId: slackChannelId,
        timestamp: slackMessageTimestamp,
        receipt: this.receipt(operation, input.operationId),
      };
    } catch (error) {
      const failureCode = safeFailureCode(error);
      if (claimAcquired) {
        await releaseSlackBotUpdateOperationClaim(this.db, {
          accountId: this.context.accountId,
          workspaceId: this.context.workspaceId,
          connectionId: this.connection.id,
          operationId: input.operationId,
          claimHolderId,
          failureCode,
        }).catch(() => undefined);
      }
      await this.recordAudit(
        operation,
        providerCallStarted && slackMutationOutcomeMayBeAmbiguous(error) ? "ambiguous" : "failed",
        failureCode,
        input.operationId,
      );
      throw error;
    }
  }

  async deleteMessage(input: { operationId: string; channelId: string; timestamp: string }) {
    // Agents name a direct message by the person's user ID; its conversation
    // id stays server-side (see prepareSlackBotPost). The ledger row is keyed
    // by the caller's operationId and names the person, both as the request and
    // as the result: one operationId stays one delete, a previous-release
    // server's refused attempt is the same request and is simply retried, and a
    // completed delete replays without Slack and without the conversation id.
    if (/^[UW][A-Z0-9]{2,63}$/.test(input.channelId)) {
      return await this.deleteConversationMessage({
        ...input,
        openConversation: async (headers) =>
          (await this.openConversationWith(headers, input.channelId)).channelId,
      });
    }
    return await this.deleteConversationMessage(input);
  }

  private async deleteConversationMessage(input: {
    operationId: string;
    channelId: string;
    timestamp: string;
    /**
     * The Slack conversation, when `channelId` names a person instead. The
     * ledger then records the person as the result too, and a row naming the
     * same delete matches whatever spelling of the operationId claimed it (a
     * previous release hashed the caller's own spelling into the digest).
     */
    openConversation?: (headers: SlackCallAuthority) => Promise<string>;
  }) {
    const operation = "message.delete" as const;
    const resultChannelId = (conversationId: string) =>
      input.openConversation ? input.channelId : conversationId;
    const claimHolderId = crypto.randomUUID();
    const principal = this.deletePrincipal();
    const requestDigest = this.deleteRequestDigest(input);
    let claimAcquired = false;
    let providerCallStarted = false;
    let outcomeUnknown = false;
    try {
      const claim = await claimSlackBotDeleteOperation(this.db, {
        accountId: this.context.accountId,
        workspaceId: this.context.workspaceId,
        connectionId: this.connection.id,
        operationId: input.operationId,
        principalType: principal.type,
        principalId: principal.id,
        toolName: "slack_bot_delete_message",
        channelId: input.channelId,
        messageTimestamp: input.timestamp,
        requestDigest,
        claimHolderId,
        claimLeaseMs: SLACK_DELETE_CLAIM_LEASE_MS,
        matchRequestFields: input.openConversation !== undefined,
      });
      if (claim.kind === "connection_not_found") {
        throw new Error("Opengeni Slack bot connection no longer exists");
      }
      if (claim.kind === "conflict") {
        throw new SlackBotOperationConflictError("delete");
      }
      if (claim.kind === "in_progress") {
        throw new Error(
          "Slack delete operation is already in progress; retry the same operationId",
        );
      }
      if (claim.kind === "completed") {
        return this.completedDeleteResult(claim.operation, input.operationId);
      }
      claimAcquired = true;
      outcomeUnknown = claim.kind === "reconcile";
      const headers = await this.headersFor(operation);
      const conversationId = input.openConversation
        ? await input.openConversation(headers)
        : input.channelId;
      await this.requireMemberChannel(headers, conversationId);
      if (claim.kind === "reconcile") {
        const exists = await this.slackMessageExists(conversationId, input.timestamp);
        if (!exists) {
          const completed = await completeSlackBotDeleteOperation(this.db, {
            accountId: this.context.accountId,
            workspaceId: this.context.workspaceId,
            connectionId: this.connection.id,
            operationId: input.operationId,
            claimHolderId,
            slackChannelId: resultChannelId(conversationId),
            slackMessageTimestamp: input.timestamp,
            subjectId: this.context.subjectId,
            auditMetadata: this.auditMetadata(operation, "succeeded", undefined, input.operationId),
          });
          if (completed.kind !== "completed") {
            throw new Error("Slack delete reconciliation lost its durable operation claim");
          }
          claimAcquired = false;
          return this.completedDeleteResult(completed.operation, input.operationId);
        }
      }
      const providerStarted = await markSlackBotDeleteOperationProviderStarted(this.db, {
        accountId: this.context.accountId,
        workspaceId: this.context.workspaceId,
        connectionId: this.connection.id,
        operationId: input.operationId,
        claimHolderId,
      });
      if (!providerStarted) {
        throw new Error("Slack delete operation lost its durable claim before provider call");
      }
      providerCallStarted = true;
      const deleted = await this.call(headers, "chat.delete", {
        channel: conversationId,
        ts: input.timestamp,
      }).catch((error) => {
        if (error instanceof SlackBotProviderError && error.code === "message_not_found") {
          return { ok: true, channel: conversationId, ts: input.timestamp };
        }
        throw error;
      });
      const completed = await completeSlackBotDeleteOperation(this.db, {
        accountId: this.context.accountId,
        workspaceId: this.context.workspaceId,
        connectionId: this.connection.id,
        operationId: input.operationId,
        claimHolderId,
        slackChannelId: resultChannelId(requiredSlackString(deleted.channel, "channel")),
        slackMessageTimestamp: requiredSlackString(deleted.ts, "ts"),
        subjectId: this.context.subjectId,
        auditMetadata: this.auditMetadata(operation, "succeeded", undefined, input.operationId),
      });
      if (completed.kind !== "completed") {
        throw new Error("Slack delete completion lost its durable operation claim");
      }
      claimAcquired = false;
      return this.completedDeleteResult(completed.operation, input.operationId);
    } catch (error) {
      const failureCode = safeFailureCode(error);
      const ambiguous = providerCallStarted && slackMutationOutcomeMayBeAmbiguous(error);
      if (claimAcquired) {
        await releaseSlackBotDeleteOperationClaim(this.db, {
          accountId: this.context.accountId,
          workspaceId: this.context.workspaceId,
          connectionId: this.connection.id,
          operationId: input.operationId,
          claimHolderId,
          outcomeUnknown: outcomeUnknown || ambiguous,
          failureCode,
        }).catch(() => undefined);
      }
      await this.recordAudit(
        operation,
        ambiguous ? "ambiguous" : "failed",
        failureCode,
        input.operationId,
      );
      throw error;
    }
  }

  private async slackMessageExists(channelId: string, timestamp: string): Promise<boolean> {
    const headers = await this.headersFor("message.delete");
    try {
      await this.call(headers, "chat.getPermalink", {
        channel: channelId,
        message_ts: timestamp,
      });
      return true;
    } catch (error) {
      if (error instanceof SlackBotProviderError && error.code === "message_not_found") {
        return false;
      }
      throw error;
    }
  }

  private async reconcilePostMessage(input: {
    operationId: string;
    channelId: string;
    threadTimestamp?: string;
    text: string;
  }): Promise<{ timestamp: string }> {
    const method = input.threadTimestamp ? "conversations.replies" : "conversations.history";
    const headers = await this.headersFor("message.post");
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let matchedTimestamp: string | null = null;
    let exhausted = false;
    for (let page = 0; page < this.postReconciliationPageLimit(); page += 1) {
      const payload = await this.call(headers, method, {
        channel: input.channelId,
        limit: String(
          this.historyPageLimit(input.threadTimestamp ? MAX_THREAD_PAGE : MAX_HISTORY_PAGE),
        ),
        ...(input.threadTimestamp ? { ts: input.threadTimestamp } : {}),
        ...(cursor ? { cursor } : {}),
      });
      for (const value of slackArray(payload.messages)) {
        const message = slackRecord(value);
        if (!message || slackString(message.client_msg_id) !== input.operationId) continue;
        const timestamp = requiredSlackString(message.ts, "message.ts");
        const threadTimestamp = slackString(message.thread_ts);
        const threadMatches = input.threadTimestamp
          ? threadTimestamp === input.threadTimestamp
          : !threadTimestamp || threadTimestamp === timestamp;
        if (slackString(message.text) !== input.text || !threadMatches) {
          throw new SlackBotProviderError("post_reconciliation_mismatch");
        }
        if (matchedTimestamp && matchedTimestamp !== timestamp) {
          throw new SlackBotProviderError("post_reconciliation_duplicate");
        }
        matchedTimestamp = timestamp;
      }
      const nextCursor = responseCursor(payload);
      if (!nextCursor) {
        exhausted = true;
        break;
      }
      if (seenCursors.has(nextCursor)) {
        throw new SlackBotProviderError("post_reconciliation_invalid_cursor");
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    if (!exhausted) {
      throw new SlackBotProviderError("post_reconciliation_truncated");
    }
    if (!matchedTimestamp) {
      throw new SlackBotProviderError("post_outcome_unknown");
    }
    return { timestamp: matchedTimestamp };
  }

  private async requireMemberChannel(headers: SlackCallAuthority, channelId: string) {
    const payload = await this.call(headers, "conversations.info", {
      channel: channelId,
    });
    const projected = projectChannel(payload.channel);
    // Slack omits `is_member` for a bot's one-to-one App Home conversation.
    // A successful conversations.info response with `is_im` is itself proof
    // that this installation can address that direct conversation.
    if (!projected || (projected.isMember !== true && projected.isDirectMessage !== true)) {
      throw new SlackBotProviderError("not_in_channel");
    }
    return projected;
  }

  private async requireActiveNonSharedMemberChannel(
    headers: SlackCallAuthority,
    channelId: string,
    privateRecipientSlackUserId?: string,
  ) {
    const projected = await this.requireMemberChannel(headers, channelId);
    if (projected.isArchived) {
      throw new SlackBotProviderError("is_archived");
    }
    if (projected.isShared || projected.isExternallyShared || projected.isOrgShared) {
      throw new SlackBotProviderError("slack_connect_unsupported");
    }
    if (privateRecipientSlackUserId) {
      assertSlackPrivateTaskRecipient(projected, privateRecipientSlackUserId);
    }
    return projected;
  }

  private async requireFileForChannel(
    headers: SlackCallAuthority,
    operation: "file.info" | "file.content.read",
    input: { channelId: string; fileId: string; parentFileId?: string },
  ) {
    const payload = await this.call(headers, "files.info", {
      file: input.fileId,
      ...(operation === "file.content.read" ? { include_transcription: "true" } : {}),
    });
    const fileRecord = slackRecord(payload.file);
    const file = projectFile(fileRecord);
    if (!fileRecord || !file) {
      throw new SlackBotProviderError("file_not_found");
    }
    if (fileIsSharedToChannel(fileRecord, input.channelId)) {
      return { fileRecord, file, parentFileRecord: null };
    }
    if (!input.parentFileId || input.parentFileId === input.fileId) {
      throw new SlackBotProviderError("file_not_found");
    }
    const parentPayload = await this.call(headers, "files.info", {
      file: input.parentFileId,
    });
    const parentRecord = slackRecord(parentPayload.file);
    if (!parentRecord || !fileIsSharedToChannel(parentRecord, input.channelId)) {
      throw new SlackBotProviderError("file_not_found");
    }
    if (parentReferencesSlackFile(parentRecord, input.fileId)) {
      return { fileRecord, file, parentFileRecord: parentRecord };
    }
    const parent = await this.readPrivateFileText(parentRecord, operation);
    if (!embeddedSlackFileIds(parent.content).has(input.fileId)) {
      throw new SlackBotProviderError("file_not_found");
    }
    return { fileRecord, file, parentFileRecord: parentRecord };
  }

  private async readPrivateFileText(
    fileRecord: Record<string, unknown>,
    operation: "file.info" | "file.content.read",
  ): Promise<{ contentType: string; content: string }> {
    const downloadUrl = privateSlackFileUrl(fileRecord);
    if (!downloadUrl) {
      throw new SlackBotProviderError("file_content_unavailable");
    }
    let response: Response;
    try {
      response = await this.fetchPrivateFile(downloadUrl, operation);
    } catch (error) {
      if (
        error instanceof SlackBotProviderError &&
        error.code === "file_requires_user_access" &&
        slackString(fileRecord.mode) === "huddle_transcript"
      ) {
        throw new SlackBotProviderError("huddle_transcript_requires_participant_access");
      }
      throw error;
    }
    const contentType = normalizedContentType(response.headers.get("content-type"));
    if (!isSupportedSlackTextContentType(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      throw new SlackBotProviderError("unsupported_file_type");
    }
    try {
      const content = new TextDecoder("utf-8", { fatal: true }).decode(
        await readResponseBodyBounded(
          response,
          SLACK_FILE_RESPONSE_MAX_BYTES,
          "Slack file content",
        ),
      );
      return { contentType, content };
    } catch {
      throw new SlackBotProviderError("invalid_file_content");
    }
  }

  private async call(
    authority: SlackCallAuthority,
    method: string,
    params: Record<string, string>,
  ): Promise<SlackPayload> {
    let providerRequestStarted = false;
    try {
      const destination = `${SLACK_API_BASE}${method}`;
      // Refused or stale authority cannot consume another installation's quota.
      await this.headersForDestination(authority.operation, destination, "preflight");
      const retryAfterSeconds = await this.rateLimit(this.metadata.slackTeamId, method);
      if (retryAfterSeconds > 0) {
        throw new SlackBotProviderError("rate_limited", retryAfterSeconds * 1_000);
      }
      // Quota reservation is an await: recheck live authority after it, as the
      // final await before each physical provider request.
      const headers = await this.headersForDestination(authority.operation, destination);
      providerRequestStarted = true;
      return (await slackApiFetchWithHeaders(this.fetchImpl, method, headers, params)).payload;
    } catch (error) {
      if (providerRequestStarted && slackHistoryRateLimited(error)) {
        await this.rateLimit(
          this.metadata.slackTeamId,
          method,
          Math.max(1, Math.ceil((error.retryAfterMs ?? 60_000) / 1_000)),
        );
      }
      if (slackCredentialRejected(error)) {
        await setConnectionStatus(this.db, this.context.workspaceId, "needs_reauth", error.code, {
          id: this.connection.id,
          version: this.connection.version,
          subjectId: null,
        }).catch(() => false);
      }
      throw error;
    }
  }

  private async withAudit<T extends Record<string, unknown>>(
    operation: SlackBotOperation,
    run: (authority: SlackCallAuthority) => Promise<T>,
  ): Promise<T & { receipt: SlackBotReceipt }> {
    try {
      const result = await run(await this.headersFor(operation));
      await this.recordAudit(operation, "succeeded");
      return { ...result, receipt: this.receipt(operation) };
    } catch (error) {
      await this.recordAudit(operation, "failed", safeFailureCode(error));
      throw error;
    }
  }

  private async headersFor(operation: SlackBotOperation): Promise<SlackCallAuthority> {
    return Object.freeze({ operation });
  }

  private async headersForDestination(
    operation: SlackBotOperation,
    destinationUrl: string,
    credentialResolutionMode: "execution" | "preflight" = "execution",
  ): Promise<Record<string, string>> {
    const result = await this.resolveCredential({
      workspaceId: this.context.workspaceId,
      serverId: "opengeni-slack-bot",
      toolName: `slack_bot_${operation.replaceAll(".", "_")}`,
      connectionRef: {
        connectionId: this.connection.id,
        providerDomain: "slack.com",
        kind: "app_install",
        scopes: [
          ...OPENGENI_SLACK_BOT_REQUIRED_SCOPES,
          ...(operation === "file.upload" ? [OPENGENI_SLACK_FILE_UPLOAD_REQUIRED_SCOPE] : []),
        ],
        subjectScope: "workspace",
      },
      destinationUrl,
      credentialResolutionMode,
    });
    if (result.status !== "ok" || result.connectionId !== this.connection.id) {
      throw new Error("Opengeni Slack bot connection needs to be reinstalled");
    }
    // Caller revalidation may await arbitrary adapter work. Verify bot authority
    // only after it, immediately before the final provider access fence.
    if (this.authorizeProviderRequest && (await this.authorizeProviderRequest()) === false) {
      throw new Error("Opengeni Slack bot provider request is no longer authorized");
    }
    const current = await requireOpenGeniSlackBotConnection(
      this.db,
      this.context.workspaceId,
      this.connection.id,
    );
    const currentMetadata = openGeniSlackBotMetadata(current.metadata);
    if (operation === "file.upload" && !hasOpenGeniSlackFileUploadScope(current.grantedScopes)) {
      throw new SlackBotProviderError("slack_bot_file_upload_scope_missing");
    }
    if (
      current.accountId !== this.context.accountId ||
      current.version !== this.connection.version ||
      result.connectionVersion !== this.connection.version ||
      !currentMetadata ||
      currentMetadata.slackTeamId !== this.metadata.slackTeamId ||
      currentMetadata.botId !== this.metadata.botId ||
      currentMetadata.botUserId !== this.metadata.botUserId
    ) {
      throw new Error("Opengeni Slack bot connection authority changed");
    }
    // Recheck the canonical credential after adapter work, then the exact bot
    // sharing/destination fence immediately before the physical fetch.
    if (
      credentialResolutionMode === "execution" &&
      result.authorizeProviderRequest &&
      !(await result.authorizeProviderRequest())
    ) {
      throw new Error("Opengeni Slack bot provider request is no longer authorized");
    }
    if (
      this.authorizeBotAccess &&
      (await this.authorizeBotAccess(new URL(destinationUrl).pathname.split("/").at(-1) ?? "")) ===
        false
    ) {
      throw new Error("Opengeni Slack bot organization access is no longer authorized");
    }
    return result.headers;
  }

  private async fetchPrivateFile(
    url: URL,
    operation: "file.info" | "file.content.read",
    authorizeBeforeFetch?: () => Promise<void>,
  ): Promise<Response> {
    const response = await this.fetchPrivateFileOnce(url, operation, authorizeBeforeFetch);
    if (response.status < 300 || response.status >= 400) {
      return response;
    }
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location) throw new SlackBotProviderError(`http_${response.status}`);
    let redirected: URL;
    try {
      redirected = new URL(location, url);
    } catch {
      throw new SlackBotProviderError("invalid_file_redirect");
    }
    if (isSlackOwnedInteractiveFileRedirect(redirected)) {
      throw new SlackBotProviderError("file_requires_user_access");
    }
    try {
      assertPrivateSlackFileUrl(redirected);
    } catch {
      throw new SlackBotProviderError("invalid_file_redirect");
    }
    return await this.fetchPrivateFileOnce(redirected, operation, authorizeBeforeFetch);
  }

  private async fetchPrivateFileOnce(
    url: URL,
    operation: "file.info" | "file.content.read",
    authorizeBeforeFetch?: () => Promise<void>,
  ): Promise<Response> {
    try {
      assertPrivateSlackFileUrl(url);
    } catch {
      throw new SlackBotProviderError("invalid_file_url");
    }
    await authorizeBeforeFetch?.();
    const headers = await this.headersForDestination(operation, url.toString());
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          ...headers,
          accept:
            "image/png, image/jpeg, image/webp, text/*, application/json, application/xml, application/xhtml+xml",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
      });
    } catch {
      throw new SlackBotProviderError("transport_error");
    }
    if (!response.ok && (response.status < 300 || response.status >= 400)) {
      await response.body?.cancel().catch(() => undefined);
      throw new SlackBotProviderError(`http_${response.status}`);
    }
    return response;
  }

  private receipt(operation: SlackBotOperation, operationId?: string): SlackBotReceipt {
    return {
      credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
      connectionId: this.connection.id,
      slackTeamId: this.metadata.slackTeamId,
      operation,
      ...(operationId ? { operationId } : {}),
      ...(operation === "message.post" && operationId ? { clientMessageId: operationId } : {}),
    };
  }

  private completedPostResult(
    operation: {
      slackChannelId: string | null;
      slackMessageTimestamp: string | null;
    },
    operationId: string,
    threadTimestamp?: string,
  ) {
    if (!operation.slackChannelId || !operation.slackMessageTimestamp) {
      throw new Error("completed Slack post operation is missing its provider result");
    }
    return {
      channelId: operation.slackChannelId,
      timestamp: operation.slackMessageTimestamp,
      threadTimestamp: threadTimestamp ?? null,
      receipt: this.receipt("message.post", operationId),
    };
  }

  private completedDeleteResult(
    operation: {
      slackChannelId: string | null;
      slackMessageTimestamp: string | null;
    },
    operationId: string,
  ) {
    if (!operation.slackChannelId || !operation.slackMessageTimestamp) {
      throw new Error("completed Slack delete operation is missing its provider result");
    }
    return {
      channelId: operation.slackChannelId,
      timestamp: operation.slackMessageTimestamp,
      deleted: true,
      receipt: this.receipt("message.delete", operationId),
    };
  }

  private postRequestDigest(input: {
    operationId: string;
    targetKind: "channel" | "user";
    targetId: string;
    threadTimestamp?: string;
    text: string;
    blocks?: SlackMessageBlock[];
  }): string {
    const key = environmentsEncryptionKeyBytes(this.settings);
    if (!key) throw new Error("connection encryption is not configured");
    return createHmac("sha256", key)
      .update(
        JSON.stringify({
          operationId: input.operationId,
          connectionId: this.connection.id,
          targetKind: input.targetKind,
          targetId: input.targetId,
          threadTimestamp: input.threadTimestamp ?? null,
          text: input.text,
          blocks: input.blocks ?? null,
        }),
      )
      .digest("hex");
  }

  private updateRequestDigest(input: {
    operationId: string;
    channelId: string;
    timestamp: string;
    text: string;
    blocks?: SlackMessageBlock[];
  }): string {
    const key = environmentsEncryptionKeyBytes(this.settings);
    if (!key) throw new Error("connection encryption is not configured");
    return createHmac("sha256", key)
      .update(
        JSON.stringify({
          operationId: input.operationId,
          connectionId: this.connection.id,
          channelId: input.channelId,
          timestamp: input.timestamp,
          text: input.text,
          blocks: input.blocks ?? null,
        }),
      )
      .digest("hex");
  }

  private deleteRequestDigest(input: {
    operationId: string;
    channelId: string;
    timestamp: string;
  }): string {
    const key = environmentsEncryptionKeyBytes(this.settings);
    if (!key) throw new Error("connection encryption is not configured");
    return createHmac("sha256", key)
      .update(
        JSON.stringify({
          operationId: input.operationId,
          connectionId: this.connection.id,
          toolName: "slack_bot_delete_message",
          channelId: input.channelId,
          timestamp: input.timestamp,
        }),
      )
      .digest("hex");
  }

  private deletePrincipal(): { type: "subject" | "service"; id: string } {
    if (this.context.subjectId) {
      return { type: "subject", id: this.context.subjectId };
    }
    if (this.context.scheduledTaskId) {
      return {
        type: "service",
        id: `scheduler:${this.context.scheduledTaskId}`,
      };
    }
    return {
      type: "service",
      id: `session:${this.context.sessionId ?? "workspace"}`,
    };
  }

  private fileListPage(input: {
    channelId: string;
    limit?: number;
    cursor?: string;
  }): SlackFilesListPage {
    const key = environmentsEncryptionKeyBytes(this.settings);
    if (!key) throw new Error("connection encryption is not configured");
    return resolveSlackFilesListPage(input, {
      connectionId: this.connection.id,
      key,
    });
  }

  private fileListCursor(input: { channelId: string; count: number; page: number }): string {
    const key = environmentsEncryptionKeyBytes(this.settings);
    if (!key) throw new Error("connection encryption is not configured");
    return createSlackFilesListCursor(input, {
      connectionId: this.connection.id,
      key,
    });
  }

  private async recordAudit(
    operation: SlackBotOperation,
    outcome: "succeeded" | "failed" | "ambiguous",
    failureCode?: string,
    operationId?: string,
  ): Promise<void> {
    await recordAuditEvent(this.db, {
      accountId: this.context.accountId,
      workspaceId: this.context.workspaceId,
      subjectId: this.context.subjectId,
      action: `slack_bot.${operation}`,
      targetType: "connection",
      targetId: this.connection.id,
      metadata: this.auditMetadata(operation, outcome, failureCode, operationId),
    });
  }

  private auditMetadata(
    operation: SlackBotOperation,
    outcome: "succeeded" | "failed" | "ambiguous",
    failureCode?: string,
    operationId?: string,
  ): Record<string, unknown> {
    return {
      ...this.receipt(operation, operationId),
      outcome,
      ...(failureCode ? { failureCode } : {}),
      ...(this.context.sessionId ? { sessionId: this.context.sessionId } : {}),
      ...(this.context.scheduledTaskId ? { scheduledTaskId: this.context.scheduledTaskId } : {}),
    };
  }
}

/** Full decode guards the model image block against header-only or corrupt files. */
export async function validateSlackMcpImage(bytes: Uint8Array): Promise<void> {
  try {
    await sharp(bytes, { limitInputPixels: 16_000_000, failOn: "error" }).stats();
  } catch {
    throw new SlackBotProviderError("invalid_file_content");
  }
}

export function createOpenGeniSlackBotClient(
  deps: {
    db: Database;
    settings: Settings;
    slackFetch?: typeof fetch;
    authorizeProviderRequest?: SlackProviderAuthorization;
    authorizeBotMutation?: () => Promise<void>;
  },
  resolved: Awaited<ReturnType<typeof resolveSlackBotConnectionForTool>>,
): OpenGeniSlackBotClient {
  return new OpenGeniSlackBotClient(
    deps.db,
    deps.settings,
    resolved.connection,
    resolved.metadata,
    resolved.context,
    deps.slackFetch,
    deps.authorizeProviderRequest,
    async (method) => {
      if (method === "chat.postMessage") await deps.authorizeBotMutation?.();
      if (
        resolved.authorizeOrganizationAccess &&
        (await resolved.authorizeOrganizationAccess()) === false
      )
        return false;
      return true;
    },
  );
}

export async function createOpenGeniSlackBotInteractionClient(
  deps: {
    db: Database;
    settings: Settings;
    slackFetch?: typeof fetch;
    authorizeProviderRequest?: SlackProviderAuthorization;
  },
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    subjectId: string;
    sessionId?: string | null;
  },
): Promise<OpenGeniSlackBotClient> {
  const connection = await requireOpenGeniSlackBotConnection(
    deps.db,
    input.workspaceId,
    input.connectionId,
  );
  if (connection.accountId !== input.accountId) {
    throw new Error("Opengeni Slack bot connection tenant mismatch");
  }
  const metadata = openGeniSlackBotMetadata(connection.metadata);
  if (!metadata) throw new Error("Opengeni Slack bot connection metadata is invalid");
  return new OpenGeniSlackBotClient(
    deps.db,
    deps.settings,
    connection,
    metadata,
    {
      accountId: input.accountId,
      workspaceId: connection.workspaceId,
      subjectId: input.subjectId,
      sessionId: input.sessionId ?? null,
      scheduledTaskId: null,
    },
    deps.slackFetch,
    deps.authorizeProviderRequest,
    async () => {
      if (
        connection.workspaceId !== input.workspaceId &&
        !(await sharedOrganizationSlackBots(deps.db, input)).some(
          (share) =>
            share.connectionId === connection.id &&
            share.homeWorkspaceId === connection.workspaceId &&
            share.generation === Number(connection.metadata.organizationSharingGeneration) &&
            share.connectionVersion === connection.version,
        )
      )
        return false;
      return true;
    },
  );
}

async function slackApiFetch(
  fetchImpl: FetchLike,
  method: string,
  token: string,
  params: Record<string, string>,
) {
  return await slackApiFetchWithHeaders(
    fetchImpl,
    method,
    { authorization: `Bearer ${token}` },
    params,
  );
}

async function slackApiFetchWithHeaders(
  fetchImpl: FetchLike,
  method: string,
  credentialHeaders: Record<string, string>,
  params: Record<string, string>,
): Promise<{ response: Response; payload: SlackPayload }> {
  if (!/^[a-z]+(?:\.[a-z]+){1,2}$/i.test(method)) {
    throw new Error("invalid Slack API method");
  }
  const url = new URL(method, SLACK_API_BASE);
  const body = new URLSearchParams(params);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        ...credentialHeaders,
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    });
  } catch {
    throw new SlackBotProviderError("transport_error");
  }
  if (!response.ok) {
    const retryAfterMs = slackRetryAfterMs(response);
    await response.body?.cancel().catch(() => undefined);
    throw new SlackBotProviderError(`http_${response.status}`, retryAfterMs);
  }
  let payload: SlackPayload;
  try {
    payload = await readResponseJsonBounded<SlackPayload>(
      response,
      SLACK_RESPONSE_MAX_BYTES,
      `Slack ${method} response`,
    );
  } catch {
    throw new SlackBotProviderError("invalid_response");
  }
  if (payload.ok !== true) {
    throw new SlackBotProviderError(slackString(payload.error) || "unknown_error");
  }
  return { response, payload };
}

function slackRetryAfterMs(response: Response): number | null {
  if (response.status !== 429) return null;
  const raw = response.headers.get("retry-after");
  if (!raw || !/^\d+$/.test(raw)) return null;
  const seconds = Number(raw);
  if (!Number.isSafeInteger(seconds) || seconds < 1) return null;
  return Math.min(seconds, 3_600) * 1_000;
}

function assertOpenGeniSlackBotScopes(grantedScopes: string[]): void {
  const policy = evaluateOpenGeniSlackBotScopes(grantedScopes);
  if (!policy.accepted) {
    const facts = [
      ...(policy.missingRequired.length ? [`missing: ${policy.missingRequired.join(", ")}`] : []),
      ...(policy.unsupported.length ? [`unsupported: ${policy.unsupported.join(", ")}`] : []),
    ];
    throw new SlackBotCredentialVerificationError(
      "scope_mismatch",
      `Slack bot scopes do not satisfy the Opengeni manifest (${facts.join("; ")})`,
    );
  }
}

function parseGrantedScopes(header: string | null): string[] {
  if (!header) {
    throw new SlackBotCredentialVerificationError(
      "scope_mismatch",
      "Slack did not report granted bot scopes",
    );
  }
  return [
    ...new Set(
      header
        .split(",")
        .map((scope) => scope.trim())
        .filter(Boolean),
    ),
  ].sort();
}

function projectChannel(value: unknown) {
  const channel = slackRecord(value);
  const id = slackString(channel?.id);
  if (!channel || !id) return null;
  return {
    id,
    name: boundedSlackString(channel.name, 256),
    isPrivate: channel.is_private === true,
    isMember: channel.is_member === true,
    isDirectMessage: channel.is_im === true,
    isMpim: channel.is_mpim === true,
    userId: nullableBoundedSlackString(channel.user, 128),
    isArchived: channel.is_archived === true,
    isShared: channel.is_shared === true,
    isExternallyShared: channel.is_ext_shared === true,
    isOrgShared: channel.is_org_shared === true,
    isPendingExternallyShared: channel.is_pending_ext_shared === true,
    contextTeamId: nullableBoundedSlackString(channel.context_team_id, 128),
    connectedTeamIds: slackStringArrayOrNull(channel.connected_team_ids, 128),
    sharedTeamIds: slackStringArrayOrNull(channel.shared_team_ids, 128),
    topic: boundedSlackString(slackRecord(channel.topic)?.value, 1_024),
    purpose: boundedSlackString(slackRecord(channel.purpose)?.value, 1_024),
    numMembers:
      typeof channel.num_members === "number" && Number.isSafeInteger(channel.num_members)
        ? channel.num_members
        : null,
  };
}

/** A private route needs live provider proof of the exact linked requester's bot IM. */
export function assertSlackPrivateTaskRecipient(
  channel: { isDirectMessage: boolean; isMpim: boolean; userId: string | null },
  slackUserId: string,
): void {
  if (!channel.isDirectMessage || channel.isMpim || channel.userId !== slackUserId) {
    throw new SlackBotProviderError("private_task_recipient_changed");
  }
}

function projectSlackTaskPolicyUser(value: unknown, installationTeamId: string) {
  const user = slackRecord(value);
  const id = slackString(user?.id);
  const teamId = nullableBoundedSlackString(user?.team_id ?? user?.team, 128);
  if (!user || !id) return null;
  const guestFactsPresent =
    typeof user.is_restricted === "boolean" && typeof user.is_ultra_restricted === "boolean";
  const explicitExternal = typeof user.is_external === "boolean" ? user.is_external : null;
  return {
    id,
    teamId,
    isGuest: guestFactsPresent
      ? user.is_restricted === true || user.is_ultra_restricted === true
      : null,
    isExternal:
      explicitExternal !== null
        ? explicitExternal
        : teamId === null
          ? null
          : teamId !== installationTeamId,
  };
}

function nullableBoundedSlackString(value: unknown, maxLength: number): string | null {
  const bounded = boundedSlackString(value, maxLength);
  return bounded || null;
}

function slackStringArrayOrNull(value: unknown, maxLength: number): string[] | null {
  if (!Array.isArray(value)) return null;
  const result: string[] = [];
  for (const item of value) {
    const bounded = boundedSlackString(item, maxLength);
    if (!bounded) return null;
    result.push(bounded);
  }
  return [...new Set(result)].sort();
}

function projectMessage(value: unknown) {
  const message = slackRecord(value) ?? {};
  return {
    timestamp: boundedSlackString(message.ts, 64),
    userId: boundedSlackString(message.user, 64),
    botId: boundedSlackString(message.bot_id, 64),
    /** The app or bot name Slack shows for an app-posted message; empty otherwise. */
    botName: slackMessageBotName(message),
    threadTimestamp: boundedSlackString(message.thread_ts, 64),
    text: slackMessageText(message).slice(0, MAX_PROJECTED_TEXT),
    files: slackArray(message.files)
      .map(projectFile)
      .filter((file): file is NonNullable<typeof file> => file !== null),
  };
}

const MAX_SLACK_BOT_NAME = 80;

/** A bot message's own name (`username`), else its app's profile name, on one line. */
export function slackMessageBotName(message: Record<string, unknown>): string {
  const name =
    slackString(message.username).trim() || slackString(slackRecord(message.bot_profile)?.name);
  return name.replace(/\s+/gu, " ").trim().slice(0, MAX_SLACK_BOT_NAME);
}

/**
 * What a message says. Apps often put their content in attachments or blocks
 * and leave `text` empty or as a short fallback, so those parts are added when
 * they say something the text doesn't.
 */
export function slackMessageText(message: Record<string, unknown>): string {
  const text = slackString(message.text).trim();
  const parts = text ? [text] : slackBlockTexts(message.blocks);
  for (const value of slackArray(message.attachments)) {
    const attachment = slackRecord(value);
    if (!attachment) continue;
    const fields = slackArray(attachment.fields).flatMap((entry) => {
      const field = slackRecord(entry);
      const title = slackString(field?.title).trim();
      const fieldValue = slackString(field?.value).trim();
      return fieldValue ? [title ? `${title}: ${fieldValue}` : fieldValue] : [];
    });
    const content = [
      slackString(attachment.pretext).trim(),
      slackString(attachment.title).trim(),
      slackString(attachment.text).trim(),
      ...fields,
      ...slackBlockTexts(attachment.blocks),
    ].filter(Boolean);
    const fallback = slackString(attachment.fallback).trim();
    parts.push(...(content.length > 0 ? content : fallback ? [fallback] : []));
  }
  const unique: string[] = [];
  for (const part of parts) if (!unique.includes(part)) unique.push(part);
  return unique.join("\n");
}

/** The readable text of section, header and context blocks. */
function slackBlockTexts(value: unknown): string[] {
  const blockText = (entry: unknown) => slackString(slackRecord(entry)?.text).trim();
  return slackArray(value).flatMap((entry) => {
    const block = slackRecord(entry);
    if (!block) return [];
    const own = slackRecord(block.text) ? blockText(block.text) : "";
    const fields = slackArray(block.fields).map(blockText);
    const elements =
      block.type === "context" ? slackArray(block.elements).map(blockText) : ([] as string[]);
    return [own, ...fields, ...elements].filter(Boolean);
  });
}

function assertSlackReactionCheckpointBinding(
  binding: SlackReactionContextCheckpointBinding,
  context: SlackBotContext,
  connectionId: string,
  slackTeamId: string,
  channelId: string,
  messageTimestamp: string,
): void {
  if (
    binding.accountId !== context.accountId ||
    binding.workspaceId !== context.workspaceId ||
    binding.connectionId !== connectionId ||
    binding.slackTeamId !== slackTeamId ||
    binding.slackChannelId !== channelId ||
    binding.slackMessageTs !== messageTimestamp
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
}

function parseSlackReactionContextCheckpoint(
  value: unknown,
  expectedBinding: SlackReactionContextCheckpointBinding,
  key: Uint8Array,
  nowMs = Date.now(),
): SlackReactionContextCheckpoint {
  const checkpoint = slackRecord(value);
  if (
    !checkpoint ||
    !hasExactSlackCheckpointKeys(checkpoint, ["binding", "signature", "state", "version"]) ||
    Buffer.byteLength(JSON.stringify(checkpoint), "utf8") > MAX_REACTION_CONTEXT_CHECKPOINT_BYTES ||
    checkpoint.version !== SLACK_REACTION_CONTEXT_CHECKPOINT_VERSION
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const bindingValue = slackRecord(checkpoint.binding);
  const stateValue = slackRecord(checkpoint.state);
  const signature = exactSlackCheckpointString(checkpoint.signature, 64);
  if (
    !bindingValue ||
    !stateValue ||
    !signature ||
    !/^[0-9a-f]{64}$/.test(signature) ||
    !hasExactSlackCheckpointKeys(bindingValue, [
      "accountId",
      "connectionId",
      "inboxId",
      "providerEventId",
      "providerMessageId",
      "slackChannelId",
      "slackMessageTs",
      "slackTeamId",
      "workspaceId",
    ]) ||
    !hasExactSlackCheckpointKeys(stateValue, [
      "createdAtMs",
      "messages",
      "nextCursor",
      "pageCount",
      "seenCursors",
      "seenMessageTimestamps",
      "threadTimestamp",
    ])
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const binding: SlackReactionContextCheckpointBinding = {
    inboxId: requiredSlackCheckpointString(bindingValue.inboxId, 64),
    accountId: requiredSlackCheckpointString(bindingValue.accountId, 64),
    workspaceId: requiredSlackCheckpointString(bindingValue.workspaceId, 64),
    connectionId: requiredSlackCheckpointString(bindingValue.connectionId, 64),
    providerEventId: requiredSlackCheckpointString(bindingValue.providerEventId, 256),
    providerMessageId: requiredSlackCheckpointString(bindingValue.providerMessageId, 256),
    slackTeamId: requiredSlackCheckpointString(bindingValue.slackTeamId, 64),
    slackChannelId: requiredSlackCheckpointString(bindingValue.slackChannelId, 64),
    slackMessageTs: requiredSlackCheckpointString(bindingValue.slackMessageTs, 64),
  };
  if (!slackReactionCheckpointBindingMatches(binding, expectedBinding)) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const createdAtMs = stateValue.createdAtMs;
  const pageCount = stateValue.pageCount;
  const nextCursor = exactSlackCheckpointString(stateValue.nextCursor, 1_024);
  const threadTimestamp =
    stateValue.threadTimestamp === null
      ? null
      : exactSlackCheckpointString(stateValue.threadTimestamp, 64);
  if (
    typeof createdAtMs !== "number" ||
    !Number.isSafeInteger(createdAtMs) ||
    createdAtMs > nowMs + MAX_REACTION_CONTEXT_CHECKPOINT_CLOCK_SKEW_MS ||
    createdAtMs < nowMs - MAX_REACTION_CONTEXT_CHECKPOINT_AGE_MS ||
    typeof pageCount !== "number" ||
    !Number.isSafeInteger(pageCount) ||
    pageCount < 1 ||
    pageCount >= MAX_REACTION_CONTEXT_PAGES ||
    !nextCursor ||
    (threadTimestamp === "" && stateValue.threadTimestamp !== null) ||
    !Array.isArray(stateValue.seenCursors) ||
    !Array.isArray(stateValue.seenMessageTimestamps) ||
    !Array.isArray(stateValue.messages)
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const seenCursors = stateValue.seenCursors.map((cursor) =>
    requiredSlackCheckpointString(cursor, 1_024),
  );
  const seenMessageTimestamps = stateValue.seenMessageTimestamps.map((timestamp) =>
    requiredSlackCheckpointString(timestamp, 64),
  );
  if (
    seenCursors.length !== pageCount ||
    seenCursors.length > MAX_REACTION_CONTEXT_PAGES ||
    new Set(seenCursors).size !== seenCursors.length ||
    seenCursors.at(-1) !== nextCursor ||
    seenMessageTimestamps.length > MAX_REACTION_CONTEXT_SEEN_MESSAGES ||
    new Set(seenMessageTimestamps).size !== seenMessageTimestamps.length ||
    seenMessageTimestamps.includes(expectedBinding.slackMessageTs) ||
    stateValue.messages.length > MAX_REACTION_CONTEXT_MESSAGES
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const messages = stateValue.messages.map(parseSlackReactionCheckpointMessage);
  const seenTimestampIndexes = messages.map((message) =>
    seenMessageTimestamps.indexOf(message.timestamp),
  );
  if (
    (seenMessageTimestamps.length > 0 && messages.length === 0) ||
    (messages.length > 0 && threadTimestamp === null) ||
    (messages.length > 0 && messages[0]!.timestamp !== seenMessageTimestamps[0]) ||
    seenTimestampIndexes.some(
      (index, position) =>
        index < 0 || (position > 0 && index <= seenTimestampIndexes[position - 1]!),
    )
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const unsigned: SlackReactionContextCheckpointUnsigned = {
    version: SLACK_REACTION_CONTEXT_CHECKPOINT_VERSION,
    binding,
    state: {
      createdAtMs,
      pageCount,
      nextCursor,
      seenCursors,
      seenMessageTimestamps,
      threadTimestamp,
      messages,
    },
  };
  const expectedSignature = slackReactionContextCheckpointSignature(unsigned, key);
  const actualBytes = Buffer.from(signature, "utf8");
  const expectedBytes = Buffer.from(expectedSignature, "utf8");
  if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  return { ...unsigned, signature };
}

function slackReactionContextCheckpointSignature(
  checkpoint: SlackReactionContextCheckpointUnsigned,
  key: Uint8Array,
): string {
  return createHmac("sha256", key).update(JSON.stringify(checkpoint)).digest("hex");
}

function slackReactionCheckpointBindingMatches(
  left: SlackReactionContextCheckpointBinding,
  right: SlackReactionContextCheckpointBinding,
): boolean {
  return (
    left.inboxId === right.inboxId &&
    left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.connectionId === right.connectionId &&
    left.providerEventId === right.providerEventId &&
    left.providerMessageId === right.providerMessageId &&
    left.slackTeamId === right.slackTeamId &&
    left.slackChannelId === right.slackChannelId &&
    left.slackMessageTs === right.slackMessageTs
  );
}

function parseSlackReactionCheckpointMessage(value: unknown): SlackReactionCheckpointMessage {
  const message = slackRecord(value);
  if (
    !message ||
    !hasExactSlackCheckpointKeys(message, [
      "botId",
      "files",
      "text",
      "threadTimestamp",
      "timestamp",
      "userId",
    ]) ||
    !Array.isArray(message.files) ||
    message.files.length > MAX_REACTION_CONTEXT_CHECKPOINT_FILES ||
    typeof message.timestamp !== "string" ||
    message.timestamp.length < 1 ||
    message.timestamp.length > 64 ||
    typeof message.userId !== "string" ||
    message.userId.length > 64 ||
    typeof message.botId !== "string" ||
    message.botId.length > 64 ||
    typeof message.threadTimestamp !== "string" ||
    message.threadTimestamp.length > 64 ||
    typeof message.text !== "string" ||
    message.text.length > MAX_PROJECTED_TEXT
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const files = message.files.map((candidate) => {
    const file = slackRecord(candidate);
    if (!file || !hasExactSlackCheckpointKeys(file, ["id", "label"])) {
      throw new SlackBotProviderError("reaction_checkpoint_invalid");
    }
    return {
      id: requiredSlackCheckpointString(file.id, 64),
      label: requiredSlackCheckpointString(file.label, 512),
    };
  });
  let fileLabelChars = 0;
  for (const file of files) {
    fileLabelChars += file.label.length + (fileLabelChars > 0 ? 2 : 0);
  }
  if (fileLabelChars > MAX_REACTION_CONTEXT_CHECKPOINT_FILE_LABEL_CHARS) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  return {
    timestamp: message.timestamp,
    userId: message.userId,
    botId: message.botId,
    threadTimestamp: message.threadTimestamp,
    text: message.text,
    files,
  };
}

function hasExactSlackCheckpointKeys(value: Record<string, unknown>, expected: string[]): boolean {
  return Object.keys(value).sort().join(",") === [...expected].sort().join(",");
}

function exactSlackCheckpointString(value: unknown, max: number): string {
  return typeof value === "string" && value.length <= max ? value : "";
}

function requiredSlackCheckpointString(value: unknown, max: number): string {
  const result = exactSlackCheckpointString(value, max);
  if (!result) throw new SlackBotProviderError("reaction_checkpoint_invalid");
  return result;
}

function selectSlackReactionContextMessages(
  messages: ReturnType<typeof projectMessage>[],
  reactedTimestamp: string,
) {
  if (messages.length <= MAX_REACTION_CONTEXT_MESSAGES) return messages;
  const reactedIndex = messages.findIndex((message) => message.timestamp === reactedTimestamp);
  if (reactedIndex < 0) return [];

  const selected = new Set<number>([0, reactedIndex]);
  for (
    let distance = 1;
    selected.size < MAX_REACTION_CONTEXT_MESSAGES && distance < messages.length;
    distance += 1
  ) {
    const before = reactedIndex - distance;
    const after = reactedIndex + distance;
    if (before > 0) selected.add(before);
    if (selected.size < MAX_REACTION_CONTEXT_MESSAGES && after < messages.length) {
      selected.add(after);
    }
  }
  for (let index = 0; selected.size < MAX_REACTION_CONTEXT_MESSAGES; index += 1) {
    if (index >= messages.length) break;
    selected.add(index);
  }
  return [...selected].sort((left, right) => left - right).map((index) => messages[index]!);
}

function projectFile(value: unknown) {
  const file = slackRecord(value);
  const id = slackString(file?.id);
  if (!file || !id) return null;
  const canvasMetadata = slackRecord(file.canvas_metadata);
  return {
    id,
    name: boundedSlackString(file.name, 512),
    title: boundedSlackString(file.title, 512),
    mimetype: boundedSlackString(file.mimetype, 256),
    filetype: boundedSlackString(file.filetype, 128),
    mode: boundedSlackString(file.mode, 64),
    size:
      typeof file.size === "number" && Number.isSafeInteger(file.size) && file.size >= 0
        ? file.size
        : null,
    originatingHuddleId: boundedSlackString(canvasMetadata?.originating_huddle_id, 64),
    huddleTranscriptFileId: boundedSlackString(file.huddle_transcript_file_id, 64),
  };
}

function parentReferencesSlackFile(
  parentFile: Record<string, unknown>,
  childFileId: string,
): boolean {
  if (slackString(parentFile.huddle_transcript_file_id) === childFileId) {
    return true;
  }
  return slackArray(parentFile.embedded_file_ids).some(
    (candidate) => slackString(candidate) === childFileId,
  );
}

function fileIsSharedToChannel(file: Record<string, unknown>, channelId: string): boolean {
  if (
    [file.channels, file.groups, file.ims].some((value) =>
      slackArray(value).some((candidate) => slackString(candidate) === channelId),
    )
  ) {
    return true;
  }
  const shares = slackRecord(file.shares);
  return ["public", "private"].some((visibility) => {
    const byChannel = slackRecord(shares?.[visibility]);
    return Boolean(byChannel && Object.hasOwn(byChannel, channelId));
  });
}

function privateSlackFileUrl(file: Record<string, unknown>): URL | null {
  const raw = slackString(file.url_private_download) || slackString(file.url_private);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    assertPrivateSlackFileUrl(url);
    return url;
  } catch {
    throw new SlackBotProviderError("invalid_file_url");
  }
}

function assertPrivateSlackFileUrl(url: URL): void {
  const hostname = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || !SLACK_PRIVATE_FILE_HOSTS.has(hostname) || url.port) {
    throw new Error("Slack file URL must use an allowed HTTPS Slack host");
  }
  if (url.username || url.password) {
    throw new Error("Slack file URL must not contain credentials");
  }
}

function isSlackInteractiveFileRedirect(url: URL): boolean {
  return url.pathname === "/" && url.searchParams.has("redir");
}

function isSlackOwnedInteractiveFileRedirect(url: URL): boolean {
  const hostname = url.hostname.toLowerCase();
  return (
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    (hostname === "slack.com" || hostname.endsWith(".slack.com")) &&
    isSlackInteractiveFileRedirect(url)
  );
}

function normalizedContentType(value: string | null): string {
  return (value ?? "application/octet-stream").split(";", 1)[0]!.trim().toLowerCase();
}

export function sniffSlackReactionImageMime(
  bytes: Uint8Array,
): "image/png" | "image/jpeg" | "image/webp" | null {
  if (bytes.byteLength < 12 || hasMarkupPrefix(bytes)) return null;
  if (isCompletePng(bytes)) return "image/png";
  if (isCompleteJpeg(bytes)) return "image/jpeg";
  if (isCompleteWebp(bytes)) return "image/webp";
  return null;
}

function hasMarkupPrefix(bytes: Uint8Array): boolean {
  const prefix = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, Math.min(bytes.byteLength, 256)))
    .replace(/^\uFEFF/u, "")
    .trimStart()
    .toLowerCase();
  return (
    prefix.startsWith("<svg") ||
    prefix.startsWith("<html") ||
    prefix.startsWith("<!doctype") ||
    prefix.startsWith("<?xml")
  );
}

function isCompletePng(bytes: Uint8Array): boolean {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!signature.every((value, index) => bytes[index] === value)) return false;
  let offset = 8;
  let sawHeader = false;
  while (offset + 12 <= bytes.byteLength) {
    const length = readUint32Be(bytes, offset);
    const typeOffset = offset + 4;
    const dataOffset = offset + 8;
    const next = dataOffset + length + 4;
    if (!Number.isSafeInteger(next) || next > bytes.byteLength) return false;
    const type = String.fromCharCode(
      bytes[typeOffset]!,
      bytes[typeOffset + 1]!,
      bytes[typeOffset + 2]!,
      bytes[typeOffset + 3]!,
    );
    if (!sawHeader) {
      if (type !== "IHDR" || length !== 13) return false;
      sawHeader = true;
    }
    if (type === "IEND") return length === 0 && next === bytes.byteLength;
    offset = next;
  }
  return false;
}

function isCompleteJpeg(bytes: Uint8Array): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let offset = 2;
  let sawFrame = false;
  let inScan = false;
  while (offset < bytes.byteLength) {
    if (inScan) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (bytes[offset] === 0xff) offset += 1;
      const marker = bytes[offset];
      if (marker === undefined) return false;
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 1;
        continue;
      }
      if (marker === 0xd9) return sawFrame && offset + 1 === bytes.byteLength;
      inScan = false;
      offset -= 1;
      continue;
    }
    if (bytes[offset] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0x00) return false;
    if (marker === 0xd9) return sawFrame && offset === bytes.byteLength;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.byteLength) return false;
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (length < 2 || offset + length > bytes.byteLength) return false;
    if (
      marker === 0xc0 ||
      marker === 0xc1 ||
      marker === 0xc2 ||
      marker === 0xc3 ||
      marker === 0xc5 ||
      marker === 0xc6 ||
      marker === 0xc7 ||
      marker === 0xc9 ||
      marker === 0xca ||
      marker === 0xcb ||
      marker === 0xcd ||
      marker === 0xce ||
      marker === 0xcf
    ) {
      sawFrame = true;
    }
    if (marker === 0xda) inScan = true;
    offset += length;
  }
  return false;
}

function isCompleteWebp(bytes: Uint8Array): boolean {
  if (
    ascii(bytes, 0, 4) !== "RIFF" ||
    ascii(bytes, 8, 12) !== "WEBP" ||
    readUint32Le(bytes, 4) + 8 !== bytes.byteLength
  ) {
    return false;
  }
  let offset = 12;
  let sawImageChunk = false;
  while (offset + 8 <= bytes.byteLength) {
    const type = ascii(bytes, offset, offset + 4);
    const length = readUint32Le(bytes, offset + 4);
    const paddedLength = length + (length % 2);
    const next = offset + 8 + paddedLength;
    if (!Number.isSafeInteger(next) || next > bytes.byteLength) return false;
    if (type === "VP8 " || type === "VP8L" || type === "VP8X") sawImageChunk = true;
    offset = next;
  }
  return sawImageChunk && offset === bytes.byteLength;
}

function readUint32Be(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! * 0x1_000000 +
    bytes[offset + 1]! * 0x1_0000 +
    bytes[offset + 2]! * 0x100 +
    bytes[offset + 3]!
  );
}

function readUint32Le(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! +
    bytes[offset + 1]! * 0x100 +
    bytes[offset + 2]! * 0x1_0000 +
    bytes[offset + 3]! * 0x1_000000
  );
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function isSupportedSlackTextContentType(value: string): boolean {
  return (
    value.startsWith("text/") ||
    value === "application/json" ||
    value === "application/xml" ||
    value === "application/xhtml+xml" ||
    value === "application/vnd.slack-docs" ||
    value === "application/vnd.slack-huddle-transcript"
  );
}

function embeddedHuddleTranscription(
  fileRecord: Record<string, unknown>,
  parentFileRecord: Record<string, unknown> | null,
): { contentType: string; content: string } | null {
  for (const record of [fileRecord, parentFileRecord]) {
    if (!record) continue;
    const transcription = slackRecord(record.huddle_transcription);
    if (!transcription) continue;
    const content = JSON.stringify(transcription);
    if (content !== "{}") {
      return { contentType: "application/json", content };
    }
  }
  return null;
}

function embeddedSlackFileIds(content: string): Set<string> {
  return new Set(
    [...content.matchAll(/\bFile ID:\s*sf:([A-Z][A-Z0-9]{4,63})\b/g)].map((match) => match[1]!),
  );
}

/**
 * Bounded projections of `assistant.search.context` results. Content excerpts
 * are capped, Slack's rich `blocks` and context messages are deliberately
 * dropped, and permalinks are kept only when they are https URLs.
 */
function projectSearchMessage(value: unknown) {
  const message = slackRecord(value);
  const channelId = slackString(message?.channel_id);
  const ts = slackString(message?.message_ts);
  if (!message || !channelId || !ts) return null;
  return {
    channelId,
    channelName: boundedSlackString(message.channel_name, 256),
    ts,
    authorUserId: boundedSlackString(message.author_user_id, 64),
    authorName: boundedSlackString(message.author_name, 256),
    isAuthorBot: message.is_author_bot === true,
    content: boundedSlackString(message.content, MAX_SEARCH_CONTENT_CHARS),
    permalink: safeSlackPermalink(message.permalink),
  };
}

function projectSearchFile(value: unknown) {
  const file = slackRecord(value);
  const id = slackString(file?.file_id);
  if (!file || !id) return null;
  return {
    id,
    title: boundedSlackString(file.title, 512),
    filetype: boundedSlackString(file.file_type, 128),
    authorUserId: boundedSlackString(file.author_user_id, 64),
    authorName: boundedSlackString(file.author_name, 256),
    dateCreated: slackUnixSeconds(file.date_created),
    dateUpdated: slackUnixSeconds(file.date_updated),
    content: boundedSlackString(file.content, MAX_SEARCH_CONTENT_CHARS),
    permalink: safeSlackPermalink(file.permalink),
  };
}

function projectSearchChannel(value: unknown) {
  const channel = slackRecord(value);
  const name = slackString(channel?.name);
  if (!channel || !name) return null;
  return {
    name: boundedSlackString(name, 256),
    topic: boundedSlackString(channel.topic, 512),
    purpose: boundedSlackString(channel.purpose, 512),
    creatorUserId: boundedSlackString(channel.creator_user_id, 64),
    dateCreated: slackUnixSeconds(channel.date_created),
    permalink: safeSlackPermalink(channel.permalink),
  };
}

function slackUnixSeconds(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safeSlackPermalink(value: unknown): string | null {
  // An over-long URL is dropped, never truncated into a still-parseable one.
  const raw = typeof value === "string" && value.length <= 1_024 ? value : "";
  if (!raw) return null;
  try {
    return new URL(raw).protocol === "https:" ? raw : null;
  } catch {
    return null;
  }
}

function projectUser(value: unknown) {
  const user = slackRecord(value);
  const id = slackString(user?.id);
  if (!user || !id) return null;
  const profile = slackRecord(user.profile);
  return {
    id,
    name: boundedSlackString(user.name, 256),
    displayName: boundedSlackString(profile?.display_name, 256),
    realName: boundedSlackString(profile?.real_name, 256),
    isBot: user.is_bot === true,
    deleted: user.deleted === true,
  };
}

function responseCursor(payload: SlackPayload): string | null {
  return boundedSlackString(slackRecord(payload.response_metadata)?.next_cursor, 1_024) || null;
}

export function resolveSlackFilesListPage(
  input: { channelId: string; limit?: number; cursor?: string },
  context: SlackFilesCursorContext,
): SlackFilesListPage {
  const requestedCount = boundedInt(input.limit, MAX_FILE_PAGE, 100);
  if (!input.cursor) return { count: requestedCount, page: 1 };
  if (input.cursor.length > MAX_FILE_CURSOR_LENGTH) {
    throw new SlackBotProviderError("invalid_files_cursor");
  }
  const [version, encoded, signature, extra] = input.cursor.split(".");
  if (
    version !== SLACK_FILE_CURSOR_VERSION ||
    !encoded ||
    !signature ||
    extra !== undefined ||
    !/^[A-Za-z0-9_-]+$/.test(encoded) ||
    !/^[A-Za-z0-9_-]+$/.test(signature)
  ) {
    throw new SlackBotProviderError("invalid_files_cursor");
  }
  const expectedSignature = createHmac("sha256", context.key).update(encoded).digest();
  const receivedSignature = Buffer.from(signature, "base64url");
  if (
    receivedSignature.toString("base64url") !== signature ||
    receivedSignature.length !== expectedSignature.length ||
    !timingSafeEqual(receivedSignature, expectedSignature)
  ) {
    throw new SlackBotProviderError("invalid_files_cursor");
  }
  let decoded: unknown;
  try {
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded) {
      throw new Error("non-canonical cursor");
    }
    decoded = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new SlackBotProviderError("invalid_files_cursor");
  }
  const cursor = slackRecord(decoded);
  if (
    !cursor ||
    Object.keys(cursor).sort().join(",") !== "channelId,connectionId,count,page" ||
    cursor.connectionId !== context.connectionId ||
    cursor.channelId !== input.channelId ||
    !positiveSafeInt(cursor.count) ||
    cursor.count > MAX_FILE_PAGE ||
    !positiveSafeInt(cursor.page) ||
    (input.limit !== undefined && requestedCount !== cursor.count)
  ) {
    throw new SlackBotProviderError("invalid_files_cursor");
  }
  return { count: cursor.count, page: cursor.page };
}

export function createSlackFilesListCursor(
  input: { channelId: string; count: number; page: number },
  context: SlackFilesCursorContext,
): string {
  const encoded = Buffer.from(
    JSON.stringify({
      connectionId: context.connectionId,
      channelId: input.channelId,
      count: input.count,
      page: input.page,
    }),
  ).toString("base64url");
  const signature = createHmac("sha256", context.key).update(encoded).digest("base64url");
  return `${SLACK_FILE_CURSOR_VERSION}.${encoded}.${signature}`;
}

export function nextSlackFilesListPage(
  payload: SlackPayload,
  requested: SlackFilesListPage,
  returnedFileCount: number,
): number | null {
  const responseMetadata = slackRecord(payload.response_metadata);
  const paging = slackRecord(payload.paging);
  if (responseMetadata && Object.hasOwn(responseMetadata, "next_cursor")) {
    throw new SlackBotProviderError("invalid_files_paging");
  }
  const count = paging?.count;
  const total = paging?.total;
  const page = paging?.page;
  const pages = paging?.pages;
  if (
    !positiveSafeInt(count) ||
    !nonNegativeSafeInt(total) ||
    !positiveSafeInt(page) ||
    !nonNegativeSafeInt(pages) ||
    count !== requested.count ||
    page !== requested.page ||
    returnedFileCount > count ||
    pages !== (total === 0 ? 0 : Math.ceil(total / count)) ||
    page > Math.max(1, pages)
  ) {
    throw new SlackBotProviderError("invalid_files_paging");
  }
  if (page >= pages) return null;
  const nextPage = page + 1;
  if (!positiveSafeInt(nextPage)) {
    throw new SlackBotProviderError("invalid_files_paging");
  }
  return nextPage;
}

/**
 * Slack action IDs are unique within a block. Keep the logical card untouched
 * for the durable request digest, and partition repeated actions only on the
 * provider wire. In particular, a legacy invalid_blocks receipt can retry with
 * its original operation ID and digest; completed/uncertain posts keep their
 * existing replay/reconciliation path. Values and action IDs remain exact.
 */
export function slackMessageWireBlocks(
  blocks: SlackMessageBlock[] | undefined,
): SlackMessageBlock[] | undefined {
  if (!blocks) return undefined;
  const wire = blocks.flatMap((block, index): SlackMessageBlock[] => {
    if (
      block.type !== "actions" ||
      new Set(block.elements.map((e) => e.action_id)).size === block.elements.length
    )
      return [block];
    const id = createHash("sha256").update(`${index}:${block.block_id}`).digest("hex").slice(0, 24);
    return block.elements.map((element, position) => ({
      type: "actions",
      block_id: `opengeni_wire_${id}_${position}`,
      elements: [element],
    }));
  });
  return validateSlackMessageBlocks(wire);
}

function validateSlackMessageBlocks(
  blocks: SlackMessageBlock[] | undefined,
): SlackMessageBlock[] | undefined {
  if (blocks === undefined) return undefined;
  if (blocks.length < 1 || blocks.length > MAX_SLACK_BLOCKS) {
    throw new RangeError("Slack message blocks exceed the supported count");
  }
  if (Buffer.byteLength(JSON.stringify(blocks), "utf8") > MAX_SLACK_BLOCK_BYTES) {
    throw new RangeError("Slack message blocks exceed the supported byte size");
  }
  return blocks;
}

function validateSlackHomeBlocks(blocks: SlackHomeBlock[]): SlackHomeBlock[] {
  if (blocks.length < 1 || blocks.length > 100) {
    throw new RangeError("Slack App Home blocks exceed the supported count");
  }
  if (Buffer.byteLength(JSON.stringify(blocks), "utf8") > 48 * 1024) {
    throw new RangeError("Slack App Home blocks exceed the supported byte size");
  }
  return blocks;
}

function boundedInt(value: number | undefined, max: number, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? Math.min(value, max)
    : fallback;
}

function positiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function slackArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function slackRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function slackString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function requiredSlackString(value: unknown, field: string): string {
  const result = slackString(value);
  if (!result || result.length > 256) {
    throw new SlackBotProviderError(`invalid_${field.replaceAll(".", "_")}`);
  }
  return result;
}

function boundedSlackString(value: unknown, max: number): string {
  return slackString(value).slice(0, max);
}

function safeSlackCode(value: string): string {
  return /^[a-z0-9_.:-]{1,128}$/i.test(value) ? value : "unknown_error";
}

function safeFailureCode(error: unknown): string {
  if (error instanceof SlackBotProviderError) return safeSlackCode(error.code);
  return "local_validation_failed";
}

function slackMutationOutcomeMayBeAmbiguous(error: unknown): boolean {
  if (!(error instanceof SlackBotProviderError)) return true;
  if (error.code === "transport_error" || error.code === "invalid_response") return true;
  const httpStatus = /^http_(\d{3})$/u.exec(error.code)?.[1];
  if (!httpStatus) return false;
  const status = Number(httpStatus);
  return status === 408 || status >= 500;
}
