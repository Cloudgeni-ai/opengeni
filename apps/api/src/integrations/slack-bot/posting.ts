import type { Settings } from "@opengeni/config";
import {
  type AccessGrant,
  type ConnectionMetadata,
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
} from "@opengeni/contracts";
import {
  grantHasAgentAttemptAuthority,
  isTrustedScheduledSlackBotSession,
  scheduledSlackBotConnectionId,
} from "@opengeni/core";
import {
  type Database,
  type PreparedBotMessage,
  freezeAgentLearningPolicy,
  getScheduledTask,
  getSession,
  getSlackBotPostOperation,
  getSlackInteractionForSession,
  prepareBotMessage,
  readPreparedBotMessage,
  recordSlackBotDirectMessage,
  recordSlackBotDirectMessageThread,
  sessionSlackBotDirectMessageChannel,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { createHash } from "node:crypto";
import { type SlackProviderAuthorization, safeFailureCode } from "./api";
import type { OpenGeniSlackBotClient } from "./client";
import {
  createOpenGeniSlackBotClient,
  createOpenGeniSlackBotInteractionClient,
} from "./create-client";
import { resolveSlackBotConnectionForTool } from "./installation";
import { safeSlackWebUrl } from "./projections";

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
