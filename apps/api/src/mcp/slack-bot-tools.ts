import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AccessGrant } from "@opengeni/contracts";
import { type ApiRouteDeps, hasPermission } from "@opengeni/core";
import {
  CARD_INSTRUCTIONS_MAX_CHARS,
  SLACK_AGENT_PROPOSE_TOOL_DESCRIPTION,
  proposeSlackAgentFromChat,
} from "../integrations/slack-agent-proposals";
import { type OpenGeniSlackBotClient } from "../integrations/slack-bot/client";
import { createOpenGeniSlackBotClient } from "../integrations/slack-bot/create-client";
import {
  prepareSlackBotPost,
  requireReadableSlackBotConversation,
  sendSlackBotPost,
} from "../integrations/slack-bot/posting";
import {
  resolveSlackBotConnectionForTool,
  slackBotToolsAvailable,
} from "../integrations/slack-bot/installation";
import {
  handOffSlackAgentChat,
  listSlackAgentChatsForSession,
  suggestSlackAgentForChat,
} from "../integrations/slack-interactions/agent-handoff";
import { uploadSlackTaskFile } from "../integrations/slack-task-file-upload";
import { AvatarInput, avatarFromToolInput } from "./session-profile-tools";
import { ToolArgumentError, ToolRefusal } from "./tool-refusal";
import { type JsonResult, authorizeFirstPartySession } from "./tool-support";

/**
 * Whether this grant could list any `slack_bot_*` tool at all: they need
 * `connections:read`, and a session lists only what its signed selection holds.
 * Lets the route skip the availability read when its answer changes nothing.
 */
export function grantMayListSlackBotTools(grant: AccessGrant): boolean {
  if (!hasPermission(grant.permissions, "connections:read")) return false;
  if (typeof grant.metadata?.["sessionId"] !== "string") return true;
  const selection = grant.metadata?.["firstPartyMcpTools"];
  return (
    Array.isArray(selection) &&
    selection.some((name) => typeof name === "string" && name.startsWith("slack_bot_"))
  );
}

/**
 * The `slackBotAvailable` fact for one first-party MCP surface. The bot tools
 * are offered only where a bot is installed or shared, like other tools that
 * are listed only when what they act on exists; selection still decides which
 * of them a session holds.
 */
export async function resolveSlackBotToolAvailability(
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
): Promise<boolean> {
  if (!grantMayListSlackBotTools(grant)) return false;
  return await slackBotToolsAvailable(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
  });
}

/**
 * Whether one JSON-RPC message's answer depends on the bot tools being
 * registered: a tool listing, or a call of a `slack_bot_*` tool. Other calls
 * answer the same either way, so the route skips the availability read.
 */
export function mcpMessageNeedsSlackBotAvailability(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  const { method, params } = message as { method?: unknown; params?: unknown };
  if (method === "tools/list") return true;
  if (method !== "tools/call") return false;
  const name =
    params && typeof params === "object" ? (params as { name?: unknown }).name : undefined;
  return typeof name === "string" && name.startsWith("slack_bot_");
}

export function slackBotFileContentResult(
  result: Awaited<ReturnType<OpenGeniSlackBotClient["fileContent"]>>,
) {
  if (!("image" in result)) {
    return {
      content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      structuredContent: {
        kind: "text" as const,
        fileId: result.file.id,
        contentType: result.contentType,
        content: result.content,
        sizeBytes: null,
        nextOffset: result.nextOffset,
      },
    };
  }
  return {
    structuredContent: {
      kind: "image" as const,
      fileId: result.file.id,
      contentType: result.image.contentType,
      content: null,
      sizeBytes: result.image.bytes.byteLength,
      nextOffset: null,
    },
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          channel: result.channel,
          file: result.file,
          contentType: result.image.contentType,
          sizeBytes: result.image.bytes.byteLength,
          receipt: result.receipt,
        }),
      },
      {
        type: "image" as const,
        mimeType: result.image.contentType,
        data: Buffer.from(result.image.bytes).toString("base64"),
      },
    ],
  };
}

