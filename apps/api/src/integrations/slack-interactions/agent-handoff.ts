import { type AccessGrant, slackAgentNameKey } from "@opengeni/contracts";
import { type ApiRouteDeps, agentMemoryAccess, hasPermission } from "@opengeni/core";
import {
  type SlackAgentRecord,
  type SlackInteraction,
  type SlackInteractionInboxEntry,
  enqueueSlackInteractionInbox,
  getOrganizationPrivacyPreferences,
  getSessionAgentMemoryState,
  getSlackAgentSuggestion,
  getSlackAgentSuggestionForTurn,
  getSlackBotPostOperation,
  getSlackBotUserLink,
  getSlackInteractionForSession,
  getSlackInteractionInboxByProviderEvent,
  getSlackProviderEventIdForTurn,
  listNamedSubjectSlackRoutableWorkspaces,
  listSlackAgentChats,
  recordSlackAgentSuggestion,
  resolveSlackInstallationRoute,
  resolveSlackTargetAuthority,
  retireSlackInteractionRoute,
} from "@opengeni/db";
import { slackTextNamesAgent } from "../slack-agent-address";
import {
  buildSlackAgentSuggestionMessage,
  loadSlackAgentsForConnection,
  slackNoAccessToAgentText,
  slackRoutingAgent,
  slackUnknownAgentText,
} from "../slack-agents";
import { type OpenGeniSlackBotClient } from "../slack-bot/client";
import { SlackBotOperationConflictError } from "../slack-bot/api";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import { isOpenSlackAgentSubject, openSlackAgentRefusal } from "../slack-open-agents";
import {
  type SlackRouteTenancy,
  slackRequestTextForAnotherAgent,
  slackRouteChoicesForPersonalWorkspaces,
} from "../slack-routing";
import { boundedSlackInboxText } from "./invocation-context";
import { linkUrl } from "./links";
import { openSlackAgentAskerPerson, openSlackAgentPersonRefusalText } from "./route-choice";
import { deterministicUuid } from "../../deterministic-uuid";
import {
  SLACK_INTERACTION_BOT_SUBJECT_ID,
  boundedOutput,
  slackChannelIsDirectMessage,
  slackRouteKey,
} from "./text";

/**
 * A repeated hand-off of the same message posts the same refusal again under
 * the same operation id; its fresh link changes the text, which Slack's post
 * ledger reports as a conflict. The person was already told, so that is fine.
 */
function alreadyToldOnRepeat(error: unknown): void {
  if (error instanceof SlackBotOperationConflictError) return;
  throw error;
}

export type SlackAgentHandoffResult =
  | { status: "passed_on"; agent: string; message: string }
  | { status: "refused"; message: string };

const MAX_SLACK_HANDOFF_NOTE_CHARS = 1_000;

const MAX_SLACK_HANDOFF_REASON_CHARS = 500;

/**
 * Pass the request a Slack-started chat is answering on to another Slack
 * agent, for the `slack_agent_handoff` tool.
 *
 * Everything is decided here from server-owned facts: the calling chat's own
 * Slack thread, the message its current turn answers and who sent it. The model only names the
 * agent. The asker's access to the receiving agent is checked live; someone
 * who cannot use it is told privately and no chat is started. Otherwise the
 * thread is freed and the original message is queued once more for that agent
 * through the ordinary pipeline, which checks access again and binds the new
 * chat to the thread.
 *
 * At most one hop per message, never to itself and never back to the agent
 * that passed it on. The message must ask for the agent by name (one typo
 * allowed), so a chat never moves a request the person meant for it; when an
 * agent merely fits, the chat answers and may suggest it instead.
 */
