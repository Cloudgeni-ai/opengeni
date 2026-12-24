import type { AccessGrant, FileResourceRef } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  acceptSessionUserMessage,
  controlHumanSessionWorkstream,
  hasPermission,
} from "@opengeni/core";
import {
  type SlackInteraction,
  type SlackInteractionInboxEntry,
  acceptSessionHumanInputResponse,
  findSlackBotDirectMessageThread,
  getSlackBotUserLink,
  getSlackInteractionForSession,
  getSlackPrivateSessionOwnerSubjectId,
  getVisibleSessionAudience,
  listSessionHumanInputRequests,
  reopenSlackInteractionDelivery,
  resolveSlackTargetAuthority,
  sharedOrganizationSlackBots,
  slackBotDirectMessageSendPending,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import { openSlackAgentIdFromSubject } from "../slack-open-agents";
import { slackReadableRequestText } from "../slack-request-text";
import type { SlackRouteTenancy } from "../slack-routing";
import { humanInputResponse, slackSecretAnswerRefusalText } from "./block-actions";
import { noticeSlackChannelChatIsPrivate, requireSlackChatWriter } from "./channel-chat-access";
import { isSecretUseApprovalCard } from "./control-cards";
import {
  SlackInteractionPermanentError,
  SlackInteractionRetryableError,
  withSlackAllowanceAdmissionNotice,
} from "./errors";
import {
  isSlackStopText,
  prepareSlackInvocationEntry,
  slackInvocationPreparedMessage,
  slackMentionedUserNames,
  slackTextAfterBotMention,
} from "./invocation-context";
import { linkUrl, slackSessionUrl } from "./links";
import { remountSlackReactionTaskForSession } from "./reactions";
import { showSlackStartMessageStopped } from "./start-message";
import { deterministicUuid } from "../../deterministic-uuid";
import {
  INBOX_MAX_ATTEMPTS,
  type PreparedSlackReactionTask,
  SLACK_INTERACTION_BOT_SUBJECT_ID,
  hasSecretQuestion,
  slackChannelIsDirectMessage,
  withCatalogSettings,
} from "./text";

/** How long a recent bot post to a person may hold back a reply in their direct message. */
const DIRECT_MESSAGE_SEND_SETTLE_MS = 2 * 60_000;

/**
 * A reply in the thread of a direct message an agent sent as the bot goes to
 * the chat that sent it, from the person it was sent to, under the checks any
 * message continuing a chat passes: their linked identity, their access to the
 * chat's workspace, and to the chat itself, and the bot still serving that
 * workspace. A refused reply says so in the thread; a reply from anyone else,
 * is dropped. Only a message the person wrote counts as a reply: a shortcut on
 * a message there takes its usual path. A reply that arrives before a send
 * just made to the person has recorded its thread waits for it, for the
 * inbox's retries, then is handled as before. False when no chat sent the
 * thread's direct message.
 */
export async function continueSlackBotDirectMessageThread(
  deps: ApiRouteDeps,
  client: Awaited<ReturnType<typeof createOpenGeniSlackBotInteractionClient>>,
  home: SlackRouteTenancy,
  botUserId: string,
  entry: SlackInteractionInboxEntry,
): Promise<boolean> {
  if (entry.triggerKind !== "thread_reply" && entry.triggerKind !== "app_mention") return false;
  if (!entry.slackThreadTs || !slackChannelIsDirectMessage(entry.slackChannelId)) return false;
  const sent = await findSlackBotDirectMessageThread(deps.db, {
    ...home,
    connectionId: entry.connectionId,
    slackChannelId: entry.slackChannelId,
    slackThreadTs: entry.slackThreadTs,
  });
  if (!sent) {
    if (
      entry.attemptCount < INBOX_MAX_ATTEMPTS &&
      (await slackBotDirectMessageSendPending(deps.db, {
        ...home,
        connectionId: entry.connectionId,
        slackUserId: entry.slackUserId,
        slackChannelId: entry.slackChannelId,
        slackThreadTs: entry.slackThreadTs,
        since: new Date(Date.now() - DIRECT_MESSAGE_SEND_SETTLE_MS),
      }))
    ) {
      throw new SlackInteractionRetryableError("slack_bot_direct_message_send_pending");
    }
    return false;
  }
  if (sent.slackUserId !== entry.slackUserId) return true;
  const inThread = { channelId: entry.slackChannelId, threadTimestamp: entry.slackThreadTs };
  const link = await getSlackBotUserLink(
    deps.db,
    home.workspaceId,
    entry.connectionId,
    entry.slackUserId,
  );
  if (!link) {
    await client.postMessage({
      operationId: deterministicUuid(`slack-link:${entry.id}`),
      ...inThread,
      text: `Link your Slack identity to Opengeni, then resend your reply in this thread: ${linkUrl(deps, entry, entry.createdAt.getTime())}.`,
    });
    return true;
  }
  let grant: AccessGrant;
  try {
    grant = await slackBotDirectMessageReplyAuthority(deps, home, entry, sent, link.subjectId);
  } catch (error) {
    if (error instanceof SlackInteractionPermanentError) {
      await client.postMessage({
        operationId: deterministicUuid(`slack-dm-reply-refused:${entry.id}`),
        ...inThread,
        text: "This reply couldn't be added to the chat that messaged you.",
      });
    }
    throw error;
  }
  const attachments = entry.hasFiles
    ? await slackBotDirectMessageReplyAttachments(deps, client, entry, sent, grant)
    : { resources: [], attachments: [], omissionCodes: [], omittedCount: 0 };
  const readable = slackReadableRequestText(
    entry.text,
    botUserId,
    await slackMentionedUserNames(client, entry.text, botUserId),
  );
  const prepared = slackInvocationPreparedMessage(
    deps,
    { ...entry, text: readable.text },
    attachments,
    [
      `Slack reply from ${entry.slackUserId} in the thread of the direct message this chat sent them as the bot (channelId ${entry.slackUserId}, threadTimestamp ${entry.slackThreadTs}).`,
      readable.modelContext,
    ]
      .filter(Boolean)
      .join("\n\n"),
  );
  await withSlackAllowanceAdmissionNotice(
    deps,
    entry,
    { slackChannelId: entry.slackChannelId, slackThreadTs: entry.slackThreadTs },
    async () => {
      await acceptSessionUserMessage(
        await withCatalogSettings(deps, grant, prepared.entry),
        grant,
        sent.sessionWorkspaceId,
        sent.sessionId,
        {
          text: prepared.entry.text,
          ...(prepared.modelContext ? { modelContext: prepared.modelContext } : {}),
          resources: attachments.resources,
          clientEventId: `slack:${entry.providerEventId}`,
          surface: "slack",
        },
      );
    },
  );
  return true;
}

/**
 * Files attached to a reply join the chat with the chat's own audience, as in
 * any continued Slack thread: private to the person in their private Slack
 * chat or their Only-me chat (only its owner may add to it), the workspace's
 * in a shared chat. A chat the person cannot see is told they were left out.
 */
async function slackBotDirectMessageReplyAttachments(
  deps: ApiRouteDeps,
  client: Awaited<ReturnType<typeof createOpenGeniSlackBotInteractionClient>>,
  entry: SlackInteractionInboxEntry,
  sent: { sessionWorkspaceId: string; sessionId: string },
  grant: AccessGrant,
): Promise<PreparedSlackReactionTask> {
  const slackOwner = await getSlackPrivateSessionOwnerSubjectId(
    deps.db,
    sent.sessionWorkspaceId,
    sent.sessionId,
  );
  const audience =
    slackOwner === null
      ? await getVisibleSessionAudience(deps.db, sent.sessionWorkspaceId, sent.sessionId)
      : null;
  // Only its owner may add to an Only-me chat, so the files stay theirs.
  const privateOwnerSubjectId =
    slackOwner ?? (audience?.visibility === "user_private" ? audience.ownerSubjectId : null);
  if (
    (slackOwner === null && audience === null) ||
    (privateOwnerSubjectId !== null && privateOwnerSubjectId !== grant.subjectId)
  ) {
    return {
      resources: [],
      attachments: [],
      omissionCodes: ["attachment_unavailable"],
      omittedCount: 1,
    };
  }
  const prepared = await prepareSlackInvocationEntry(
    deps,
    client,
    entry,
    { accountId: grant.accountId, workspaceId: sent.sessionWorkspaceId },
    undefined,
    { privateOwnerSubjectId, recordedThreadContext: async () => null },
  );
  return await remountSlackReactionTaskForSession(
    deps,
    sent.sessionWorkspaceId,
    sent.sessionId,
    prepared.attachments,
  );
}

/** The replier's authority to add to the chat that sent them a direct message. */
async function slackBotDirectMessageReplyAuthority(
  deps: ApiRouteDeps,
  home: SlackRouteTenancy,
  entry: SlackInteractionInboxEntry,
  sent: { sessionWorkspaceId: string; sessionId: string },
  subjectId: string,
): Promise<AccessGrant> {
  // A chat in a workspace the bot is shared with hears back only while it is.
  if (sent.sessionWorkspaceId !== home.workspaceId) {
    const shares = await sharedOrganizationSlackBots(deps.db, {
      accountId: home.accountId,
      workspaceId: sent.sessionWorkspaceId,
    });
    if (
      !shares.some(
        (share) =>
          share.connectionId === entry.connectionId && share.homeWorkspaceId === home.workspaceId,
      )
    ) {
      throw new SlackInteractionPermanentError("slack_bot_share_revoked");
    }
  }
  const grant = await resolveSlackTargetAuthority(deps.db, {
    subjectId,
    targetAccountId: home.accountId,
    targetWorkspaceId: sent.sessionWorkspaceId,
  });
  if (!grant) throw new SlackInteractionPermanentError("identity_access_revoked");
  if (!hasPermission(grant.permissions, "sessions:control")) {
    throw new SlackInteractionPermanentError("sessions_control_denied");
  }
  // An open agent's chat continues only as the agent (see slack-open-agents.ts).
  const origin = await getSlackInteractionForSession(deps.db, {
    accountId: grant.accountId,
    workspaceId: sent.sessionWorkspaceId,
    sessionId: sent.sessionId,
  });
  if (openSlackAgentIdFromSubject(origin?.owningSubjectId)) {
    throw new SlackInteractionPermanentError("session_owner_mismatch");
  }
  // The chat's own rules decide who may add to it: an Only-me chat, or one a
  // private Slack conversation started, takes messages only from its owner.
  await requireSlackChatWriter(deps, grant, sent.sessionId, "session.steer");
  return grant;
}

export async function continueSlackSession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  interaction: SlackInteraction,
  entry: SlackInteractionInboxEntry,
  resources: FileResourceRef[] = [],
  options: {
    modelContext?: string | null;
    botUserId?: string | null;
    open?: boolean;
    /** The text to read an answer to a pending question from; defaults to the message text. */
    answerText?: string;
  } = {},
) {
  if (
    !interaction.sessionId ||
    (interaction.visibility === "private" && interaction.owningSubjectId !== grant.subjectId)
  ) {
    throw new SlackInteractionPermanentError("session_owner_mismatch");
  }
  if (options.open) {
    // An open chat runs unattended: nothing waits on a person, and Stop is a
    // member's control in Opengeni, so every message is a new message.
    if (interaction.owningSubjectId !== grant.subjectId) {
      throw new SlackInteractionPermanentError("session_owner_mismatch");
    }
    await reopenSlackInteractionDelivery(deps.db, interaction);
    await withSlackAllowanceAdmissionNotice(deps, entry, interaction, async () => {
      await acceptSessionUserMessage(
        await withCatalogSettings(deps, grant, entry),
        grant,
        interaction.workspaceId,
        interaction.sessionId!,
        {
          text: entry.text,
          ...(options.modelContext ? { modelContext: options.modelContext } : {}),
          resources,
          clientEventId: `slack:${entry.providerEventId}`,
          surface: "slack",
        },
      );
    });
    return;
  }
  const sessionId = interaction.sessionId;
  const stop = isSlackStopText(entry.text, options.botUserId ?? null);
  // Who may continue the chat is settled before anything about it changes:
  // its delivery to the thread, a pending question, or its messages.
  if (!hasPermission(grant.permissions, "sessions:control")) {
    throw new SlackInteractionPermanentError("sessions_control_denied");
  }
  await requireSlackChatWriter(deps, grant, sessionId, stop ? "session.control" : "session.append");
  await reopenSlackInteractionDelivery(deps.db, interaction);
  // In a channel thread the bot is addressed by a leading mention; controls
  // and answers read what follows it.
  const addressedText = slackTextAfterBotMention(entry.text, options.botUserId ?? null);
  if (stop) {
    await controlHumanSessionWorkstream(
      deps,
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: grant.subjectId,
        sessionId: interaction.sessionId,
      },
      {
        action: "pause",
        clientEventId: deterministicUuid(`slack-stop:${entry.providerEventId}`),
        reason: "Stopped from the originating Slack thread",
      },
    );
    await showSlackStartMessageStopped(deps, grant, interaction, entry);
    return;
  }
  // Opengeni's own secret-use approval cards are answered only in the
  // Opengeni card, by the signed-in person, and never block the thread: a
  // reply while one is pending is an ordinary answer or message.
  const pending = (
    await listSessionHumanInputRequests(deps.db, interaction.workspaceId, interaction.sessionId, {
      status: "pending",
      limit: 20,
    })
  ).filter((request) => !isSecretUseApprovalCard(request));
  // A secret is answered only in the Opengeni card, which saves it to a vault.
  // While one is pending, a thread reply is neither an answer nor a message:
  // it may be the pasted secret itself (AC-5).
  if (pending.some((request) => hasSecretQuestion(request.questions))) {
    const client = await createOpenGeniSlackBotInteractionClient(deps, {
      accountId: entry.accountId,
      workspaceId: entry.workspaceId,
      connectionId: entry.connectionId,
      subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
    });
    await client.postMessage({
      operationId: deterministicUuid(`slack-secret-reply-refused:${entry.id}`),
      channelId: interaction.slackChannelId,
      threadTimestamp: interaction.slackThreadTs,
      text: slackSecretAnswerRefusalText(
        slackSessionUrl(deps, interaction.workspaceId, interaction.sessionId),
      ),
    });
    return;
  }
  if (pending.length === 1) {
    const response = humanInputResponse(
      pending[0]!.questions,
      options.answerText === undefined
        ? addressedText
        : slackTextAfterBotMention(options.answerText, options.botUserId ?? null),
    );
    if (response) {
      await requireSlackChatWriter(deps, grant, sessionId, "session.human_input.write");
      const accepted = await acceptSessionHumanInputResponse(deps.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: interaction.sessionId,
        requestId: pending[0]!.id,
        response,
        respondedBy: grant.subjectId,
        clientEventId: `slack:${entry.providerEventId}`,
      });
      if (accepted.action === "accepted" || accepted.action === "completed") {
        if (accepted.events.length > 0) {
          await publishDurableSessionEvents(
            deps.bus,
            grant.workspaceId,
            interaction.sessionId,
            accepted.events,
          );
        }
        if (accepted.workflowWakeRevision !== null) {
          await deps.workflowClient.signalApprovalDecision({
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            sessionId: interaction.sessionId,
            eventId: accepted.events[0]?.id ?? pending[0]!.id,
            workflowId: `session-${interaction.sessionId}`,
            workflowWakeRevision: accepted.workflowWakeRevision,
          });
        }
        const committedOutcome = accepted.request.response?.outcome;
        if (committedOutcome === "answered" || committedOutcome === "skipped") {
          await noticeSlackChannelChatIsPrivate(deps, interaction, entry);
          return;
        }
      }
    }
  }
  await withSlackAllowanceAdmissionNotice(deps, entry, interaction, async () => {
    await acceptSessionUserMessage(
      await withCatalogSettings(deps, grant, entry),
      grant,
      interaction.workspaceId,
      sessionId,
      {
        text: entry.text,
        ...(options.modelContext ? { modelContext: options.modelContext } : {}),
        resources,
        clientEventId: `slack:${entry.providerEventId}`,
        surface: "slack",
      },
    );
  });
  await noticeSlackChannelChatIsPrivate(deps, interaction, entry);
}