const slackBotListChannelsInput = {
  connectionId: z4.string().uuid().optional(),
  cursor: z4.string().max(1024).optional(),
  limit: z4.number().int().min(1).max(200).optional(),
};

const slackBotChannelHistoryInput = {
  connectionId: z4.string().uuid().optional(),
  channelId: z4.string().min(1).max(64),
  cursor: z4.string().max(1024).optional(),
  limit: z4.number().int().min(1).max(100).optional(),
};

const slackBotThreadRepliesInput = {
  connectionId: z4.string().uuid().optional(),
  channelId: z4.string().min(1).max(64),
  threadTimestamp: z4.string().min(1).max(64),
  cursor: z4.string().max(1024).optional(),
  limit: z4.number().int().min(1).max(100).optional(),
};

const slackBotListUsersInput = {
  connectionId: z4.string().uuid().optional(),
  cursor: z4.string().max(1024).optional(),
  limit: z4.number().int().min(1).max(200).optional(),
};

const slackBotListFilesInput = {
  connectionId: z4.string().uuid().optional(),
  channelId: z4.string().min(1).max(64),
  cursor: z4.string().max(1024).optional(),
  limit: z4.number().int().min(1).max(200).optional(),
};

const slackBotFileInfoInput = {
  connectionId: z4.string().uuid().optional(),
  channelId: z4.string().min(1).max(64),
  fileId: z4.string().min(1).max(64),
  parentFileId: z4.string().min(1).max(64).optional(),
};

const slackBotFileContentInput = {
  connectionId: z4.string().uuid().optional(),
  channelId: z4.string().min(1).max(64),
  fileId: z4.string().min(1).max(64),
  parentFileId: z4.string().min(1).max(64).optional(),
  offset: z4.number().int().min(0).max(4_000_000).optional(),
};

const slackBotUploadFileInput = { fileId: z4.string().uuid(), operationId: z4.string().uuid() };

const slackAgentHandoffInput = {
  agent: z4.string().min(1).max(120),
  note: z4
    .string()
    .max(1000)
    .optional()
    .describe("Context the other agent needs; it starts a new chat and can't see this one."),
  reason: z4.string().max(500).optional().describe("Why, in a few words. Logged only."),
};

const slackAgentSuggestInput = { agent: z4.string().min(1).max(120) };

const slackAgentChatsInput = { limit: z4.number().int().min(1).max(50).optional() };

const slackAgentProposeInput = {
  name: z4.string().min(1).max(80),
  description: z4.string().min(1).max(200),
  instructions: z4.string().max(CARD_INSTRUCTIONS_MAX_CHARS).optional(),
  workspace: z4.string().min(1).max(200).optional(),
  avatar: AvatarInput.unwrap().unwrap(),
};

const slackBotPrepareMessageInput = {
  connectionId: z4.string().uuid().optional(),
  // Person ids share channelId so that a server on the previous release,
  // which allows only C/G here, refuses a direct message instead of
  // dropping an unknown field and using a schedule's saved channel.
  channelId: z4
    .string()
    .regex(/^[CGUW][A-Z0-9]{2,63}$/)
    .optional(),
  text: z4.string().min(1).max(40_000),
  threadTimestamp: z4
    .string()
    .regex(/^\d{1,20}\.\d{1,12}$/)
    .optional(),
};

const slackBotSendPreparedMessageInput = { messageId: z4.string().uuid() };

const slackBotDeleteMessageInput = {
  connectionId: z4.string().uuid().optional(),
  operationId: z4.string().uuid(),
  channelId: z4.string().min(1).max(64),
  timestamp: z4.string().min(1).max(64),
};

const slackBotFileContentOutput = {
  kind: z4.enum(["text", "image"]),
  fileId: z4.string(),
  contentType: z4.string(),
  content: z4.string().nullable(),
  sizeBytes: z4.number().int().nullable(),
  nextOffset: z4.number().int().nullable(),
};