export async function handOffSlackAgentChat(
  deps: ApiRouteDeps,
  input: {
    grant: AccessGrant;
    sessionId: string;
    agent: string;
    note?: string | undefined;
    /** Why the chat hands off. Logged only; never shown or passed on. */
    reason?: string | undefined;
  },
): Promise<SlackAgentHandoffResult> {
  const log = (outcome: string, extra: Record<string, unknown> = {}) =>
    console.info("[slack-agent-handoff]", {
      sessionId: input.sessionId,
      agent: input.agent.slice(0, 120),
      outcome,
      ...(input.reason?.trim()
        ? { reason: input.reason.trim().slice(0, MAX_SLACK_HANDOFF_REASON_CHARS) }
        : {}),
      ...extra,
    });
  const refuse = (message: string, why = "refused"): SlackAgentHandoffResult => {
    log(why);
    return { status: "refused", message };
  };
  const interaction = await getSlackInteractionForSession(deps.db, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    sessionId: input.sessionId,
  });
  if (!interaction) return refuse("Only a chat started from Slack can pass a request on.");
  // An open chat runs as the agent for whoever asked: it never carries a
  // request, or a note about it, into another chat.
  if (isOpenSlackAgentSubject(interaction.owningSubjectId)) {
    return refuse("This chat cannot be passed on. Answer the request yourself.");
  }
  const installation = await resolveSlackInstallationRoute(deps.db, interaction.slackTeamId);
  if (
    !installation ||
    installation.accountId !== interaction.accountId ||
    installation.connectionId !== interaction.connectionId
  ) {
    return refuse("This chat's Slack installation changed. Answer the request yourself.");
  }
  const home = { accountId: installation.accountId, workspaceId: installation.workspaceId };
  // The message this run is answering: the Slack event delivered into the
  // calling turn, so a later message in the thread is never passed on (or
  // checked) in its place. Older turns without one fall back to the latest.
  const turnId =
    typeof input.grant.metadata?.["turnId"] === "string"
      ? (input.grant.metadata["turnId"] as string)
      : null;
  const turnEvent = turnId
    ? await getSlackProviderEventIdForTurn(deps.db, {
        workspaceId: input.grant.workspaceId,
        sessionId: input.sessionId,
        turnId,
      })
    : { turnFound: false, providerEventId: null };
  // A turn started in Opengeni rather than by a Slack message has no Slack
  // request of its own; passing on the thread's latest message would act for
  // whoever wrote it.
  if (turnEvent.turnFound && turnEvent.providerEventId === null) {
    return refuse("Only a request that came from Slack can be passed on. Answer it yourself.");
  }
  const inbound =
    turnEvent.providerEventId ??
    interaction.lastInboundProviderEventId ??
    interaction.triggeringProviderEventId;
  if (inbound.endsWith(":handoff")) {
    return refuse("This request was already passed on once. Answer it yourself.");
  }
  const handoffEventId = `${inbound}:handoff`;
  // A retried call after a successful hand-off reports the same outcome.
  const queued = await getSlackInteractionInboxByProviderEvent(deps.db, home, {
    connectionId: interaction.connectionId,
    providerEventId: handoffEventId,
  });
  const passedOn = (name: string): SlackAgentHandoffResult => {
    log("passed_on", { to: name });
    return {
      status: "passed_on",
      agent: name,
      message: `Passed on to ${name}. Make your entire final response exactly NO_REPLY.`,
    };
  };
  const loaded = await loadSlackAgentsForConnection(deps, home, interaction.connectionId);
  if (queued) {
    if (queued.handoffFromInteractionId === interaction.id) {
      await retireSlackInteractionRoute(deps.db, interaction);
      return passedOn(
        loaded.records.find((agent) => agent.id === queued.targetSlackAgentId)?.name ?? input.agent,
      );
    }
    return refuse("This request was already passed on once. Answer it yourself.");
  }
  // Only a chat that owns an ordinary thread can hand it over; a private task
  // moved to someone's DM keeps its privacy. A route this chat already retired
  // (a crash between the two steps below) can still finish its hand-off.
  const ownRoute = slackRouteKey(interaction.slackChannelId, interaction.slackThreadTs);
  if (
    interaction.routeKey !== ownRoute &&
    interaction.routeKey !== `${ownRoute.slice(0, 200)}:moved:${interaction.id}`
  ) {
    return refuse("This chat cannot be passed on. Answer the request yourself.");
  }
  const key = slackAgentNameKey(input.agent.trim().replace(/^\+/u, ""));
  const target = loaded.records.find((agent) => agent.nameKey === key);
  if (!target) {
    return refuse(slackUnknownAgentText(input.agent.trim(), loaded.records));
  }
  if (target.id === interaction.slackAgentId) {
    return refuse(`You are ${target.name}. Answer the request yourself.`);
  }
  if (target.id === interaction.handoffFromSlackAgentId) {
    return refuse(
      `${target.name} passed this request to you. Do not hand it back; answer it yourself.`,
    );
  }
  const original = await getSlackInteractionInboxByProviderEvent(deps.db, home, {
    connectionId: interaction.connectionId,
    providerEventId: inbound,
  });
  if (!original) return refuse("The Slack message to pass on is no longer available.");
  // The person has to ask for the agent: its name (or `+name`) somewhere in
  // the message being answered, allowing one typo. A request that only fits
  // the agent's description stays with this chat.
  if (!slackTextNamesAgent(original.text, target)) {
    return refuse(
      `The message doesn't ask for ${target.name}. Answer it yourself; you may suggest the agent.`,
      "not_named",
    );
  }
  // The person who sent that message, never someone who wrote later.
  const askerSlackUserId = original.slackUserId;
  const link = await getSlackBotUserLink(
    deps.db,
    home.workspaceId,
    interaction.connectionId,
    askerSlackUserId,
  );
  const askerGrant = link
    ? await resolveSlackTargetAuthority(deps.db, {
        subjectId: link.subjectId,
        targetAccountId: target.targetAccountId,
        targetWorkspaceId: target.targetWorkspaceId,
      })
    : null;
  const routingAgent = slackRoutingAgent(target, loaded.labels.get(target.targetWorkspaceId));
  const askerIsMember = Boolean(
    askerGrant && hasPermission(askerGrant.permissions, "sessions:create"),
  );
  // An open agent also takes a linked member of the organization; the queued
  // message is checked again like any other (guests, external users and
  // shared conversations are refused there).
  const openPerson =
    target.open && !askerIsMember
      ? await openSlackAgentAskerPerson(deps, home, target, link)
      : null;
  if (openPerson && "refusal" in openPerson) {
    const client = await createOpenGeniSlackBotInteractionClient(deps, {
      ...home,
      connectionId: interaction.connectionId,
      subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
    });
    await client
      .postMessage({
        operationId: deterministicUuid(
          `slack-agent-handoff-open-refused:${interaction.id}:${inbound}:${target.id}`,
        ),
        userId: askerSlackUserId,
        text: openSlackAgentPersonRefusalText(
          deps,
          target,
          openPerson.refusal,
          {
            workspaceId: home.workspaceId,
            connectionId: interaction.connectionId,
            slackTeamId: interaction.slackTeamId,
            slackUserId: askerSlackUserId,
          },
          // Minted now: the turn handing off may have run past the link's life.
          Date.now(),
        ),
      })
      .catch(alreadyToldOnRepeat);
    return refuse(
      openPerson.refusal === "not_linked"
        ? `The person who asked cannot use ${target.name} until they link their Slack account, and was told so privately with a link. Answer what you can yourself.`
        : `The person who asked cannot use ${target.name}, and was told so privately. Answer what you can yourself.`,
    );
  }
  if (!target.open && !askerIsMember) {
    const client = await createOpenGeniSlackBotInteractionClient(deps, {
      ...home,
      connectionId: interaction.connectionId,
      subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
    });
    await client
      .postMessage({
        operationId: deterministicUuid(
          `slack-agent-handoff-denied:${interaction.id}:${inbound}:${target.id}`,
        ),
        userId: askerSlackUserId,
        text: boundedOutput(
          slackNoAccessToAgentText(
            routingAgent,
            linkUrl(
              deps,
              {
                workspaceId: target.targetWorkspaceId,
                connectionId: interaction.connectionId,
                slackTeamId: interaction.slackTeamId,
                slackUserId: askerSlackUserId,
              },
              Date.now(),
            ),
          ),
        ),
      })
      .catch(alreadyToldOnRepeat);
    return refuse(
      `The person who asked cannot use ${target.name}, and was told so privately with a link to request access. Answer what you can yourself.`,
    );
  }
  const fromName =
    loaded.records.find((agent) => agent.id === interaction.slackAgentId)?.name ?? "Opengeni";
  const note = input.note?.trim().slice(0, MAX_SLACK_HANDOFF_NOTE_CHARS);
  // The receiving agent gets the request, not the address of the agent it was
  // first sent to.
  const request = slackRequestTextForAnotherAgent(original, loaded.routing, installation.botUserId);
  const text = note ? `${request}\n\n(${fromName} passed this on: ${note})` : request;
  // Free the thread first, so the queued message starts a new chat instead of
  // continuing this one. A retry after a crash between the steps finishes the
  // hand-off (see above), and the queued row's event id makes it happen once.
  await retireSlackInteractionRoute(deps.db, interaction);
  await enqueueSlackInteractionInbox(deps.db, {
    accountId: home.accountId,
    workspaceId: home.workspaceId,
    connectionId: interaction.connectionId,
    providerEventId: handoffEventId,
    providerMessageId: `${original.providerMessageId.slice(0, 240)}:handoff`,
    slackTeamId: interaction.slackTeamId,
    slackUserId: askerSlackUserId,
    slackChannelId: interaction.slackChannelId,
    slackMessageTs: interaction.slackThreadTs,
    slackThreadTs: interaction.slackThreadTs,
    triggerKind: slackChannelIsDirectMessage(interaction.slackChannelId) ? "dm" : "app_mention",
    text: boundedSlackInboxText(text),
    hasFiles: false,
    targetSlackAgentId: target.id,
    handoffFromInteractionId: interaction.id,
    handoffFromSlackAgentId: interaction.slackAgentId,
  });
  return passedOn(target.name);
}

