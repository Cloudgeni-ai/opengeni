import { environmentsEncryptionKeyBytes } from "@opengeni/config";
import { hasOpenGeniSlackBotIdentityScope } from "@opengeni/contracts";
import {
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
  releaseSlackBotDeleteOperationClaim,
  releaseSlackBotPostOperationClaim,
  releaseSlackBotUpdateOperationClaim,
} from "@opengeni/db";
import { createHmac } from "node:crypto";
import { sessionAvatarImageUrl } from "../session-avatar-image";
import {
  SlackBotOperationConflictError,
  SlackBotProviderError,
  type SlackPayload,
  requiredSlackString,
  safeFailureCode,
  slackArray,
  slackMutationOutcomeMayBeAmbiguous,
  slackRecord,
  slackString,
} from "./api";
import { SlackBotHistory } from "./client/history";
import {
  MAX_HISTORY_PAGE,
  MAX_THREAD_PAGE,
  type SlackBotReceipt,
  type SlackCallAuthority,
  responseCursor,
} from "./client/transport";
import {
  type SlackMessageBlock,
  slackMessageWireBlocks,
  validateSlackMessageBlocks,
} from "./messages";

export type { PreparedSlackReactionImage, DownloadedSlackReactionImage } from "./client/files";
export type { SlackBotReceipt } from "./client/transport";

const SLACK_POST_CLAIM_LEASE_MS = 30_000;

const SLACK_UPDATE_CLAIM_LEASE_MS = 30_000;

const SLACK_DELETE_CLAIM_LEASE_MS = 30_000;

/** Slack's limit on a post's custom display name. */
const SLACK_BOT_USERNAME_MAX = 80;

/** Slack refuses a post (`invalid_arguments`) whose `icon_url` is longer. */
const SLACK_BOT_ICON_URL_MAX = 255;

export type SlackBotPostIdentity = { username: string; iconUrl?: string };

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
    /** Lets a retry whose content changed finish the post an earlier attempt began. */
    acceptChangedContent?: boolean;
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
        ...(input.acceptChangedContent ? { acceptChangedContent: true } : {}),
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
          // Content that changed since then says nothing about the post Slack has.
          ...(claim.operation.requestDigest === requestDigest ? { text: input.text } : {}),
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
    text?: string;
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
        if (
          (input.text !== undefined && slackString(message.text) !== input.text) ||
          !threadMatches
        ) {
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
