import { environmentsEncryptionKeyBytes } from "@opengeni/config";
import {
  hasOpenGeniSlackBotSearchScopes,
  hasOpenGeniSlackReactionScope,
} from "@opengeni/contracts";
import {
  MAX_REACTION_CONTEXT_MESSAGES,
  SlackBotProviderError,
  boundedInt,
  slackArray,
  slackHistoryRateLimited,
} from "../api";
import { projectMessage } from "../messages";
import { projectSearchChannel, projectSearchFile, projectSearchMessage } from "../projections";
import {
  type SlackReactionContextCheckpointBinding,
  assertSlackReactionCheckpointBinding,
  parseSlackReactionContextCheckpoint,
  selectSlackReactionContextMessages,
} from "../reaction-context";
import { SlackBotFiles } from "./files";
import { MAX_HISTORY_PAGE, MAX_THREAD_PAGE, responseCursor } from "./transport";
import { recordOrNull } from "@opengeni/contracts/values";

/** Slack caps `assistant.search.context` at 20 results per request. */
const MAX_SEARCH_PAGE = 20;

/** Matches the MCP input schema's cap; Slack signals its own via query_too_long. */
const MAX_SEARCH_QUERY_CHARS = 500;

/** Reading conversations: history, threads, reactions and search. @internal */
export class SlackBotHistory extends SlackBotFiles {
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
      const results = recordOrNull(payload.results);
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
