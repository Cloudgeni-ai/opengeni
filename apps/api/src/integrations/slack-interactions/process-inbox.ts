import { allowedFirstPartyMcpToolsForSession } from "@opengeni/config";
import {
  type AccessGrant,
  SESSION_INSTRUCTIONS_MAX_CHARACTERS,
  SESSION_SLACK_AGENT_METADATA_KEY,
} from "@opengeni/contracts";
import { type ApiRouteDeps, createSessionForRequest, hasPermission } from "@opengeni/core";
import {
  SessionAgentNotFoundError,
  type SlackAgentRecord,
  type SlackInteraction,
  type SlackInteractionInboxEntry,
  bindSlackInteractionSession,
  getAgent,
  getLatestSessionModelForSubject,
  getOrCreateSlackInteraction,
  getSlackBotUserLink,
  getSlackInteractionByClientEventId,
  getSlackInteractionByConnectionRoute,
  listSlackThreadMessagesSinceLastInvocation,
  recordSlackInteractionInbound,
  resolveSlackInstallationRoute,
  resolveSlackTargetAuthority,
  retireSlackInteractionRoute,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import {
  NO_SLACK_AGENTS,
  loadSlackAgentsForConnection,
  slackAgentSessionInstructions,
  slackRoutingAgent,
} from "../slack-agents";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import {
  OPEN_SLACK_AGENT_TRIGGER_KINDS,
  openSlackAgentGrant,
  openSlackAgentIdFromSubject,
  openSlackAgentInstructions,
  openSlackAgentRefusal,
  openSlackAgentSessionOptions,
  slackOpenAgentClosedThreadText,
  slackOpenAgentMembersOnlyThreadText,
  slackOpenAgentMentionOnlyThreadText,
  slackOpenAgentNotEligibleText,
  slackOpenAgentSharedConversationText,
} from "../slack-open-agents";
import { slackReadableRequestText } from "../slack-request-text";
import {
  type SlackRouteResolution,
  isSlackDirectMessageConversation,
  slackAgentAddressForEntry,
  slackRoutedRequestText,
} from "../slack-routing";
import { processSlackBlockAction } from "./block-actions";
import { continueSlackBotDirectMessageThread, continueSlackSession } from "./continue-session";
import { SlackInteractionPermanentError, slackAdmissionFailureText } from "./errors";
import { slackInteractionRoutePolicy } from "./events";
import {
  ensureSlackSharedTaskOrigin,
  prepareSlackInvocationEntry,
  requireSlackInteractionMatchesTarget,
  requireSlackSharedReadAuthorization,
  slackInvocationPreparedMessage,
  slackMentionedUserNames,
  slackRecordedThreadModelContext,
  slackTaskPolicyDecision,
  slackThreadReplyInvokes,
} from "./invocation-context";
import { linkUrl } from "./links";
import { slackNewSessionDefaults } from "./new-session-defaults";
import { processSlackReactionInboxEntry, remountSlackReactionTaskForSession } from "./reactions";
import {
  askSlackRouteChoice,
  openSlackAgentAskerPerson,
  postOpenSlackAgentPersonRefusal,
  postSlackRouteRefusal,
  resolveSlackRouteForEntry,
  routedWorkspaceLabelFor,
} from "./route-choice";
import {
  SLACK_AGENT_FIRST_PARTY_MCP_TOOLS,
  SLACK_AGENT_PROPOSE_FIRST_PARTY_MCP_TOOLS,
  SLACK_SESSION_INSTRUCTIONS,
  SLACK_TASK_ADDITIONAL_FIRST_PARTY_MCP_TOOLS,
  slackRequestMentionsAgents,
  withSlackPreviousContinuationCopy,
} from "./session-policy";
import { acknowledgeSlackSession, slackStartMessageLineForAgentEntry } from "./start-message";
import { deterministicUuid } from "../../deterministic-uuid";
import {
  type PreparedSlackReactionTask,
  SLACK_INTERACTION_BOT_SUBJECT_ID,
  isDirectMessageShortcut,
  slackChannelIsDirectMessage,
  withCatalogSettings,
} from "./text";

export async function processSlackInboxEntry(
  deps: ApiRouteDeps,
  entry: SlackInteractionInboxEntry,
) {
  if (entry.triggerKind === "block_action") {
    await processSlackBlockAction(deps, entry);
    return;
  }
  if (entry.triggerKind === "reaction") {
    await processSlackReactionInboxEntry(deps, entry);
    return;
  }
  if (!slackThreadReplyInvokes(entry)) {
    // Mention-only: outside a bot DM an untagged thread message never starts
    // or steers a turn, reads Slack, or posts. Its signed inbox row is the
    // record a later mention in the same thread attaches as context.
    return;
  }
  // HOME is the installation binding's tenancy: it owns the bot credential and
  // connection, this inbox row, the identity links, and the post ledgers. TARGET
  // is the tenancy the resulting session lives in. They are equal today; the
  // routing resolver is what makes them diverge.
  const home = { accountId: entry.accountId, workspaceId: entry.workspaceId } as const;
  const installation = await resolveSlackInstallationRoute(deps.db, entry.slackTeamId);
  if (
    !installation ||
    installation.accountId !== entry.accountId ||
    installation.workspaceId !== entry.workspaceId ||
    installation.connectionId !== entry.connectionId
  ) {
    throw new SlackInteractionPermanentError("slack_task_installation_changed");
  }
  const client = await createOpenGeniSlackBotInteractionClient(deps, {
    ...home,
    connectionId: entry.connectionId,
    subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
  });
  const policyResolution = isDirectMessageShortcut(entry)
    ? ({
        decision: {
          disposition: "ordinary",
          publication: "allow",
          reason: "ordinary_conversation",
        } as const,
        activePolicy: null,
      } as const)
    : await slackTaskPolicyDecision(deps, client, entry);
  const policyDecision = policyResolution.decision;
  if (policyDecision.disposition === "deny") {
    await client.postMessage({
      operationId: deterministicUuid(`slack-policy-denied:${entry.id}`),
      userId: entry.slackUserId,
      text: "Opengeni cannot start a task from this shared conversation under the current workspace policy. No conversation content was read or retained.",
    });
    return;
  }
  const routePolicy = slackInteractionRoutePolicy(entry, {
    privateHandoff: policyDecision.disposition === "private_handoff",
  });
  const routeKey = routePolicy.initialRouteKey;
  // A mapped thread keeps the workspace it was created in, so the continuation
  // lookup is connection-scoped rather than workspace-fenced.
  let existing = await getSlackInteractionByConnectionRoute(deps.db, {
    accountId: home.accountId,
    connectionId: entry.connectionId,
    routeKey,
  });
  // A message in the thread of a direct message a chat sent, mentioning the
  // bot or not, belongs to that chat rather than starting one. A thread that
  // already has its own Slack chat keeps it.
  if (
    !existing &&
    ((await continueSlackBotDirectMessageThread(
      deps,
      client,
      home,
      installation.botUserId,
      entry,
    )) ||
      entry.triggerKind === "thread_reply")
  ) {
    return;
  }
  // A hand-off frees the thread before it is queued. If another chat holds the
  // thread now (someone moved it, or started a new chat in it meanwhile), the
  // hand-off is stale: continuing that chat with it would feed the request to
  // the wrong agent. A redelivery of a hand-off that already bound its own chat
  // still proceeds.
  if (
    entry.handoffFromInteractionId &&
    existing &&
    existing.triggeringProviderEventId !== entry.providerEventId
  ) {
    await client.postMessage({
      operationId: deterministicUuid(`slack-agent-handoff-stale:${entry.id}`),
      userId: entry.slackUserId,
      text: "Your request couldn't be passed on because the thread has moved to another chat. Ask again in a new message. No chat was started.",
    });
    return;
  }
  // The identity link is a HOME fact: `slack_bot_user_links` is unique on
  // `(connection_id, slack_user_id)` and RLS-visible only under the
  // installation's own tenancy. It is read before the target is chosen because
  // the routing decision needs the subject it names.
  const link = await getSlackBotUserLink(
    deps.db,
    home.workspaceId,
    entry.connectionId,
    entry.slackUserId,
  );
  const postLinkPrompt = async () => {
    await client.postMessage({
      operationId: deterministicUuid(`slack-link:${entry.id}`),
      userId: entry.slackUserId,
      text: `Link your Slack identity to Opengeni before starting work: ${linkUrl(deps, entry, entry.createdAt.getTime())}. No session was created.`,
    });
  };
  // A chat an open agent owns is the agent's own: whoever asks in it, it
  // continues as the agent (see slack-open-agents.ts), or not at all.
  const threadOpenAgentId = openSlackAgentIdFromSubject(existing?.owningSubjectId);
  if (!link && !threadOpenAgentId && !deps.settings.slackWorkspaceRoutingEnabled) {
    await postLinkPrompt();
    return;
  }
  // Slack agents need workspace routing. With it off, or with no agents, this
  // is the shared empty value and nothing below changes.
  const slackAgents = deps.settings.slackWorkspaceRoutingEnabled
    ? await loadSlackAgentsForConnection(deps, home, entry.connectionId)
    : NO_SLACK_AGENTS;
  const agentById = (id: string | null | undefined) =>
    id ? (slackAgents.records.find((agent) => agent.id === id) ?? null) : null;
  if (!link && !threadOpenAgentId && !slackAgents.records.some((agent) => agent.open)) {
    await postLinkPrompt();
    return;
  }
  let threadOpenAgent: SlackAgentRecord | null = null;
  if (threadOpenAgentId) {
    const agent = agentById(threadOpenAgentId);
    if (!agent?.open) {
      await client.postMessage({
        operationId: deterministicUuid(`slack-open-agent-closed:${entry.id}`),
        userId: entry.slackUserId,
        text: slackOpenAgentClosedThreadText(agent?.name ?? null),
      });
      return;
    }
    if (!OPEN_SLACK_AGENT_TRIGGER_KINDS.has(entry.triggerKind)) {
      await client.postMessage({
        operationId: deterministicUuid(`slack-open-agent-mention-only:${entry.id}`),
        userId: entry.slackUserId,
        text: slackOpenAgentMentionOnlyThreadText(agent.name),
      });
      return;
    }
    threadOpenAgent = agent;
  }
  const resolution: SlackRouteResolution =
    threadOpenAgent && existing
      ? {
          kind: "resolved",
          accountId: existing.accountId,
          workspaceId: existing.workspaceId,
          label: null,
          source: "thread",
          slackAgentId: threadOpenAgent.id,
        }
      : await resolveSlackRouteForEntry(deps, home, entry, link?.subjectId ?? null, {
          botUserId: installation.botUserId,
          threadTenancy: existing
            ? { accountId: existing.accountId, workspaceId: existing.workspaceId }
            : null,
          askEnabled: true,
          ...(slackAgents.records.length > 0
            ? { agents: slackAgents, threadAgentId: existing?.slackAgentId ?? null }
            : {}),
        });
  const membersOnlyThread = async (agent: SlackAgentRecord) => {
    await client.postMessage({
      operationId: deterministicUuid(`slack-open-agent-members-only:${entry.id}`),
      userId: entry.slackUserId,
      text: slackOpenAgentMembersOnlyThreadText(
        agent.name,
        slackAgents.labels.get(agent.targetWorkspaceId) ?? null,
      ),
    });
  };
  if (!link && !threadOpenAgent) {
    // Without a link only an open agent can answer, and never in a member's chat.
    const threadAgent = agentById(existing?.slackAgentId);
    if (existing && threadAgent?.open) {
      await membersOnlyThread(threadAgent);
      return;
    }
    if (!(resolution.kind === "resolved" && agentById(resolution.slackAgentId)?.open)) {
      await postLinkPrompt();
      return;
    }
  }
  if (resolution.kind === "ask") {
    await askSlackRouteChoice(
      deps,
      client,
      home,
      entry,
      resolution.candidates,
      resolution.agents ?? [],
      slackAgents.records,
    );
    return;
  }
  if (resolution.kind === "denied") {
    await postSlackRouteRefusal(deps, client, entry, resolution);
    return;
  }
  const target: { accountId: string; workspaceId: string } = {
    accountId: resolution.accountId,
    workspaceId: resolution.workspaceId,
  };
  let grant: AccessGrant | null =
    link && !threadOpenAgent
      ? await resolveSlackTargetAuthority(deps.db, {
          subjectId: link.subjectId,
          targetAccountId: target.accountId,
          targetWorkspaceId: target.workspaceId,
        })
      : null;
  const routedAgent = agentById(resolution.slackAgentId);
  // Someone the agent's workspace does not let start chats can still ask an
  // open agent, as the agent. Members keep their own path, unchanged.
  let openAgent: SlackAgentRecord | null = threadOpenAgent;
  if (
    !openAgent &&
    routedAgent?.open &&
    OPEN_SLACK_AGENT_TRIGGER_KINDS.has(entry.triggerKind) &&
    (!grant || !hasPermission(grant.permissions, "sessions:create"))
  ) {
    if (existing) {
      // A member's chat stays theirs: nobody else takes the thread over.
      await membersOnlyThread(routedAgent);
      return;
    }
    openAgent = routedAgent;
  }
  const memberThreadAgent = agentById(existing?.slackAgentId);
  if (!openAgent && !grant && existing && memberThreadAgent?.open) {
    await membersOnlyThread(memberThreadAgent);
    return;
  }
  if (openAgent) {
    const refusal =
      policyDecision.disposition !== "ordinary"
        ? ("shared_conversation" as const)
        : openSlackAgentRefusal(
            await client.slackOpenAgentAskerFacts(entry.slackChannelId, entry.slackUserId),
            entry.slackTeamId,
          );
    if (refusal) {
      await client.postMessage({
        operationId: deterministicUuid(`slack-open-agent-refused:${entry.id}`),
        userId: entry.slackUserId,
        text:
          refusal === "shared_conversation"
            ? slackOpenAgentSharedConversationText(openAgent.name)
            : slackOpenAgentNotEligibleText(openAgent.name),
      });
      return;
    }
    // Slack says who they are in Slack; Opengeni also has to know them: a
    // linked account of an active, full member of the installation's
    // organization, read live on every message.
    const person = await openSlackAgentAskerPerson(deps, home, openAgent, link);
    if ("refusal" in person) {
      await postOpenSlackAgentPersonRefusal(deps, client, entry, openAgent, person.refusal);
      return;
    }
    grant = openSlackAgentGrant(openAgent, {
      slackTeamId: entry.slackTeamId,
      slackUserId: entry.slackUserId,
      slackChannelId: entry.slackChannelId,
      providerEventId: entry.providerEventId,
      opengeniSubjectId: person.subjectId,
    });
  }
  if (
    !openAgent &&
    routedAgent &&
    (!grant || !hasPermission(grant.permissions, "sessions:create"))
  ) {
    // The person cannot use this agent: say which agent and where it works,
    // and start nothing.
    await postSlackRouteRefusal(deps, client, entry, {
      kind: "denied",
      reason: "no_access_to_agent",
      requested: routedAgent.name,
      candidates: [],
      agent: slackRoutingAgent(routedAgent, slackAgents.labels.get(routedAgent.targetWorkspaceId)),
    });
    return;
  }
  if (!grant) {
    // Never quietly serve this from a workspace the person did not name. A
    // routed workspace the subject cannot reach is a refusal with the existing
    // access-request path, minted for the workspace they actually need.
    if (resolution.source === "installation" || resolution.source === "thread") {
      throw new SlackInteractionPermanentError("identity_access_revoked");
    }
    await postSlackRouteRefusal(deps, client, entry, {
      kind: "denied",
      reason: "no_access_to_route",
      requested: resolution.label,
      candidates: [],
      ...target,
    });
    return;
  }
  // Naming another agent in a mapped thread moves the thread to it: the old
  // chat keeps what it already posted and stops receiving messages. Only the
  // person who started the thread, or someone who can use its current
  // workspace, may move it; anyone else would take over another person's
  // conversation.
  if (resolution.switchThread && existing) {
    const mayMove =
      existing.initiatingSlackUserId === entry.slackUserId ||
      Boolean(
        link &&
        (await resolveSlackTargetAuthority(deps.db, {
          subjectId: link.subjectId,
          targetAccountId: existing.accountId,
          targetWorkspaceId: existing.workspaceId,
        }).then((current) => current && hasPermission(current.permissions, "sessions:create"))),
      );
    if (!mayMove) {
      await client.postMessage({
        operationId: deterministicUuid(`slack-agent-switch-denied:${entry.id}`),
        userId: entry.slackUserId,
        text: "This thread belongs to someone else's chat, so it can't be moved. Start a new message instead. No chat was started.",
      });
      return;
    }
    await retireSlackInteractionRoute(deps.db, existing, "switch");
    existing = null;
  }
  // An override addresses the message; it is not part of the request.
  const routedEntry: SlackInteractionInboxEntry = {
    ...entry,
    text: slackRoutedRequestText(
      entry.text,
      resolution,
      installation.botUserId,
      slackAgents.routing.length > 0
        ? slackAgentAddressForEntry(entry, slackAgents.routing, installation.botUserId)
        : null,
    ),
  };

  const alreadyDurable = await getSlackInteractionByClientEventId(
    deps.db,
    target.workspaceId,
    entry.connectionId,
    `slack:${entry.providerEventId}`,
  );
  if (alreadyDurable) {
    const { interaction, eventSessionId } = alreadyDurable;
    if (interaction.visibility === "private" && interaction.owningSubjectId !== grant.subjectId) {
      throw new SlackInteractionPermanentError("session_owner_mismatch");
    }
    if (interaction.sessionId !== null && interaction.sessionId !== eventSessionId) {
      throw new SlackInteractionPermanentError("slack_interaction_event_conflict");
    }
    const boundInteraction =
      interaction.sessionId !== null
        ? interaction
        : await bindSlackInteractionSession(deps.db, {
            ...interaction,
            owningSubjectId: grant.subjectId,
            sessionId: eventSessionId,
            startMessageLine: await slackStartMessageLineForAgentEntry(
              deps,
              home,
              interaction,
              eventSessionId,
              entry,
              { agents: slackAgents, source: resolution.source, botUserId: installation.botUserId },
            ),
          });
    if (!boundInteraction) {
      throw new Error("Durable Slack interaction could not bind its reserved session");
    }
    await ensureSlackSharedTaskOrigin(deps, boundInteraction, entry, home, policyResolution);
    const shouldRepairAcknowledgement =
      interaction.triggeringProviderEventId === entry.providerEventId ||
      (usesPrivateBotDm(boundInteraction, entry) && boundInteraction.ackSlackMessageTs === null);
    if (shouldRepairAcknowledgement) {
      const boundClient = await createOpenGeniSlackBotInteractionClient(deps, {
        ...home,
        connectionId: entry.connectionId,
        subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
        sessionId: eventSessionId,
      });
      await acknowledgeSlackSession(deps, boundClient, boundInteraction, entry);
    }
    return;
  }

  let preparedEntry = routedEntry;
  let preparedModelContext: string | null = null;
  let preparedAttachments: PreparedSlackReactionTask = {
    resources: [],
    attachments: [],
    omissionCodes: [],
    omittedCount: 0,
  };
  if (entry.triggerKind === "app_mention" || entry.hasFiles) {
    // A mention in a thread that already has a session continues it. That
    // session already holds the thread up to its last turn, so it gets only
    // the untagged messages recorded since then, not a fresh Slack read.
    const continuedThread =
      entry.triggerKind === "app_mention" &&
      existing?.sessionId &&
      entry.slackThreadTs &&
      !isSlackDirectMessageConversation(entry)
        ? existing
        : null;
    const authorizeRead =
      policyDecision.disposition === "private_handoff"
        ? async () => {
            await requireSlackSharedReadAuthorization(deps, client, entry, policyResolution);
          }
        : undefined;
    // What a person attaches in a private interaction (their bot DM or a
    // private handoff) is theirs alone, like the session it starts or continues.
    const attachmentVisibility = existing
      ? existing.visibility
      : openAgent
        ? "workspace"
        : routePolicy.visibility;
    const prepared = await prepareSlackInvocationEntry(
      deps,
      client,
      routedEntry,
      target,
      authorizeRead,
      {
        privateOwnerSubjectId: attachmentVisibility === "private" ? grant.subjectId : null,
        ...(continuedThread
          ? {
              recordedThreadContext: async () => {
                await authorizeRead?.();
                return await slackRecordedThreadContext(deps, entry, continuedThread);
              },
            }
          : {}),
      },
    );
    preparedEntry = prepared.entry;
    preparedModelContext = prepared.modelContext;
    preparedAttachments = prepared.attachments;
  }
  // The chat shows the request as the person wrote it to Opengeni: without
  // the leading mention, and with the people it mentions by name. An answer
  // to a pending question keeps the Slack ids, so the chat can still mention
  // the people it names.
  const answerText = preparedEntry.text;
  const readable = slackReadableRequestText(
    preparedEntry.text,
    installation.botUserId,
    await slackMentionedUserNames(client, preparedEntry.text, installation.botUserId),
  );
  preparedEntry = { ...preparedEntry, text: readable.text };
  if (readable.modelContext) {
    preparedModelContext = [preparedModelContext, readable.modelContext]
      .filter(Boolean)
      .join("\n\n");
  }

  if (existing?.sessionId) {
    const remounted = await remountSlackReactionTaskForSession(
      deps,
      target.workspaceId,
      existing.sessionId,
      preparedAttachments,
    );
    const prepared = slackInvocationPreparedMessage(
      deps,
      preparedEntry,
      remounted,
      preparedModelContext,
    );
    if (slackAgents.records.length > 0) {
      await recordSlackInteractionInbound(deps.db, {
        ...existing,
        providerEventId: entry.providerEventId,
        slackUserId: entry.slackUserId,
      });
    }
    await continueSlackSession(deps, grant, existing, prepared.entry, remounted.resources, {
      modelContext: prepared.modelContext,
      botUserId: installation.botUserId,
      answerText,
      ...(openAgent ? { open: true } : {}),
    });
    return;
  }
  if (!hasPermission(grant.permissions, "sessions:create")) {
    throw new SlackInteractionPermanentError("sessions_create_denied");
  }
  const { interaction } = await getOrCreateSlackInteraction(deps.db, {
    ...target,
    // Frozen here, after authorization, so a workspace name is never shown to
    // someone who could not reach it. Null when the routing decision was not a
    // genuine choice, which is what keeps the line off every message in an
    // install that only ever had one workspace.
    // An agent's chat names the agent instead of the workspace.
    routedWorkspaceLabel: routedAgent ? null : await routedWorkspaceLabelFor(deps, resolution),
    ...(routedAgent
      ? {
          slackAgentId: routedAgent.id,
          handoffFromSlackAgentId:
            resolution.source === "handoff" ? (entry.handoffFromSlackAgentId ?? null) : null,
        }
      : {}),
    connectionId: entry.connectionId,
    slackTeamId: entry.slackTeamId,
    slackChannelId: entry.slackChannelId,
    slackThreadTs: entry.slackThreadTs ?? entry.slackMessageTs,
    routeKey,
    triggeringProviderEventId: entry.providerEventId,
    initiatingSlackUserId: entry.slackUserId,
    owningSubjectId: grant.subjectId,
    // An open chat is the workspace's: its members can read it, nobody else.
    visibility: openAgent ? "workspace" : routePolicy.visibility,
  });
  requireSlackInteractionMatchesTarget(interaction, target);
  if (interaction.sessionId) {
    const remounted = await remountSlackReactionTaskForSession(
      deps,
      interaction.workspaceId,
      interaction.sessionId,
      preparedAttachments,
    );
    const prepared = slackInvocationPreparedMessage(
      deps,
      preparedEntry,
      remounted,
      preparedModelContext,
    );
    await continueSlackSession(deps, grant, interaction, prepared.entry, remounted.resources, {
      modelContext: prepared.modelContext,
      botUserId: installation.botUserId,
      answerText,
      ...(openAgent ? { open: true } : {}),
    });
    return;
  }
  // A chat with no model of its own starts on the person's last model. An
  // agent with its own model or reasoning level decides instead: the last
  // model is only a guess at a default, and naming it would skip the agent's.
  // A model the person chose in their draft still wins (`defaults.model`).
  const agentDecidesModel =
    !openAgent && routedAgent
      ? await getAgent(
          deps.db,
          { accountId: grant.accountId, workspaceId: interaction.workspaceId },
          routedAgent.id,
        ).then(
          (agent) => Boolean(agent?.model || agent?.reasoningEffort),
          () => false,
        )
      : false;
  const preferredModel =
    openAgent || agentDecidesModel
      ? null
      : await getLatestSessionModelForSubject(deps.db, interaction.workspaceId, grant.subjectId);
  let session: Awaited<ReturnType<typeof createSessionForRequest>>;
  try {
    const defaults = await slackNewSessionDefaults(
      deps,
      grant,
      interaction,
      `slack:${entry.connectionId}:${entry.providerEventId}`,
      { open: openAgent !== null },
    );
    const prepared = slackInvocationPreparedMessage(
      deps,
      preparedEntry,
      preparedAttachments,
      preparedModelContext,
    );
    // The chat runs on the agent's own Instructions (a prompt layer of its
    // own); a chat for an agent deleted meanwhile starts as a plain chat.
    const boundAgent = openAgent ?? routedAgent;
    const createSlackSession = async (agentId: string | null) =>
      createSessionForRequest(
        await withCatalogSettings(deps, grant, prepared.entry),
        grant,
        interaction.workspaceId,
        {
          ...defaults,
          requestedSessionId: interaction.sessionReservationId,
          ...(agentId ? { agentId } : {}),
          initialMessage: prepared.entry.text,
          ...(prepared.modelContext ? { modelContext: prepared.modelContext } : {}),
          instructions: openAgent
            ? `${SLACK_SESSION_INSTRUCTIONS}\n\n${openSlackAgentInstructions(
                openAgent,
                slackAgents.labels.get(openAgent.targetWorkspaceId) ?? null,
              )}`.slice(0, SESSION_INSTRUCTIONS_MAX_CHARACTERS)
            : slackAgents.records.length > 0
              ? `${SLACK_SESSION_INSTRUCTIONS}\n\n${slackAgentSessionInstructions({
                  loaded: slackAgents,
                  agent: routedAgent,
                  source: resolution.source,
                  privateChat: interaction.visibility === "private",
                  handedOffBy:
                    slackAgents.records.find(
                      (agent) => agent.id === interaction.handoffFromSlackAgentId,
                    ) ?? null,
                })}`.slice(0, SESSION_INSTRUCTIONS_MAX_CHARACTERS)
              : SLACK_SESSION_INSTRUCTIONS,
          ...(routedAgent
            ? {
                metadata: {
                  [SESSION_SLACK_AGENT_METADATA_KEY]: {
                    id: routedAgent.id,
                    name: routedAgent.name,
                  },
                },
                profile: { avatar: routedAgent.avatar },
              }
            : {}),
          // The session follows the workspace's built-in defaults, including
          // tools added later, with the Slack read tools guaranteed on top. Only
          // a retried create of a shell that pinned an exact list replays it.
          firstPartyMcpTools:
            defaults.firstPartyMcpTools !== undefined
              ? allowedFirstPartyMcpToolsForSession(deps.settings, defaults.firstPartyMcpTools)
              : undefined,
          resources: [...defaults.resources, ...preparedAttachments.resources],
          ...(!defaults.model && preferredModel ? { model: preferredModel } : {}),
          ...(openAgent ? openSlackAgentSessionOptions(deps.settings) : {}),
          idempotencyKey: `slack:${entry.connectionId}:${entry.providerEventId}`,
          clientEventId: `slack:${entry.providerEventId}`,
        },
        undefined,
        {
          surface: "slack",
          ...(defaults.firstPartyMcpTools === undefined && !openAgent
            ? {
                firstPartyMcpToolAdditions:
                  slackAgents.records.length > 0
                    ? [
                        ...SLACK_TASK_ADDITIONAL_FIRST_PARTY_MCP_TOOLS,
                        ...SLACK_AGENT_FIRST_PARTY_MCP_TOOLS,
                      ]
                    : deps.settings.slackWorkspaceRoutingEnabled &&
                        slackRequestMentionsAgents(entry.text)
                      ? [
                          ...SLACK_TASK_ADDITIONAL_FIRST_PARTY_MCP_TOOLS,
                          ...SLACK_AGENT_PROPOSE_FIRST_PARTY_MCP_TOOLS,
                        ]
                      : SLACK_TASK_ADDITIONAL_FIRST_PARTY_MCP_TOOLS,
              }
            : {}),
        },
      );
    session = await createSlackSession(boundAgent?.id ?? null).catch(async (error: unknown) => {
      if (boundAgent && error instanceof SessionAgentNotFoundError) {
        // The agent went away between routing and create: answer as a plain
        // chat, without its Instructions.
        console.warn("[slack-interactions] bound agent unavailable; starting a plain chat", {
          interactionId: interaction.id,
          agentId: boundAgent.id,
          reason: error.reason,
        });
        return await createSlackSession(null);
      }
      throw error;
    });
  } catch (error) {
    if (error instanceof HTTPException) {
      await withSlackPreviousContinuationCopy(
        routePolicy.directMessageShortcut || slackChannelIsDirectMessage(entry.slackChannelId),
        (inDirectMessage) =>
          client.postMessage({
            operationId: deterministicUuid(`slack-admission-failed:${interaction.id}`),
            ...(routePolicy.directMessageShortcut
              ? { userId: entry.slackUserId }
              : {
                  channelId: entry.slackChannelId,
                  ...(entry.triggerKind === "slash_command"
                    ? {}
                    : { threadTimestamp: entry.slackThreadTs ?? entry.slackMessageTs }),
                }),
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
    startMessageLine: await slackStartMessageLineForAgentEntry(
      deps,
      home,
      interaction,
      session.id,
      entry,
      { agents: slackAgents, source: resolution.source, botUserId: installation.botUserId },
    ),
  });
  if (!bound) throw new Error("Slack route could not bind its durable session");
  await ensureSlackSharedTaskOrigin(deps, bound, entry, home, policyResolution);
  const boundClient = await createOpenGeniSlackBotInteractionClient(deps, {
    ...home,
    connectionId: entry.connectionId,
    subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
    sessionId: session.id,
  });
  await acknowledgeSlackSession(deps, boundClient, bound, entry);
}

const MAX_SLACK_RECORDED_THREAD_CONTEXT_MESSAGES = 30;

async function slackRecordedThreadContext(
  deps: ApiRouteDeps,
  entry: SlackInteractionInboxEntry,
  interaction: Pick<SlackInteraction, "createdAt">,
): Promise<string | null> {
  if (!entry.slackThreadTs) return null;
  const recorded = await listSlackThreadMessagesSinceLastInvocation(deps.db, {
    accountId: entry.accountId,
    workspaceId: entry.workspaceId,
    connectionId: entry.connectionId,
    slackChannelId: entry.slackChannelId,
    slackThreadTs: entry.slackThreadTs,
    beforeMessageTs: entry.slackMessageTs,
    // The invocation that created the interaction imported the thread before
    // it. A minute of slack covers replies recorded while it was being bound;
    // the walk stops at that invocation's own mention anyway.
    notBefore: new Date(interaction.createdAt.getTime() - 60_000),
    notAfter: entry.createdAt,
    limit: MAX_SLACK_RECORDED_THREAD_CONTEXT_MESSAGES,
  });
  return slackRecordedThreadModelContext(entry.slackChannelId, recorded);
}

function usesPrivateBotDm(
  interaction: Pick<SlackInteraction, "visibility">,
  entry: Pick<SlackInteractionInboxEntry, "triggerKind" | "slackChannelId">,
): boolean {
  return (
    isDirectMessageShortcut(entry) ||
    (interaction.visibility === "private" && entry.triggerKind !== "dm")
  );
}