export type SlackAgentSuggestionResult =
  | { status: "suggested"; agent: string; message: string }
  | { status: "refused"; message: string };

/**
 * Suggest another Slack agent after this chat answers, for the
 * `slack_agent_suggest` tool. Nothing moves: the chat answers as usual, and
 * delivery then posts one server-owned line with an "Ask <Agent>" button under
 * the answer. Only an agent the asker can use is suggested, and only for a
 * Slack message the current turn answers; one suggestion per turn.
 */
export async function suggestSlackAgentForChat(
  deps: ApiRouteDeps,
  input: { grant: AccessGrant; sessionId: string; agent: string },
): Promise<SlackAgentSuggestionResult> {
  const refuse = (message: string): SlackAgentSuggestionResult => ({ status: "refused", message });
  const interaction = await getSlackInteractionForSession(deps.db, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    sessionId: input.sessionId,
  });
  if (!interaction) return refuse("Only a chat started from Slack can suggest an agent.");
  if (isOpenSlackAgentSubject(interaction.owningSubjectId)) {
    return refuse("This chat cannot suggest agents. Answer the request yourself.");
  }
  const installation = await resolveSlackInstallationRoute(deps.db, interaction.slackTeamId);
  if (
    !installation ||
    installation.accountId !== interaction.accountId ||
    installation.connectionId !== interaction.connectionId
  ) {
    return refuse("This chat's Slack installation changed. Answer the request yourself.");
  }
  const home = { accountId: installation.accountId, workspaceId: installation.workspaceId };
  // The suggestion follows this turn's answer, so it needs the turn and the
  // Slack message the turn answers.
  const turnId =
    typeof input.grant.metadata?.["turnId"] === "string"
      ? (input.grant.metadata["turnId"] as string)
      : null;
  const turnEvent = turnId
    ? await getSlackProviderEventIdForTurn(deps.db, {
        workspaceId: input.grant.workspaceId,
        sessionId: input.sessionId,
        turnId,
      })
    : { turnFound: false, providerEventId: null };
  if (!turnId || !turnEvent.providerEventId) {
    return refuse("Only an answer to a Slack message can suggest an agent.");
  }
  // Only a chat that owns an ordinary thread posts there; a private task moved
  // to someone's DM keeps its privacy.
  if (
    interaction.routeKey !== slackRouteKey(interaction.slackChannelId, interaction.slackThreadTs)
  ) {
    return refuse("This chat cannot suggest agents. Answer the request yourself.");
  }
  const loaded = await loadSlackAgentsForConnection(deps, home, interaction.connectionId);
  const key = slackAgentNameKey(input.agent.trim().replace(/^\+/u, ""));
  const target = loaded.records.find((agent) => agent.nameKey === key);
  if (!target) return refuse(slackUnknownAgentText(input.agent.trim(), loaded.records));
  if (target.id === interaction.slackAgentId) {
    return refuse(`You are ${target.name}. Answer the request yourself.`);
  }
  const original = await getSlackInteractionInboxByProviderEvent(deps.db, home, {
    connectionId: interaction.connectionId,
    providerEventId: turnEvent.providerEventId,
  });
  if (!original) return refuse("The Slack message is no longer available.");
  // Never offer an agent the person who asked cannot use, by the same rules
  // routing applies when they press the button.
  if (!(await slackAgentUsableBy(deps, home, interaction, original.slackUserId, target))) {
    return refuse(
      `The person who asked cannot use ${target.name}, so it is not suggested. Answer the request yourself.`,
    );
  }
  const suggestion = await recordSlackAgentSuggestion(deps.db, home, {
    connectionId: interaction.connectionId,
    slackAgentId: target.id,
    interactionId: interaction.id,
    turnId,
    providerEventId: turnEvent.providerEventId,
    slackTeamId: interaction.slackTeamId,
    slackUserId: original.slackUserId,
    slackChannelId: interaction.slackChannelId,
    slackThreadTs: interaction.slackThreadTs,
  });
  const suggested =
    loaded.records.find((agent) => agent.id === suggestion.slackAgentId)?.name ?? target.name;
  return {
    status: "suggested",
    agent: suggested,
    message: `Suggested ${suggested}. Answer the request yourself and don't mention the suggestion.`,
  };
}

