import { type Settings, environmentsEncryptionKeyBytes } from "@opengeni/config";
import {
  type ConnectionMetadata,
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  OPENGENI_SLACK_BOT_REQUIRED_SCOPES,
  OPENGENI_SLACK_FILE_UPLOAD_REQUIRED_SCOPE,
  type OpenGeniSlackBotConnectionMetadata,
  hasOpenGeniSlackBotIdentityScope,
  hasOpenGeniSlackBotSearchScopes,
  hasOpenGeniSlackFileUploadScope,
  hasOpenGeniSlackReactionScope,
} from "@opengeni/contracts";
import { openGeniSlackBotMetadata, requireOpenGeniSlackBotConnection } from "@opengeni/core";
import {
  type Database,
  buildConnectionTokenResolver,
  buildSlackApiRateLimiter,
  claimSlackBotDeleteOperation,
  claimSlackBotPostOperation,
  claimSlackBotUpdateOperation,
  completeSlackBotDeleteOperation,
  completeSlackBotPostOperation,
  completeSlackBotUpdateOperation,
  getSessionBotIdentity,
  getSlackAgentForSession,
  markSlackBotDeleteOperationProviderStarted,
  markSlackBotPostOperationProviderStarted,
  recordAuditEvent,
  releaseSlackBotDeleteOperationClaim,
  releaseSlackBotPostOperationClaim,
  releaseSlackBotUpdateOperationClaim,
  setConnectionStatus,
} from "@opengeni/db";
import { type FetchLike, readResponseBodyBounded } from "@opengeni/network";
import { createHmac } from "node:crypto";
import { sessionAvatarImageUrl } from "../session-avatar-image";
import {
  MAX_REACTION_CONTEXT_MESSAGES,
  SLACK_API_BASE,
  SLACK_TIMEOUT_MS,
  type SlackBotContext,
  SlackBotOperationConflictError,
  SlackBotProviderError,
  type SlackFilesListPage,
  type SlackPayload,
  type SlackProviderAuthorization,
  boundedInt,
  boundedSlackString,
  nullableBoundedSlackString,
  requiredSlackString,
  safeFailureCode,
  slackApiFetchWithHeaders,
  slackArray,
  slackHistoryRateLimited,
  slackMutationOutcomeMayBeAmbiguous,
  slackRecord,
  slackRetryAfterMs,
  slackString,
} from "./api";
import {
  SLACK_FILE_CONTENT_PAGE_CHARS,
  SLACK_FILE_RESPONSE_MAX_BYTES,
  SLACK_MCP_IMAGE_MAX_BYTES,
  SLACK_REACTION_IMAGE_MAX_BYTES,
  SLACK_REACTION_IMAGE_MIME_TYPES,
  assertPrivateSlackFileUrl,
  authorizeSlackSharedImageRead,
  createSlackFilesListCursor,
  embeddedHuddleTranscription,
  embeddedSlackFileIds,
  fileIsSharedToChannel,
  isSlackOwnedInteractiveFileRedirect,
  isSupportedSlackTextContentType,
  nextSlackFilesListPage,
  normalizedContentType,
  parentReferencesSlackFile,
  privateSlackFileUrl,
  projectFile,
  resolveSlackFilesListPage,
  slackFileSharedToThread,
  slackFileUploadUrl,
  sniffSlackReactionImageMime,
  validateSlackMcpImage,
} from "./files";
import {
  type SlackHomeBlock,
  type SlackMessageBlock,
  projectMessage,
  slackMessageWireBlocks,
  validateSlackHomeBlocks,
  validateSlackMessageBlocks,
} from "./messages";
import {
  assertSlackPrivateTaskRecipient,
  projectChannel,
  projectSearchChannel,
  projectSearchFile,
  projectSearchMessage,
  projectSlackTaskPolicyUser,
  projectUser,
} from "./projections";
import {
  type SlackReactionContextCheckpointBinding,
  assertSlackReactionCheckpointBinding,
  parseSlackReactionContextCheckpoint,
  selectSlackReactionContextMessages,
} from "./reaction-context";

const MAX_CHANNEL_PAGE = 200;

const MAX_HISTORY_PAGE = 100;