export function registerSlackBotTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string | null,
  json: JsonResult,
  onAccountUse?: (account: string) => void,
): void {
  const connectionFor = async (connectionId?: string) => {
    const resolved = await resolveSlackBotConnectionForTool({
      db: deps.db,
      grant,
      sessionId,
      ...(connectionId ? { requestedConnectionId: connectionId } : {}),
    });
    // The account is the bot in its Slack team; several connections can hold it.
    const { slackTeamId, botId, botUserId } = resolved.metadata;
    onAccountUse?.(`${slackTeamId}:${botId}:${botUserId}`);
    return resolved;
  };
  const clientOf = (resolved: Awaited<ReturnType<typeof connectionFor>>) =>
    createOpenGeniSlackBotClient(
      {
        ...deps,
        authorizeProviderRequest: async () => {
          if (sessionId !== null)
            await authorizeFirstPartySession(
              deps,
              grant,
              sessionId,
              "session.first_party_mcp.call",
            );
          return true;
        },
      },
      resolved,
    );
  const clientFor = async (connectionId?: string) => clientOf(await connectionFor(connectionId));
  /** A conversation this chat may read, and the Slack channel that holds it. */
  const readerFor = async (
    connectionId: string | undefined,
    conversation: { channelId: string; threadTimestamp?: string },
  ) => {
    const resolved = await connectionFor(connectionId);
    const channelId = await requireReadableSlackBotConversation({
      db: deps.db,
      grant,
      sessionId,
      target: resolved,
      ...conversation,
    });
    return { client: clientOf(resolved), channelId };
  };

  server.registerTool(
    "slack_bot_list_channels",
    {
      description:
        "List public and bot-visible private Slack channels through the workspace-shared Slack bot. isMember identifies channels the bot may read/post in; the bot never joins channels automatically.",
      inputSchema: slackBotListChannelsInput,
    },
    async ({ connectionId, cursor, limit }) =>
      json(
        await (
          await clientFor(connectionId)
        ).listChannels({
          ...(cursor ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      ),
  );

  // Real-time Search requires an approved app and a trusted Slack interaction
  // action token. Generic agent calls cannot provide that interaction proof.

  server.registerTool(
    "slack_bot_channel_history",
    {
      description:
        "Read Slack channel history as the workspace-shared Slack bot. Public and private channels both require bot membership; invite the bot to private channels first.",
      inputSchema: slackBotChannelHistoryInput,
    },
    async ({ connectionId, channelId, cursor, limit }) => {
      const reader = await readerFor(connectionId, { channelId });
      return json(
        await reader.client.channelHistory({
          channelId: reader.channelId,
          ...(cursor ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
    },
  );

  server.registerTool(
    "slack_bot_thread_replies",
    {
      description:
        "Read a Slack thread as the workspace-shared Slack bot. Pass the channel ID and the parent message timestamp returned by channel history. The result includes the parent followed by its replies.",
      inputSchema: slackBotThreadRepliesInput,
    },
    async ({ connectionId, channelId, threadTimestamp, cursor, limit }) => {
      const reader = await readerFor(connectionId, { channelId, threadTimestamp });
      const thread = await reader.client.threadReplies({
        channelId: reader.channelId,
        threadTimestamp,
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      // A thread asked for by the person's id is named by it, never by the
      // direct message's conversation id.
      return json(
        reader.channelId === channelId
          ? thread
          : { ...thread, channel: { ...thread.channel, id: channelId } },
      );
    },
  );

  server.registerTool(
    "slack_bot_list_users",
    {
      description: "List Slack workspace users through the workspace-shared Slack bot.",
      inputSchema: slackBotListUsersInput,
    },
    async ({ connectionId, cursor, limit }) =>
      json(
        await (
          await clientFor(connectionId)
        ).listUsers({
          ...(cursor ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      ),
  );

  server.registerTool(
    "slack_bot_list_files",
    {
      description:
        "List Slack files and canvases shared with a channel where the workspace-shared Slack bot is already a member.",
      inputSchema: slackBotListFilesInput,
    },
    async ({ connectionId, channelId, cursor, limit }) => {
      const reader = await readerFor(connectionId, { channelId });
      return json(
        await reader.client.listFiles({
          channelId: reader.channelId,
          ...(cursor ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
    },
  );

  server.registerTool(
    "slack_bot_file_info",
    {
      description:
        "Read safe metadata for a Slack file or canvas shared with a channel where the workspace-shared Slack bot is already a member. For an embedded huddle transcript, also pass the shared canvas file ID as parentFileId so the indirect share can be verified.",
      inputSchema: slackBotFileInfoInput,
    },
    async ({ connectionId, channelId, fileId, parentFileId }) => {
      const reader = await readerFor(connectionId, { channelId });
      return json(
        await reader.client.fileInfo({
          channelId: reader.channelId,
          fileId,
          ...(parentFileId ? { parentFileId } : {}),
        }),
      );
    },
  );

  server.registerTool(
    "slack_bot_file_content",
    {
      description:
        "Read a bounded page of text or view a PNG, JPEG, or WebP image from a Slack file shared with a channel where the workspace-shared Slack bot is already a member. Use the file ID from thread replies to view images in earlier thread messages. Images are returned as viewable content, only when directly shared to a non-shared channel, up to 640 KiB; offset must be 0. For an embedded huddle transcript, also pass the shared canvas file ID as parentFileId so the channel-to-canvas-to-transcript chain can be verified. Slack may still restrict a huddle transcript body to participants; that returns huddle_transcript_requires_participant_access. Private Slack URLs and credentials are never returned. Continue with nextOffset for truncated text.",
      inputSchema: slackBotFileContentInput,
      outputSchema: slackBotFileContentOutput,
    },
    async ({ connectionId, channelId, fileId, parentFileId, offset }) => {
      const reader = await readerFor(connectionId, { channelId });
      const result = await reader.client.fileContent({
        channelId: reader.channelId,
        fileId,
        ...(parentFileId ? { parentFileId } : {}),
        ...(offset !== undefined ? { offset } : {}),
      });
      return slackBotFileContentResult(result);
    },
  );

  server.registerTool(
    "slack_bot_upload_file",
    {
      description:
        "Upload one explicitly selected retained workspace file (including generated images) into this session's existing Slack task thread as the workspace Slack bot. Use the file/artifact UUID returned by sandbox_file_publish or image generation. No channel or URL is accepted. Generate one operationId UUID per intended delivery and reuse the same operationId on every retry, including unknown outcomes; never start a replacement delivery to retry. Requires the bot's optional files:write scope: a Slack administrator must apply the bot manifest and reinstall an older bot, not connect a personal Slack account. Nonempty files up to 25 MiB; personal files stay in private task threads. Does not automatically upload files merely because they appear in a message.",
      inputSchema: slackBotUploadFileInput,
    },
    async ({ fileId, operationId }) => {
      if (!sessionId) throw new ToolRefusal("File upload requires an existing Slack task session");
      return json(
        await uploadSlackTaskFile(deps, {
          grant,
          sessionId,
          fileId,
          operationId,
          authorize: async () => {
            await authorizeFirstPartySession(
              deps,
              grant,
              sessionId,
              "session.first_party_mcp.call",
            );
          },
        }),
      );
    },
  );

  server.registerTool(
    "slack_agent_handoff",
    {
      description:
        "Pass this Slack request to the agent the person asked for by name; it answers in the same thread. After status passed_on, make your entire final response exactly NO_REPLY.",
      inputSchema: slackAgentHandoffInput,
    },
    async ({ agent, note, reason }) => {
      if (!sessionId)
        throw new ToolRefusal("Passing a request on requires a chat started from Slack");
      await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      return json(await handOffSlackAgentChat(deps, { grant, sessionId, agent, note, reason }));
    },
  );

  server.registerTool(
    "slack_agent_suggest",
    {
      description:
        "After answering yourself, name the agent that handles requests like this one; a button to ask it is added under your answer. Don't mention the suggestion.",
      inputSchema: slackAgentSuggestInput,
    },
    async ({ agent }) => {
      if (!sessionId)
        throw new ToolRefusal("Suggesting an agent requires a chat started from Slack");
      await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      return json(await suggestSlackAgentForChat(deps, { grant, sessionId, agent }));
    },
  );

  server.registerTool(
    "slack_agent_chats",
    {
      description:
        "List this agent's other recent shared chats, newest first. Read one with session_events.",
      inputSchema: slackAgentChatsInput,
    },
    async ({ limit }) => {
      if (!sessionId) throw new ToolRefusal("Listing agent chats requires an agent's chat");
      await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      return json(await listSlackAgentChatsForSession(deps, { grant, sessionId, limit }));
    },
  );

  server.registerTool(
    "slack_agent_propose",
    {
      description: SLACK_AGENT_PROPOSE_TOOL_DESCRIPTION,
      inputSchema: slackAgentProposeInput,
    },
    async ({ name, description, instructions, workspace, avatar }) => {
      if (!sessionId)
        throw new ToolRefusal("Proposing an agent requires a chat started from Slack");
      await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      const exactAvatar = avatarFromToolInput(avatar);
      if (!exactAvatar) throw new ToolArgumentError("An icon is required");
      return json(
        await proposeSlackAgentFromChat(deps, {
          grant,
          sessionId,
          proposal: { name, description, instructions, workspace, avatar: exactAvatar },
        }),
      );
    },
  );

  // All accepted work uses the same selected bot capability. A server-owned
  // prepared message ID is the durable delivery identity; legacy schedules can
  // still use their saved destination as a default.
  const authorizeBotPost = async () => {
    if (sessionId === null) {
      throw new ToolRefusal("Bot posting requires a chat");
    }
    await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
  };
  server.registerTool(
    "slack_bot_prepare_message",
    {
      description:
        "Prepare a message as the workspace Slack bot, never as a personal Slack account. Supply channelId (a person's user ID sends them a direct message) and, if multiple bots are available, connectionId. Scheduled and interactive work use the same capability. Older schedules may omit both to use their saved destination. Nothing is sent until slack_bot_send_prepared_message is called with the returned messageId. Reuse that messageId for retries. Bot membership and organization sharing are checked when sending.",
      inputSchema: slackBotPrepareMessageInput,
    },
    async ({ text, threadTimestamp, channelId, connectionId }) => {
      await authorizeBotPost();
      const userId = channelId && /^[UW]/.test(channelId) ? channelId : undefined;
      return json(
        await prepareSlackBotPost({
          db: deps.db,
          grant,
          sessionId,
          text,
          ...(userId
            ? {
                userId,
                settings: deps.settings,
                ...(deps.slackFetch ? { slackFetch: deps.slackFetch } : {}),
                authorizeProviderRequest: authorizeBotPost,
              }
            : channelId
              ? { channelId }
              : {}),
          ...(connectionId ? { connectionId } : {}),
          ...(threadTimestamp ? { threadTimestamp } : {}),
        }),
      );
    },
  );
  server.registerTool(
    "slack_bot_send_prepared_message",
    {
      description:
        "Send a message prepared by slack_bot_prepare_message in this chat, exactly as saved, as the workspace Slack bot. If a send is interrupted or its outcome is unclear, retry with the same messageId: the send checks Slack and never posts the same message twice. Do not prepare a new message just to retry.",
      inputSchema: slackBotSendPreparedMessageInput,
    },
    async ({ messageId }) => {
      await authorizeBotPost();
      const { channelId, ...sent } = await sendSlackBotPost({
        db: deps.db,
        settings: deps.settings,
        grant,
        sessionId,
        messageId,
        ...(deps.slackFetch ? { slackFetch: deps.slackFetch } : {}),
        authorizeProviderRequest: authorizeBotPost,
      });
      // A direct message is reported by the person's id; never pass on a
      // conversation id that names one.
      return json(channelId?.startsWith("D") ? sent : { channelId, ...sent });
    },
  );

  server.registerTool(
    "slack_bot_delete_message",
    {
      description:
        "Delete a message authored by the workspace-shared Slack bot. Pass the channel ID and exact message timestamp returned by a prior post or channel/thread read. Generate one operationId UUID per intended deletion and reuse it on every retry, including after an unknown outcome. Slack refuses deletion of messages not authored by this bot.",
      inputSchema: slackBotDeleteMessageInput,
    },
    async ({ connectionId, operationId, channelId, timestamp }) =>
      json(
        await (await clientFor(connectionId)).deleteMessage({ operationId, channelId, timestamp }),
      ),
  );
}