/**
 * Whether routing would let this Slack user start a chat with the agent: as a
 * member, the agent's workspace is one their Slack messages may route to
 * (Personal workspaces count only while the organization allows them) and
 * they may start chats there; otherwise only an open agent, and only for a
 * linked, active member of the organization who is a full member of the
 * Slack team, in a conversation only that team can see.
 */
async function slackAgentUsableBy(
  deps: ApiRouteDeps,
  home: SlackRouteTenancy,
  interaction: SlackInteraction,
  slackUserId: string,
  agent: SlackAgentRecord,
): Promise<boolean> {
  const link = await getSlackBotUserLink(
    deps.db,
    home.workspaceId,
    interaction.connectionId,
    slackUserId,
  );
  if (link) {
    const [allCandidates, privacy, grant] = await Promise.all([
      listNamedSubjectSlackRoutableWorkspaces(deps.db, {
        accountId: home.accountId,
        subjectId: link.subjectId,
      }),
      getOrganizationPrivacyPreferences(deps.db, home.accountId),
      resolveSlackTargetAuthority(deps.db, {
        subjectId: link.subjectId,
        targetAccountId: agent.targetAccountId,
        targetWorkspaceId: agent.targetWorkspaceId,
      }),
    ]);
    const { candidates } = slackRouteChoicesForPersonalWorkspaces({
      personalWorkspacesEnabled: privacy.personalWorkspacesEnabled,
      candidates: allCandidates,
      dmRoute: null,
    });
    if (
      grant &&
      hasPermission(grant.permissions, "sessions:create") &&
      candidates.some((candidate) => candidate.workspaceId === agent.targetWorkspaceId)
    ) {
      return true;
    }
  }
  if (!agent.open) return false;
  const person = await openSlackAgentAskerPerson(deps, home, agent, link);
  if ("refusal" in person) return false;
  const client = await createOpenGeniSlackBotInteractionClient(deps, {
    ...home,
    connectionId: interaction.connectionId,
    subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
  });
  const facts = await client
    .slackOpenAgentAskerFacts(interaction.slackChannelId, slackUserId)
    .catch(() => null);
  return facts !== null && openSlackAgentRefusal(facts, interaction.slackTeamId) === null;
}