const MAX_THREAD_PAGE = 100;

const MAX_USER_PAGE = 200;

/** Slack caps `assistant.search.context` at 20 results per request. */
const MAX_SEARCH_PAGE = 20;

/** Matches the MCP input schema's cap; Slack signals its own via query_too_long. */
const MAX_SEARCH_QUERY_CHARS = 500;

const SLACK_POST_CLAIM_LEASE_MS = 30_000;

const MAX_SLACK_POST_RECONCILIATION_PAGES = 8;

const SLACK_UPDATE_CLAIM_LEASE_MS = 30_000;

const SLACK_DELETE_CLAIM_LEASE_MS = 30_000;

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

export type SlackBotReceipt = {
  credentialRole: typeof OPENGENI_SLACK_BOT_CREDENTIAL_ROLE;
  credentialLabel: typeof OPENGENI_SLACK_BOT_CREDENTIAL_LABEL;
  connectionId: string;
  slackTeamId: string;
  operation: SlackBotOperation;
  operationId?: string;
  clientMessageId?: string;
};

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

type SlackCallAuthority = Readonly<{ operation: SlackBotOperation }>;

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

/** Slack's limit on a post's custom display name. */
const SLACK_BOT_USERNAME_MAX = 80;

/** Slack refuses a post (`invalid_arguments`) whose `icon_url` is longer. */
const SLACK_BOT_ICON_URL_MAX = 255;

export type SlackBotPostIdentity = { username: string; iconUrl?: string };

/** Authorized Slack API calls for one installation, their audit records and the channel checks every operation starts with. @internal */
class SlackBotTransport {
  private readonly resolveCredential: ReturnType<typeof buildConnectionTokenResolver>;
  private readonly rateLimit: ReturnType<typeof buildSlackApiRateLimiter>;

  constructor(
    protected readonly db: Database,
    protected readonly settings: Settings,
    protected readonly connection: ConnectionMetadata,
    protected readonly metadata: OpenGeniSlackBotConnectionMetadata,
    protected readonly context: SlackBotContext,
    protected readonly fetchImpl: FetchLike = fetch,
    private readonly authorizeProviderRequest?: SlackProviderAuthorization,
    private readonly authorizeBotAccess?: (method: string) => Promise<boolean | void>,
  ) {
    this.resolveCredential = buildConnectionTokenResolver(db, settings);
    this.rateLimit = buildSlackApiRateLimiter(db, settings);
  }

  protected historyPageLimit(approvedLimit: number): number {
    return this.settings.slackAccessMode === "full" ? approvedLimit : 15;
  }

  protected postReconciliationPageLimit(): number {
    // Ambiguous writes stay unknown when the one bounded pilot page cannot
    // prove the provider identity. Never crawl or resend an unknown message.
    return this.settings.slackAccessMode === "full" ? MAX_SLACK_POST_RECONCILIATION_PAGES : 1;
  }

  protected async requireMemberChannel(headers: SlackCallAuthority, channelId: string) {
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

  protected async requireActiveNonSharedMemberChannel(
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

  protected async call(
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

  protected async withAudit<T extends Record<string, unknown>>(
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

  protected async headersFor(operation: SlackBotOperation): Promise<SlackCallAuthority> {
    return Object.freeze({ operation });
  }

  protected async headersForDestination(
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

  protected receipt(operation: SlackBotOperation, operationId?: string): SlackBotReceipt {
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

  protected async recordAudit(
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

  protected auditMetadata(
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

/** Channels, people, direct messages and the views Slack shows them. @internal */
class SlackBotDirectory extends SlackBotTransport {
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

  protected async openConversationWith(headers: SlackCallAuthority, user: string) {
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
}

/** Files shared in Slack: uploads, listings and private downloads. @internal */
class SlackBotFiles extends SlackBotDirectory {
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
}

/** Reading conversations: history, threads, reactions and search. @internal */
class SlackBotHistory extends SlackBotFiles {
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
}

export class OpenGeniSlackBotClient extends SlackBotHistory {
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
}

function responseCursor(payload: SlackPayload): string | null {
  return boundedSlackString(slackRecord(payload.response_metadata)?.next_cursor, 1_024) || null;
}
