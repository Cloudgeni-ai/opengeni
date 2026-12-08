import { and, asc, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import { withRlsContext, type Database } from "./database";
import * as schema from "./schema";

/**
 * Direct messages agents send to people as the Slack bot. Rows live with the
 * bot connection's (home) workspace, where Slack events for it arrive; the
 * sending chat is named by session and may live in a workspace sharing the bot.
 */
type HomeScope = { accountId: string; workspaceId: string };

export type SlackBotDirectMessageIdentity = HomeScope & {
  connectionId: string;
  messageId: string;
  sessionWorkspaceId: string;
  sessionId: string;
  slackUserId: string;
};

/** Record a prepared direct message and the person's Slack name. */
export async function recordSlackBotDirectMessage(
  db: Database,
  input: SlackBotDirectMessageIdentity & { slackUserName: string | null },
): Promise<void> {
  await withRlsContext(db, input, async (tx) => {
    await tx
      .insert(schema.slackBotDirectMessages)
      .values(directMessageValues(input, { slackUserName: input.slackUserName }))
      .onConflictDoNothing({ target: schema.slackBotDirectMessages.messageId });
  });
}

/**
 * Record where a direct message was posted: the bot's conversation with the
 * person and the thread a reply arrives in. Idempotent; a message prepared by
 * a server without this table is recorded here without a name.
 */
export async function recordSlackBotDirectMessageThread(
  db: Database,
  input: SlackBotDirectMessageIdentity & { slackChannelId: string; slackThreadTs: string },
): Promise<void> {
  await withRlsContext(db, input, async (tx) => {
    await tx
      .insert(schema.slackBotDirectMessages)
      .values(
        directMessageValues(input, {
          slackChannelId: input.slackChannelId,
          slackThreadTs: input.slackThreadTs,
        }),
      )
      .onConflictDoUpdate({
        target: schema.slackBotDirectMessages.messageId,
        set: {
          slackChannelId: input.slackChannelId,
          slackThreadTs: input.slackThreadTs,
          updatedAt: sql`now()`,
        },
        setWhere: isNull(schema.slackBotDirectMessages.slackChannelId),
      });
  });
}

/** The person a prepared direct message of this chat goes to, or null. */
export async function readSlackBotDirectMessageRecipient(
  db: Database,
  input: HomeScope & { messageId: string; sessionId: string },
): Promise<{ slackUserId: string; slackUserName: string | null } | null> {
  return await withRlsContext(db, input, async (tx) => {
    const [row] = await tx
      .select({
        slackUserId: schema.slackBotDirectMessages.slackUserId,
        slackUserName: schema.slackBotDirectMessages.slackUserName,
      })
      .from(schema.slackBotDirectMessages)
      .where(
        and(
          eq(schema.slackBotDirectMessages.workspaceId, input.workspaceId),
          eq(schema.slackBotDirectMessages.messageId, input.messageId),
          eq(schema.slackBotDirectMessages.sessionId, input.sessionId),
        ),
      )
      .limit(1);
    return row ?? null;
  });
}

/** The chat whose direct message started this thread (the first one, if several posted in it). */
export async function findSlackBotDirectMessageThread(
  db: Database,
  input: HomeScope & { connectionId: string; slackChannelId: string; slackThreadTs: string },
): Promise<{ sessionWorkspaceId: string; sessionId: string; slackUserId: string } | null> {
  return await withRlsContext(db, input, async (tx) => {
    const [row] = await tx
      .select({
        sessionWorkspaceId: schema.slackBotDirectMessages.sessionWorkspaceId,
        sessionId: schema.slackBotDirectMessages.sessionId,
        slackUserId: schema.slackBotDirectMessages.slackUserId,
      })
      .from(schema.slackBotDirectMessages)
      .where(
        and(
          eq(schema.slackBotDirectMessages.workspaceId, input.workspaceId),
          eq(schema.slackBotDirectMessages.connectionId, input.connectionId),
          eq(schema.slackBotDirectMessages.slackChannelId, input.slackChannelId),
          eq(schema.slackBotDirectMessages.slackThreadTs, input.slackThreadTs),
        ),
      )
      .orderBy(asc(schema.slackBotDirectMessages.createdAt))
      .limit(1);
    return row ?? null;
  });
}

/**
 * Whether the bot may have just posted to this person a message whose thread
 * isn't recorded yet: a recent post to them still in flight or with an unknown
 * outcome, or one posted as this very thread. Slack shows the message before
 * the send records its thread, so a reply there can arrive first.
 */
export async function slackBotDirectMessageSendPending(
  db: Database,
  input: HomeScope & {
    connectionId: string;
    slackUserId: string;
    slackChannelId: string;
    slackThreadTs: string;
    since: Date;
  },
): Promise<boolean> {
  return await withRlsContext(db, input, async (tx) => {
    const operations = schema.slackBotPostOperations;
    const [row] = await tx
      .select({ id: operations.id })
      .from(operations)
      .where(
        and(
          eq(operations.workspaceId, input.workspaceId),
          eq(operations.connectionId, input.connectionId),
          eq(operations.targetKind, "user"),
          eq(operations.targetId, input.slackUserId),
          gt(operations.updatedAt, input.since),
          or(
            ne(operations.status, "completed"),
            and(
              eq(operations.slackChannelId, input.slackChannelId),
              eq(operations.slackMessageTimestamp, input.slackThreadTs),
            ),
          ),
        ),
      )
      .limit(1);
    return row !== undefined;
  });
}

/**
 * The bot's direct-message conversation holding a thread this chat recorded,
 * named by that conversation or by the person it is with; null when this chat
 * recorded no such thread.
 */
export async function sessionSlackBotDirectMessageChannel(
  db: Database,
  input: HomeScope & {
    connectionId: string;
    sessionId: string;
    slackThreadTs: string;
    conversation: { slackChannelId: string } | { slackUserId: string };
  },
): Promise<string | null> {
  return await withRlsContext(db, input, async (tx) => {
    const [row] = await tx
      .select({ slackChannelId: schema.slackBotDirectMessages.slackChannelId })
      .from(schema.slackBotDirectMessages)
      .where(
        and(
          eq(schema.slackBotDirectMessages.workspaceId, input.workspaceId),
          eq(schema.slackBotDirectMessages.connectionId, input.connectionId),
          eq(schema.slackBotDirectMessages.sessionId, input.sessionId),
          eq(schema.slackBotDirectMessages.slackThreadTs, input.slackThreadTs),
          "slackChannelId" in input.conversation
            ? eq(schema.slackBotDirectMessages.slackChannelId, input.conversation.slackChannelId)
            : eq(schema.slackBotDirectMessages.slackUserId, input.conversation.slackUserId),
        ),
      )
      .limit(1);
    return row?.slackChannelId ?? null;
  });
}

function directMessageValues(
  input: SlackBotDirectMessageIdentity,
  extra: Partial<typeof schema.slackBotDirectMessages.$inferInsert>,
): typeof schema.slackBotDirectMessages.$inferInsert {
  return {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    connectionId: input.connectionId,
    messageId: input.messageId,
    sessionWorkspaceId: input.sessionWorkspaceId,
    sessionId: input.sessionId,
    slackUserId: input.slackUserId,
    ...extra,
  };
}