/**
 * Post a turn's suggestion right after its answer. A deterministic operation
 * id makes a repaired delivery post it once. Nothing is posted when the turn
 * made no suggestion or the agent was deleted since.
 */
export async function postSlackAgentSuggestionAfterAnswer(
  deps: ApiRouteDeps,
  client: OpenGeniSlackBotClient,
  interaction: SlackInteraction,
  home: SlackRouteTenancy,
  turnId: string | null | undefined,
): Promise<void> {
  if (!turnId || !deps.settings.slackWorkspaceRoutingEnabled) return;
  const suggestion = await getSlackAgentSuggestionForTurn(deps.db, home, {
    interactionId: interaction.id,
    turnId,
  });
  if (
    !suggestion ||
    suggestion.connectionId !== interaction.connectionId ||
    suggestion.slackChannelId !== interaction.slackChannelId ||
    suggestion.slackThreadTs !== interaction.slackThreadTs
  ) {
    return;
  }
  const loaded = await loadSlackAgentsForConnection(deps, home, interaction.connectionId);
  const agent = loaded.records.find((candidate) => candidate.id === suggestion.slackAgentId);
  if (!agent) return;
  const message = buildSlackAgentSuggestionMessage({
    agentName: agent.name,
    suggestionId: suggestion.id,
  });
  await client.postMessage({
    operationId: deterministicUuid(`slack-agent-suggestion:${suggestion.id}`),
    channelId: interaction.slackChannelId,
    threadTimestamp: interaction.slackThreadTs,
    text: message.text,
    blocks: message.blocks,
  });
}

