import {
  type AccessGrant,
  type FileResourceRef,
  hasOpenGeniSlackReactionScope,
  resolveWorkspaceSlackReactionSummonSettings,
  workspaceSlackReactionChannelAllowed,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  acceptSessionUserMessage,
  createSessionForRequest,
  hasPermission,
} from "@opengeni/core";
import {
  type SlackInteraction,
  type SlackInteractionInboxEntry,
  bindSlackInteractionSession,
  getConnectionMetadata,
  getLatestSessionModelForSubject,
  getOrCreateSlackInteraction,
  getSession,
  getSessionEventByClientEventId,
  getSlackBotUserLink,
  getSlackInteractionByClientEventId,
  getSlackInteractionByConnectionRoute,
  getWorkspace,
  reopenSlackInteractionDelivery,
  resolveSlackTargetAuthority,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { type OpenGeniSlackBotClient } from "../slack-bot/client";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import { prepareSlackMessageAttachments, slackReactionAttachmentManifest } from "./attachments";
import { noticeSlackChannelChatIsPrivate, requireSlackChatWriter } from "./channel-chat-access";
import {
  SlackInteractionPermanentError,
  SlackInteractionRetryableError,
  slackAdmissionFailureText,
  withSlackAllowanceAdmissionNotice,
} from "./errors";
import {
  SLACK_FILE_CONTEXT_GUIDANCE,
  requireSlackInteractionMatchesTarget,
  slackContextMessageLine,
  slackOtherDeploymentModelContext,
} from "./invocation-context";
import { slackNewSessionDefaults } from "./new-session-defaults";
import {
  postSlackRouteRefusal,
  resolveSlackRouteForEntry,
  routedWorkspaceLabelFor,
} from "./route-choice";
import { SLACK_SESSION_INSTRUCTIONS, withSlackPreviousContinuationCopy } from "./session-policy";
import { acknowledgeSlackReactionSession, slackStartMessageLineForReaction } from "./start-message";
import { deterministicUuid } from "../../deterministic-uuid";
import {
  MAX_SLACK_INPUT_CHARS,
  type PreparedSlackReactionTask,
  SLACK_INTERACTION_BOT_SUBJECT_ID,
  type SlackReactionMessageContext,
  slackChannelIsDirectMessage,
  slackRouteKey,
  withCatalogSettings,
} from "./text";

const MAX_SLACK_REACTION_CONTEXT_MESSAGES = 15;

export async function processSlackReactionInboxEntry(
  deps: ApiRouteDeps,
  entry: SlackInteractionInboxEntry,
) {
  // Reaction summon is configured on the installation surface, so the settings,
  // the connection scopes, and the identity link are all HOME reads.
  const home = { accountId: entry.accountId, workspaceId: entry.workspaceId } as const;
  const [workspace, connection, link] = await Promise.all([
    getWorkspace(deps.db, home.workspaceId),
    getConnectionMetadata(deps.db, home.workspaceId, entry.connectionId, null),
    getSlackBotUserLink(deps.db, home.workspaceId, entry.connectionId, entry.slackUserId),
  ]);
  const settings = resolveWorkspaceSlackReactionSummonSettings(workspace?.settings);
  if (
    !workspace ||
    !connection ||
    !settings.enabled ||
    entry.text !== settings.emoji ||
    !workspaceSlackReactionChannelAllowed(settings, entry.slackChannelId) ||
    !hasOpenGeniSlackReactionScope(connection.grantedScopes) ||
    !link
  ) {
    return;
  }
  // A reaction is never a direct message, so the routing decision here is the
  // channel's remembered answer, the sole candidate, or the installation's own
  // workspace. It runs before the provider context read so an unauthorized
  // subject never causes Opengeni to read the Slack conversation.
  const routeResolution = await resolveSlackRouteForEntry(deps, home, entry, link.subjectId, {
    // A reaction carries no message text of the reacting person, so no prefix.
    botUserId: null,
    threadTenancy: null,
    askEnabled: false,
  });
  if (routeResolution.kind === "ask") {
    throw new SlackInteractionPermanentError("slack_route_choice_unavailable");
  }
  if (routeResolution.kind === "denied") {
    const summonClient = await createOpenGeniSlackBotInteractionClient(deps, {
      ...home,
      connectionId: entry.connectionId,
      subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
    });
    await postSlackRouteRefusal(deps, summonClient, entry, routeResolution);
    return;
  }
  let target: { accountId: string; workspaceId: string } = {
    accountId: routeResolution.accountId,
    workspaceId: routeResolution.workspaceId,
  };
  const authorizeTarget = async () => {
    const resolved = await resolveSlackTargetAuthority(deps.db, {
      subjectId: link.subjectId,
      targetAccountId: target.accountId,
      targetWorkspaceId: target.workspaceId,
    });
    if (!resolved) {
      throw new SlackInteractionPermanentError("identity_access_revoked");
    }
    if (
      !hasPermission(resolved.permissions, "sessions:create") ||
      !hasPermission(resolved.permissions, "sessions:control")
    ) {
      throw new SlackInteractionPermanentError("reaction_session_permissions_denied");
    }
    return resolved;
  };
  let grant = await authorizeTarget();

  const clientEventId = `slack:${entry.providerEventId}`;
  const durableInteraction = await getSlackInteractionByClientEventId(
    deps.db,
    target.workspaceId,
    entry.connectionId,
    clientEventId,
  );
  if (durableInteraction) {
    const { interaction, eventSessionId } = durableInteraction;
    const shouldRepairAcknowledgement =
      interaction.sessionId === null ||
      interaction.triggeringProviderEventId === entry.providerEventId;
    if (interaction.sessionId !== null && interaction.sessionId !== eventSessionId) {
      throw new SlackInteractionPermanentError("slack_reaction_event_conflict");
    }
    if (interaction.visibility === "private" && interaction.owningSubjectId !== grant.subjectId) {
      throw new SlackInteractionPermanentError("session_owner_mismatch");
    }
    if (interaction.sessionId === null && interaction.owningSubjectId !== grant.subjectId) {
      throw new SlackInteractionRetryableError("slack_route_creation_pending");
    }
    const boundInteraction =
      interaction.sessionId !== null
        ? interaction
        : await bindSlackInteractionSession(deps.db, {
            ...interaction,
            owningSubjectId: grant.subjectId,
            sessionId: eventSessionId,
            startMessageLine: slackStartMessageLineForReaction(
              deps,
              interaction,
              eventSessionId,
              settings.emoji,
            ),
          });
    if (!boundInteraction) {
      throw new Error("Durable Slack reaction route could not bind its reserved session");
    }
    await reopenSlackInteractionDelivery(deps.db, boundInteraction);
    if (shouldRepairAcknowledgement) {
      const client = await createOpenGeniSlackBotInteractionClient(deps, {
        ...home,
        connectionId: entry.connectionId,
        subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
        sessionId: eventSessionId,
      });
      await acknowledgeSlackReactionSession(deps, client, boundInteraction, settings.emoji);
    }
    return;
  }

  const client = await createOpenGeniSlackBotInteractionClient(deps, {
    ...home,
    connectionId: entry.connectionId,
    subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
  });
  const context = await client.reactionMessageContext({
    channelId: entry.slackChannelId,
    messageTimestamp: entry.slackMessageTs,
    checkpoint: entry.reactionContextCheckpoint,
    checkpointBinding: {
      inboxId: entry.id,
      accountId: entry.accountId,
      workspaceId: entry.workspaceId,
      connectionId: entry.connectionId,
      providerEventId: entry.providerEventId,
      providerMessageId: entry.providerMessageId,
      slackTeamId: entry.slackTeamId,
      slackChannelId: entry.slackChannelId,
      slackMessageTs: entry.slackMessageTs,
    },
  });
  const routeKey = slackRouteKey(entry.slackChannelId, context.threadTimestamp);
  const existing = await getSlackInteractionByConnectionRoute(deps.db, {
    accountId: home.accountId,
    connectionId: entry.connectionId,
    routeKey,
  });
  if (
    existing &&
    (existing.accountId !== target.accountId || existing.workspaceId !== target.workspaceId)
  ) {
    // A mapped thread keeps the workspace it was created in.
    target = { accountId: existing.accountId, workspaceId: existing.workspaceId };
    grant = await authorizeTarget();
  }
  // A reaction in a private interaction's thread imports its images for that
  // interaction's person only; a new reaction route is workspace-visible.
  const preparedTask = await prepareSlackReactionTask(
    deps,
    client,
    entry,
    target,
    context,
    existing?.visibility === "private" ? grant.subjectId : null,
  );
  if (existing?.sessionId) {
    const appendedTask = await remountSlackReactionTaskForSession(
      deps,
      existing.workspaceId,
      existing.sessionId,
      preparedTask,
    );
    await continueSlackReactionSession(
      deps,
      grant,
      existing,
      slackReactionPreparedEntry(entry, context, appendedTask),
      appendedTask.resources,
    );
    return;
  }
  const { interaction } = await getOrCreateSlackInteraction(deps.db, {
    ...target,
    // A reaction routes exactly like a mention, so it names its workspace the
    // same way. Resolved after `authorizeTarget`, so a name never reaches
    // somebody who could not reach the workspace.
    routedWorkspaceLabel: await routedWorkspaceLabelFor(deps, routeResolution),
    connectionId: entry.connectionId,
    slackTeamId: entry.slackTeamId,
    slackChannelId: entry.slackChannelId,
    slackThreadTs: context.threadTimestamp,
    routeKey,
    triggeringProviderEventId: entry.providerEventId,
    initiatingSlackUserId: entry.slackUserId,
    owningSubjectId: grant.subjectId,
    visibility: "workspace",
  });
  requireSlackInteractionMatchesTarget(interaction, target);
  if (interaction.sessionId) {
    const appendedTask = await remountSlackReactionTaskForSession(
      deps,
      interaction.workspaceId,
      interaction.sessionId,
      preparedTask,
    );
    await continueSlackReactionSession(
      deps,
      grant,
      interaction,
      slackReactionPreparedEntry(entry, context, appendedTask),
      appendedTask.resources,
    );
    return;
  }
  if (interaction.owningSubjectId !== grant.subjectId) {
    // The route insert freezes the causal owner. Another linked user may race
    // the same previously-unmapped Slack thread on a different API replica,
    // but must not create the reserved session under their own authority.
    // Retry until the owner binds the session; the later user can then
    // continue the workspace-visible interaction through the normal path.
    throw new SlackInteractionRetryableError("slack_route_creation_pending");
  }
  const preferredModel = await getLatestSessionModelForSubject(
    deps.db,
    interaction.workspaceId,
    grant.subjectId,
  );
  const preparedEntry = slackReactionPreparedEntry(entry, context, preparedTask);
  // The reacted message and its thread are the accepted text, so a link to
  // another deployment there gets the same note as one in a mention.
  const reactionModelContext = slackOtherDeploymentModelContext(deps, preparedEntry.text);
  let session: Awaited<ReturnType<typeof createSessionForRequest>>;
  try {
    const defaults = await slackNewSessionDefaults(
      deps,
      grant,
      interaction,
      `slack-interaction:${interaction.id}`,
    );
    session = await createSessionForRequest(
      await withCatalogSettings(deps, grant, preparedEntry),
      grant,
      interaction.workspaceId,
      {
        ...defaults,
        requestedSessionId: interaction.sessionReservationId,
        initialMessage: preparedEntry.text,
        ...(reactionModelContext ? { modelContext: reactionModelContext } : {}),
        instructions: SLACK_SESSION_INSTRUCTIONS,
        // Reaction context stays bounded: connectors and first-party tools
        // follow the workspace defaults, without adding the Slack read tools.
        resources: [...defaults.resources, ...preparedTask.resources],
        ...(!defaults.model && preferredModel ? { model: preferredModel } : {}),
        // Every reaction entry converging on this route must use the same create
        // key. This closes the same-owner multi-event race while the owner check
        // above prevents a different subject from winning creation authority.
        idempotencyKey: `slack-interaction:${interaction.id}`,
        clientEventId: `slack:${entry.providerEventId}`,
      },
      undefined,
      { surface: "slack" },
    );
    // The route-wide create key converges every replica on one reserved
    // session, but its first writer's initial message is the only event created
    // by that operation. Replay this exact Slack event through the normal
    // per-message idempotency boundary: the create winner is recognized as the
    // initial event, while every distinct loser appends one durable task.
    await acceptSlackReactionTask(deps, grant, session.id, preparedEntry, preparedTask.resources);
  } catch (error) {
    if (error instanceof HTTPException) {
      await withSlackPreviousContinuationCopy(
        slackChannelIsDirectMessage(entry.slackChannelId),
        (inDirectMessage) =>
          client.postMessage({
            operationId: deterministicUuid(`slack-reaction-admission-failed:${interaction.id}`),
            channelId: entry.slackChannelId,
            threadTimestamp: context.threadTimestamp,
            text: slackAdmissionFailureText(error, inDirectMessage),
          }),
      );
    }
    throw error;
  }
  const bound = await bindSlackInteractionSession(deps.db, {
    ...interaction,
    owningSubjectId: grant.subjectId,
    sessionId: session.id,
    startMessageLine: slackStartMessageLineForReaction(
      deps,
      interaction,
      session.id,
      settings.emoji,
    ),
  });
  if (!bound) throw new Error("Slack reaction route could not bind its durable session");
  await acknowledgeSlackReactionSession(deps, client, bound, settings.emoji);
}

function slackReactionPreparedEntry(
  entry: SlackInteractionInboxEntry,
  context: SlackReactionMessageContext,
  prepared: PreparedSlackReactionTask,
): SlackInteractionInboxEntry {
  return {
    ...entry,
    slackThreadTs: context.threadTimestamp,
    text: slackReactionTaskText(context, prepared, entry.slackChannelId),
  };
}

export async function remountSlackReactionTaskForSession(
  deps: ApiRouteDeps,
  workspaceId: string,
  sessionId: string,
  prepared: PreparedSlackReactionTask,
): Promise<PreparedSlackReactionTask> {
  if (prepared.attachments.length === 0) return prepared;
  const session = await getSession(deps.db, workspaceId, sessionId);
  if (!session) throw new SlackInteractionPermanentError("session_not_found");
  const initialOrdinal = session.resources.reduce((maximum, resource) => {
    if (resource.kind !== "file" || !resource.mountPath) return maximum;
    const match = /^attachments\/slack\/(\d{2})-/u.exec(resource.mountPath);
    return match ? Math.max(maximum, Number(match[1])) : maximum;
  }, 0);
  const attachments = prepared.attachments.map((attachment, index) => {
    const basename = attachment.resource.mountPath?.replace(/^attachments\/slack\/\d{2}-/u, "");
    const ordinal = initialOrdinal + index + 1;
    if (ordinal > 99 || !basename) {
      throw new SlackInteractionPermanentError("slack_attachment_mount_exhausted");
    }
    const resource = Object.freeze({
      ...attachment.resource,
      mountPath: `attachments/slack/${String(ordinal).padStart(2, "0")}-${basename}`,
    });
    return Object.freeze({ ...attachment, resource });
  });
  return {
    ...prepared,
    attachments,
    resources: attachments.map((attachment) => attachment.resource),
  };
}

export function slackReactionTaskText(
  context: SlackReactionMessageContext,
  prepared: PreparedSlackReactionTask = {
    resources: [],
    attachments: [],
    omissionCodes: [],
    omittedCount: 0,
  },
  channelId?: string,
) {
  const reactedLine = slackReactionMessageLine(context.reactedMessage, true);
  const surroundingLines = context.messages
    .slice(0, MAX_SLACK_REACTION_CONTEXT_MESSAGES)
    .filter((message) => message.timestamp !== context.reactedMessage.timestamp)
    .map((message) => slackReactionMessageLine(message, false));
  const truncationNotice = context.contextUnavailable
    ? "Slack's rate limit prevented loading surrounding thread history. Work from the exact reacted message and ask for any missing context."
    : "The containing thread was truncated at the bounded Slack context limit.";
  let prompt = [
    "A linked, authorized Slack user explicitly summoned Opengeni by reacting to one message.",
    ...(channelId ? [`Slack channel ID for authorized file reads: ${channelId}.`] : []),
    "Use only the exact reacted message and bounded containing-thread context below.",
    "Execute a direct, safe, sufficiently specified request immediately.",
    "Ask one concise clarifying question only when materially required information is missing or the requested action is risky, irreversible, or authorization-sensitive.",
    "",
    "Exact reacted message:",
    reactedLine,
    "",
    ...(context.reactedMessage.files.length > 0 ||
    context.messages.some((message) => message.files.length > 0)
      ? [SLACK_FILE_CONTEXT_GUIDANCE]
      : []),
    "Bounded surrounding thread context:",
  ].join("\n");
  let truncated = context.truncated;
  for (const line of surroundingLines) {
    const candidate = `${prompt}\n${line}`;
    if (candidate.length + 1 + truncationNotice.length > MAX_SLACK_INPUT_CHARS) {
      truncated = true;
      break;
    }
    prompt = candidate;
  }
  const attachmentManifest = slackReactionAttachmentManifest(prepared);
  if (attachmentManifest) {
    const candidate = `${prompt}\n\n${attachmentManifest}`;
    if (candidate.length + 1 + truncationNotice.length <= MAX_SLACK_INPUT_CHARS) {
      prompt = candidate;
    } else {
      truncated = true;
    }
  }
  return truncated ? `${prompt}\n${truncationNotice}` : prompt;
}

async function prepareSlackReactionTask(
  deps: ApiRouteDeps,
  client: OpenGeniSlackBotClient,
  entry: SlackInteractionInboxEntry,
  target: { accountId: string; workspaceId: string },
  context: SlackReactionMessageContext,
  privateOwnerSubjectId: string | null,
): Promise<PreparedSlackReactionTask> {
  return await prepareSlackMessageAttachments(
    deps,
    client,
    entry,
    target,
    context.reactedMessage.files,
    undefined,
    privateOwnerSubjectId,
  );
}

function slackReactionMessageLine(
  message: SlackReactionMessageContext["reactedMessage"],
  reacted: boolean,
) {
  return slackContextMessageLine(message, reacted ? "reacted message" : undefined);
}

async function continueSlackReactionSession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  interaction: SlackInteraction,
  entry: SlackInteractionInboxEntry,
  resources: FileResourceRef[],
) {
  if (
    !interaction.sessionId ||
    (interaction.visibility === "private" && interaction.owningSubjectId !== grant.subjectId)
  ) {
    throw new SlackInteractionPermanentError("session_owner_mismatch");
  }
  const sessionId = interaction.sessionId;
  await requireSlackChatWriter(deps, grant, sessionId, "session.append");
  await reopenSlackInteractionDelivery(deps.db, interaction);
  await withSlackAllowanceAdmissionNotice(deps, entry, interaction, async () => {
    await acceptSlackReactionTask(deps, grant, sessionId, entry, resources);
  });
  await noticeSlackChannelChatIsPrivate(deps, interaction, entry);
}

async function acceptSlackReactionTask(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  entry: SlackInteractionInboxEntry,
  resources: FileResourceRef[],
) {
  const clientEventId = `slack:${entry.providerEventId}`;
  // Session events and user messages belong to the workspace that owns the
  // session, which is the workspace the grant authorized, not the installation.
  const existing = await getSessionEventByClientEventId(
    deps.db,
    grant.workspaceId,
    sessionId,
    clientEventId,
  );
  if (existing) {
    if (existing.type !== "user.message") {
      throw new SlackInteractionPermanentError("slack_reaction_event_conflict");
    }
    return;
  }
  const modelContext = slackOtherDeploymentModelContext(deps, entry.text);
  await acceptSessionUserMessage(
    await withCatalogSettings(deps, grant, entry),
    grant,
    grant.workspaceId,
    sessionId,
    {
      text: entry.text,
      ...(modelContext ? { modelContext } : {}),
      resources,
      clientEventId,
      surface: "slack",
    },
  );
}