/**
 * A click on "Ask <Agent>" under a suggestion: the answered message is sent
 * again, to that agent, as the person who clicked, in the same thread. It goes
 * through the same inbox and routing as the Ask form, so the agent's access is
 * checked for that person and the thread moves to the agent. The button
 * carries only the suggestion id; everything else is read from the stored
 * suggestion and the click must come from the suggestion's own message.
 */
export async function handleSlackAgentSuggestionAction(
  deps: ApiRouteDeps,
  home: SlackRouteTenancy,
  entry: SlackInteractionInboxEntry,
  suggestionId: string,
  botUserId: string | null,
): Promise<void> {
  if (!deps.settings.slackWorkspaceRoutingEnabled) return;
  const client = await createOpenGeniSlackBotInteractionClient(deps, {
    ...home,
    connectionId: entry.connectionId,
    subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
  });
  // A click that can't start anything says so privately, once.
  const unavailable = () =>
    client
      .postMessage({
        operationId: deterministicUuid(`slack-agent-suggestion-unavailable:${entry.id}`),
        userId: entry.slackUserId,
        text: "This suggestion is no longer available. No chat was started.",
      })
      .then(
        () => undefined,
        () => undefined,
      );
  const suggestion = await getSlackAgentSuggestion(deps.db, home, { suggestionId });
  if (
    !suggestion ||
    suggestion.connectionId !== entry.connectionId ||
    suggestion.slackTeamId !== entry.slackTeamId ||
    suggestion.slackChannelId !== entry.slackChannelId
  ) {
    return unavailable();
  }
  const posted = await getSlackBotPostOperation(
    deps.db,
    home.workspaceId,
    entry.connectionId,
    deterministicUuid(`slack-agent-suggestion:${suggestion.id}`),
  );
  if (posted?.slackMessageTimestamp !== entry.slackMessageTs) return unavailable();
  const loaded = await loadSlackAgentsForConnection(deps, home, entry.connectionId);
  const agent = loaded.records.find((candidate) => candidate.id === suggestion.slackAgentId);
  if (!agent) return unavailable();
  const original = await getSlackInteractionInboxByProviderEvent(deps.db, home, {
    connectionId: entry.connectionId,
    providerEventId: suggestion.providerEventId,
  });
  if (!original) return unavailable();
  // The request goes to the agent without the address of the agent it was
  // first sent to, so it is never handed straight back. When someone else
  // clicks, it is queued like a shortcut on the asker's message: their words,
  // not the clicker's, and any workspace prefix in them is ignored.
  const askedByAsker = entry.slackUserId === original.slackUserId;
  const providerEventId = `suggest:${suggestion.id}:${entry.slackUserId}`.slice(0, 255);
  await enqueueSlackInteractionInbox(deps.db, {
    accountId: home.accountId,
    workspaceId: home.workspaceId,
    connectionId: entry.connectionId,
    providerEventId,
    providerMessageId: providerEventId,
    slackTeamId: entry.slackTeamId,
    slackUserId: entry.slackUserId,
    slackChannelId: suggestion.slackChannelId,
    slackMessageTs: askedByAsker || agent.open ? suggestion.slackThreadTs : original.slackMessageTs,
    slackThreadTs: suggestion.slackThreadTs,
    // An open agent only takes mentions, DMs and thread replies.
    triggerKind: slackChannelIsDirectMessage(suggestion.slackChannelId)
      ? "dm"
      : askedByAsker || agent.open
        ? "app_mention"
        : "message_shortcut",
    text: boundedSlackInboxText(
      slackRequestTextForAnotherAgent(original, loaded.routing, botUserId),
    ),
    hasFiles: false,
    targetSlackAgentId: agent.id,
  });
  // The suggestion line changes to "<person> asked <Agent>." only once the
  // agent's chat has started (see acknowledgeSlackSession), so a click that
  // routing refuses leaves the button for others.
}

/**
 * The same agent's other recent shared chats, for the `slack_agent_chats`
 * tool (app and Slack chats alike). Reading other chats is part of Memory:
 * with Memory off the agent reads none. Private chats are never listed.
 */
export async function listSlackAgentChatsForSession(
  deps: ApiRouteDeps,
  input: { grant: AccessGrant; sessionId: string; limit?: number | undefined },
) {
  const state = await getSessionAgentMemoryState(deps.db, {
    workspaceId: input.grant.workspaceId,
    sessionId: input.sessionId,
  });
  if (!state?.agentChat) {
    return { chats: [], message: "This chat is not an agent's chat." };
  }
  const agentId = state.agent?.id ?? null;
  if (!state.agent || !agentId) {
    return { chats: [], message: "This chat's agent was deleted." };
  }
  if (!state.agent.memoryEnabled) {
    return {
      chats: [],
      message: "Memory is off for this agent, so it does not read its other chats.",
    };
  }
  if (!agentMemoryAccess(state.agent, state.chat).listChats) {
    return {
      chats: [],
      message: "This Only me agent reads its other chats only in its owner's Only me chats.",
    };
  }
  const chats = await listSlackAgentChats(deps.db, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    slackAgentId: agentId,
    excludeSessionId: input.sessionId,
    limit: input.limit ?? 10,
  });
  return {
    chats: chats.map((chat) => ({
      sessionId: chat.sessionId,
      title: chat.title,
      slackChannelId: chat.slackChannelId,
      startedBySlackUserId: chat.initiatingSlackUserId,
      startedAt: chat.createdAt.toISOString(),
    })),
    message:
      chats.length === 0
        ? "No other chats yet."
        : "Read a chat with session_events when it looks relevant.",
  };
}
