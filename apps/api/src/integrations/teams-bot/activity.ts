import type { App } from "@microsoft/teams.apps";
import type { AccessGrant } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  SessionAuthorizationDeniedError,
  hasPermission,
  requireSessionAuthorization,
  withResolvedSessionAuthorization,
} from "@opengeni/core";
import {
  FeedbackConflictError,
  FeedbackTargetNotFoundError,
  type TeamsChatTarget,
  type TeamsGroupAudience,
  type TeamsInstallation,
  clearTeamsChatChoice,
  clearTeamsContextConversation,
  createFeedback,
  enqueueTeamsMessage,
  getTeamsActor,
  getTeamsAgentInWorkspace,
  getTeamsChatChoice,
  getTeamsDeliveredReply,
  getTeamsInstallation,
  invalidateTeamsGroup,
  namedSubjectIsActiveOrganizationMember,
  pruneTeamsRoutePrompts,
  putTeamsRoutePrompt,
  removeTeamsLink,
  setTeamsChatChoice,
  takeTeamsRoutePromptOption,
  teamsReplyPending,
  teamsWorkspaceName,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { organizationAgentAskerPerson } from "../organization-agents";
import { recordTeamsContext, reviseTeamsContext } from "../teams-context";
import {
  TEAMS_CANNOT_START_TEXT,
  TEAMS_SHARED_CANNOT_START_TEXT,
  TEAMS_UNREADABLE_MESSAGE_TEXT,
  type TeamsCommand,
  type TeamsExperienceReply,
  teamsAccountReply,
  teamsAppOffInConversationText,
  teamsCommand,
  teamsEventUuid,
  teamsHelp,
  teamsNotLinkedReply,
} from "../teams-experience";
import { teamsGroupMembershipChange } from "../teams-group";
import type { TeamsOnboardingBudgets } from "../teams-onboarding-limit";
import {
  type TeamsMemberFacts,
  isTeamsOrganizationAgentRoute,
  teamsFullTenantMember,
  teamsOrganizationAgentMembersOnlyText,
  teamsOrganizationAgentNotEligibleText,
  teamsOrganizationAgentRouteId,
  teamsOrganizationAgentUnavailableText,
} from "../teams-organization-agents";
import {
  type TeamsFeedback,
  type TeamsMessage,
  type TeamsMessageRejection,
  normalizeTeamsFeedback,
  normalizeTeamsMessage,
  teamsPersonalInstall,
  teamsRouteId,
  teamsServiceUrl,
  teamsTenantEnabled,
  teamsThreadlessConversationId,
  teamsUnreadablePersonalMessage,
} from "../teams-protocol";
import {
  TEAMS_NO_WORKSPACE_TEXT,
  type TeamsRouteDirectory,
  loadTeamsRouteDirectory,
  resolveTeamsRoute,
  teamsChoiceUnavailableText,
  teamsRouteOptionNamed,
  teamsRouteOptions,
  teamsRouteTargetOffered,
  teamsSwitchCardText,
  teamsSwitchCommand,
  teamsSwitchedText,
  teamsWorkspaceInReach,
} from "../teams-routing";
import {
  type TeamsRoutedPayload,
  type TeamsTarget,
  proofLink,
  teamsSharedConversationsEnabled,
} from "./context";
import {
  experienceState,
  onboardingBudgets,
  replyToUnconnectedTeamsTenant,
  sendTeamsOnboarding,
  welcomeTeamsInstall,
} from "./onboarding";
import {
  DUPLICATE_REPLY,
  type TeamsReplies,
  type TeamsTypingLoop,
  deliveryConversation,
  keepTeamsTyping,
  send,
  sendReserved,
  sendTeamsReply,
  teamsReplies,
} from "./replies";
import {
  actorGrant,
  groupAudience,
  ownPersonalWorkspaceGrant,
  routeActor,
  teamsChatPersonalWorkspace,
  teamsIdentity,
  teamsRoutingState,
  teamsTargetGrant,
} from "./route-authority";

const typingLoops = new WeakMap<ApiRouteDeps, Map<string, TeamsTypingLoop>>();

/** Shows that Opengeni is working on a reply. Teams clears it when the next message arrives. */
export async function sendTyping(app: App, m: TeamsTarget): Promise<void> {
  await app.api
    .fromServiceUrl({ serviceUrl: teamsServiceUrl(m.serviceUrl) })
    .conversations.createActivity(deliveryConversation(m), {
      type: "typing",
      ...(m.threadId ? { replyToId: m.threadId } : {}),
    });
}

/**
 * Help and account commands: fixed replies that never reach the agent.
 * Returns null when the message should continue down the normal path, as
 * "link" does for someone who isn't linked yet. In an organization that
 * isn't connected, help and unlink also carry the way to connect it.
 */
async function answerTeamsCommand(
  deps: ApiRouteDeps,
  app: App,
  m: TeamsMessage,
  i: TeamsInstallation | null,
  command: TeamsCommand,
): Promise<string | null> {
  const active = i?.active ? i : null;
  const unconnected = { deps, tenantId: m.tenantId };
  // The button opens account linking, or the organization's connection when
  // it isn't connected yet; only ever sent in a 1:1 chat.
  const linkUrl = () => proofLink(deps, m, active);
  if (command === "help") {
    const grant = active ? await teamsIdentity(deps, active, m.actorId) : null;
    await sendTeamsReply(
      app,
      m,
      teamsHelp({
        ...experienceState(
          m.personal,
          active,
          grant,
          // Shared conversations only answer once the organization is connected.
          Boolean(active) && teamsSharedConversationsEnabled(deps, m.tenantId),
          unconnected,
        ),
        ...(active && grant && m.personal
          ? await teamsRoutingState(deps, active, {
              actorId: m.actorId,
              subjectId: grant.subjectId,
            })
          : {}),
      }),
      linkUrl,
    );
    return "help_sent";
  }
  if (command === "link") {
    if (!active || !(await teamsIdentity(deps, active, m.actorId))) return null;
    await sendTeamsReply(app, m, teamsAccountReply("already_linked"));
    return "link_already_linked";
  }
  if (!m.personal) {
    await sendTeamsReply(app, m, teamsAccountReply("not_personal"));
    return "unlink_not_personal";
  }
  // The stored link, even when the person has since lost workspace access:
  // anyone may always remove their own link.
  const subjectId = active ? await getTeamsActor(deps.db, active, m.actorId) : null;
  if (!active || !subjectId) {
    await sendTeamsReply(
      app,
      m,
      teamsNotLinkedReply(experienceState(true, active, null, false, unconnected)),
      linkUrl,
    );
    return "unlink_not_linked";
  }
  if (command === "unlink") {
    await sendTeamsReply(app, m, teamsAccountReply("confirm"));
    return "unlink_confirmation_sent";
  }
  await removeTeamsLink(deps.db, active, subjectId);
  await sendTeamsReply(app, m, teamsAccountReply("done"));
  return "unlinked";
}

/** Records a thumbs up or down on an agent reply as Opengeni feedback on its chat and turn. */
export async function recordTeamsFeedback(deps: ApiRouteDeps, f: TeamsFeedback): Promise<string> {
  if (f.botId.toLowerCase() !== `28:${deps.settings.teamsBotClientId!.toLowerCase()}`)
    return "bot_identity_mismatch";
  if (!teamsTenantEnabled(deps.settings, f.tenantId)) return "tenant_disabled";
  if (!teamsConversationAllowed(deps, f)) return "channel_disabled";
  const i = await getTeamsInstallation(deps.db, f.tenantId);
  if (!i?.active) return "feedback_installation_inactive";
  const reply = await getTeamsDeliveredReply(deps.db, i, {
    conversationId: f.conversationId,
    providerMessageId: f.replyToId,
  });
  let grant: AccessGrant | null;
  /** The linked person who rated, when the chat runs as someone else (an organization agent). */
  let asker: string | null = null;
  if (deps.settings.teamsWorkspaceRoutingEnabled && reply?.personal) {
    // With workspace routing a 1:1 chat may run outside the installation's
    // workspace, so its reply is rated with the authority the chat runs with,
    // read live as before every delivery: its linked owner (an active
    // organization member) with their own access to the chat's workspace, or
    // an organization agent's grant while the owner may still use it. Never
    // the installation workspace's.
    const identity = await teamsIdentity(deps, i, f.actorId);
    if (!identity) return "feedback_actor_unlinked";
    if (reply.subject_id !== identity.subjectId) return "feedback_target_missing";
    // routeActor checks the route's owner again, read live.
    const actor = await routeActor(deps, i, reply, f.actorId);
    grant = actor?.grant ?? null;
    if (actor && isTeamsOrganizationAgentRoute(reply)) asker = actor.subjectId;
  } else {
    // Channels, group chats and installations without routing: as before.
    const identity = await actorGrant(deps, i, f.actorId);
    if (!identity) return "feedback_actor_unlinked";
    if (!reply || (reply.personal && reply.subject_id !== identity.subjectId))
      return "feedback_target_missing";
    grant = reply.session_workspace_id
      ? await ownPersonalWorkspaceGrant(deps, i, identity.subjectId, reply.session_workspace_id)
      : identity;
  }
  // The same permissions the HTTP feedback route requires for feedback on a chat.
  if (
    !grant ||
    !(["workspace:read", "sessions:create", "sessions:read"] as const).every((permission) =>
      hasPermission(grant.permissions, permission),
    )
  )
    return "feedback_not_permitted";
  const save = (turnId: string | null) => () =>
    createFeedback(deps.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      principalKind: grant.principalKind ?? null,
      request: {
        idempotencyKey: teamsEventUuid("teams-feedback", `${i.tenant_id}:${f.eventId}`),
        sessionId: reply.session_id,
        ...(turnId ? { turnId } : {}),
        sentiment: f.sentiment,
        ...(f.comment ? { comment: f.comment } : {}),
      },
      ...(asker ? { onBehalfOf: { subjectId: asker } } : {}),
      server: { version: deps.settings.serverVersion, revision: deps.settings.deploymentRevision },
    });
  try {
    const authorization = await requireSessionAuthorization(deps, grant, {
      sessionId: reply.session_id,
      operation: "session.feedback.write",
      surface: "core",
    });
    const run = (turnId: string | null) =>
      authorization
        ? withResolvedSessionAuthorization(authorization, save(turnId))
        : save(turnId)();
    let result;
    try {
      result = await run(reply.turn_id);
    } catch (error) {
      // A turn that no longer exists still leaves feedback on the chat.
      if (!(error instanceof FeedbackTargetNotFoundError) || !reply.turn_id) throw error;
      result = await run(null);
    }
    return result.replayed ? "feedback_replayed" : "feedback_recorded";
  } catch (error) {
    // A deleted session, or one this person can no longer see, is treated
    // like the HTTP feedback route treats it: not found.
    if (
      error instanceof FeedbackTargetNotFoundError ||
      error instanceof SessionAuthorizationDeniedError
    )
      return "feedback_target_missing";
    if (error instanceof FeedbackConflictError) return "feedback_conflict";
    if (error instanceof HTTPException && error.status >= 400 && error.status < 500)
      return "feedback_not_permitted";
    throw error;
  }
}

/** Personal chats always; group chats and channels only when allowlisted. */
function teamsConversationAllowed(
  deps: ApiRouteDeps,
  c: Pick<TeamsMessage, "tenantId" | "personal" | "groupChat" | "conversationId" | "channelId">,
): boolean {
  if (c.personal) return true;
  return c.groupChat
    ? deps.settings.teamsBotAllowedGroupChatIds.includes(`${c.tenantId}:${c.conversationId}`)
    : Boolean(c.channelId) &&
        deps.settings.teamsBotAllowedChannelIds.includes(`${c.tenantId}:${c.channelId}`);
}

/**
 * A 1:1 message with a file or image, or no text, is told to send text, in an
 * admitted tenant and within the short-reply budget. It never fails the
 * activity.
 */
async function replyToUnreadableMessage(
  deps: ApiRouteDeps,
  app: App,
  m: NonNullable<ReturnType<typeof teamsUnreadablePersonalMessage>>,
  budgets: TeamsOnboardingBudgets = onboardingBudgets(deps),
): Promise<string> {
  if (!teamsTenantEnabled(deps.settings, m.tenantId)) return "unreadable_message_ignored";
  try {
    const reply = await budgets.reminder.reserve(m.tenantId, m.actorId);
    if (!reply) return "unreadable_message_limited";
    await sendReserved(reply, () => send(app, m, TEAMS_UNREADABLE_MESSAGE_TEXT));
    return "unreadable_message_notice_sent";
  } catch {
    return "unreadable_message_notice_failed";
  }
}

/**
 * A mention in a group chat or channel that isn't turned on gets a short,
 * bounded reply saying so, instead of silence. It never fails the activity.
 */
async function replyToDisabledConversation(
  deps: ApiRouteDeps,
  app: App,
  m: TeamsMessage,
  budgets: TeamsOnboardingBudgets = onboardingBudgets(deps),
): Promise<string> {
  try {
    const reply = await budgets.sharedNotice.reserve(m.tenantId, m.actorId);
    if (!reply) return "channel_disabled";
    await sendReserved(reply, () =>
      send(app, m, teamsAppOffInConversationText(deps.settings.teamsAppName)),
    );
    return "channel_disabled_notice_sent";
  } catch {
    return "channel_disabled_notice_failed";
  }
}

/**
 * Handles one Teams activity. Call it only with an activity the Teams SDK has
 * authenticated (Connector JWT, audience, issuer, expiry and service URL);
 * it never authenticates anything itself.
 */
export async function handleTeamsActivity(
  deps: ApiRouteDeps,
  app: App,
  body: unknown,
): Promise<{ status: number }> {
  const observed = (reason: string) =>
    deps.observability?.info("Teams authenticated activity outcome", { reason });
  const botId = `28:${deps.settings.teamsBotClientId!.toLowerCase()}`;
  const change = teamsGroupMembershipChange(body, botId);
  if (change) {
    const installation = await getTeamsInstallation(deps.db, change.tenantId);
    if (installation?.active) {
      await invalidateTeamsGroup(deps.db, installation, change.conversationId);
      // Someone added to the chat must not get answers built from
      // messages Teams did not show them.
      const added = (body as { membersAdded?: unknown[] } | null)?.membersAdded;
      if (Array.isArray(added) && added.length)
        await clearTeamsContextConversation(
          deps.db,
          installation,
          teamsThreadlessConversationId(change.conversationId),
        );
    }
    return { status: 200 };
  }
  const install = teamsPersonalInstall(body);
  if (install) {
    if (install.botId.toLowerCase() !== botId) observed("bot_identity_mismatch");
    else if (!teamsTenantEnabled(deps.settings, install.tenantId)) observed("tenant_disabled");
    else {
      const welcome = await welcomeTeamsInstall(deps, app, install);
      observed(welcome.outcome);
      return { status: welcome.status };
    }
    return { status: 200 };
  }
  const feedback = normalizeTeamsFeedback(body);
  if (feedback) {
    observed(await recordTeamsFeedback(deps, feedback));
    return { status: 200 };
  }
  // Edits and deletions update recorded context; they never start work.
  try {
    if (await reviseTeamsContext(deps, body)) {
      observed("context_revised");
      return { status: 200 };
    }
  } catch {
    observed("context_revise_failed");
    return { status: 200 };
  }
  const ignored: TeamsMessageRejection[] = [];
  const m = normalizeTeamsMessage(body, (diagnostic) => ignored.push(diagnostic));
  // Every human message in an approved channel or group chat is kept as
  // bounded context for the next mention there, except commands to
  // Opengeni such as "help". Only a mention below starts work; a failed
  // write never blocks it.
  let recorded = false;
  if (!(m && teamsCommand(m.text)))
    try {
      recorded = await recordTeamsContext(deps, body);
      if (recorded) observed("context_recorded");
    } catch {
      observed("context_record_failed");
    }
  for (const diagnostic of ignored) {
    // With resource-specific consent most recorded messages carry no
    // mention: that is expected, not worth a log line each.
    if (recorded && diagnostic.reason === "missing_mention") continue;
    deps.observability?.info("Teams authenticated activity ignored", { ...diagnostic });
  }
  if (!m) {
    const unreadable = teamsUnreadablePersonalMessage(body);
    if (unreadable && unreadable.botId.toLowerCase() === botId) {
      const replies = teamsReplies(deps, app, { ...unreadable, activityId: unreadable.eventId });
      const outcome = await replyToUnreadableMessage(deps, replies.app, unreadable);
      observed(replies.duplicate() ? "reply_duplicate" : outcome);
    }
    return { status: 200 };
  }
  if (m.botId.toLowerCase() !== botId) {
    observed("bot_identity_mismatch");
    return { status: 200 };
  }
  // Replies the bot sends itself are sent once per activity.
  const replies = teamsReplies(deps, app, { ...m, activityId: m.eventId });
  const { once } = replies;
  const duplicate = () => {
    observed("reply_duplicate");
    return { status: 200 };
  };
  // The way forward for people whose organization isn't connected yet; never
  // fails the activity.
  const unconnected = async () => {
    try {
      const outcome = await once(() =>
        replyToUnconnectedTeamsTenant(deps, replies.app, m, "message"),
      );
      observed(outcome === DUPLICATE_REPLY ? "reply_duplicate" : outcome);
    } catch {
      observed("onboarding_reply_failed");
    }
  };
  if (!teamsTenantEnabled(deps.settings, m.tenantId)) {
    await unconnected();
    return { status: 200 };
  }
  if (!teamsConversationAllowed(deps, m)) {
    const outcome = await replyToDisabledConversation(deps, replies.app, m);
    observed(replies.duplicate() ? "reply_duplicate" : outcome);
    return { status: 200 };
  }
  const i = await getTeamsInstallation(deps.db, m.tenantId);
  const command = teamsCommand(m.text);
  if (command) {
    const answered = await once(() => answerTeamsCommand(deps, replies.app, m, i, command));
    if (answered === DUPLICATE_REPLY) return duplicate();
    if (answered) {
      observed(answered);
      return { status: 200 };
    }
  }
  if (!i?.active) {
    await unconnected();
    return { status: 200 };
  }
  // Workspace routing is a 1:1 matter: group chats and channels keep the
  // installation's workspace and read every message as before.
  if (deps.settings.teamsWorkspaceRoutingEnabled && m.personal)
    return await routeTeamsPersonalMessage(deps, app, m, i, replies, observed);
  const grant = await actorGrant(deps, i, m.actorId);
  if (!grant) {
    const sent = await once(async () => {
      // Identity bearers are never sent to channels or shared conversations.
      if (m.personal)
        await sendTeamsOnboarding(
          replies.app,
          m,
          "link",
          proofLink(deps, m, i),
          deps.settings.teamsAppName,
        );
      else
        await send(
          replies.app,
          m,
          "Send me a direct message to link your Opengeni account, then mention me here again.",
        );
    });
    if (sent === DUPLICATE_REPLY) return duplicate();
    return { status: 200 };
  }
  if (!hasPermission(grant.permissions, "sessions:create")) {
    // One person's access is explained only to them.
    try {
      const sent = await once(() =>
        send(replies.app, m, m.personal ? TEAMS_CANNOT_START_TEXT : TEAMS_SHARED_CANNOT_START_TEXT),
      );
      observed(sent === DUPLICATE_REPLY ? "reply_duplicate" : "sessions_create_denied");
    } catch {
      observed("sessions_create_denied_reply_failed");
    }
    return { status: 200 };
  }
  let audience: TeamsGroupAudience | undefined;
  if (m.groupChat) {
    try {
      audience = await groupAudience(deps, i, m, async (value) =>
        app.api
          .fromServiceUrl({ serviceUrl: teamsServiceUrl(value.serviceUrl) })
          .conversations.getMembers(value.conversationId),
      );
      if (!audience.some((x) => x.actorId === m.actorId && x.subjectId === grant.subjectId))
        throw new Error("teams_group_sender_missing");
    } catch {
      await invalidateTeamsGroup(deps.db, i, m.conversationId, {
        revision: i.group_revision,
      });
      const sent = await once(() =>
        send(
          replies.app,
          m,
          "I couldn’t verify this chat’s access. Everyone needs workspace access and a linked Opengeni account. Message me privately to connect, then @mention me here.",
        ),
      );
      if (sent === DUPLICATE_REPLY) return duplicate();
      return { status: 200 };
    }
  }
  // A 1:1 chat lands in the sender's own Personal workspace; channels
  // and group chats stay in the installation's workspace.
  const sessionWorkspaceId = m.personal
    ? await teamsChatPersonalWorkspace(deps, i, grant.subjectId)
    : null;
  const routeId = teamsRouteId(m, i.generation, grant.subjectId, sessionWorkspaceId);
  const eventId = `${m.identity}:${i.generation}`;
  const queued = await enqueueTeamsMessage(deps.db, i, {
    routeId,
    actorId: m.actorId,
    subjectId: grant.subjectId,
    personal: m.personal,
    sessionWorkspaceId,
    channelId: m.channelId,
    ...(audience ? { groupAudience: audience, groupRevision: i.group_revision } : {}),
    conversationId: m.conversationId,
    threadId: m.threadId,
    serviceUrl: m.serviceUrl,
    botId: m.botId,
    eventId,
    payload: m,
  });
  // A redelivered message is already being answered, or was answered.
  if (!queued.queued) return { status: 200 };
  startTeamsTyping(deps, app, m, i, queued, eventId, observed);
  return { status: 200 };
}

/** Shows Teams' typing indicator until the queued message is answered. */
function startTeamsTyping(
  deps: ApiRouteDeps,
  app: App,
  m: TeamsMessage,
  i: TeamsInstallation,
  queued: { routeId: string; replySequence: number },
  eventId: string,
  observed: (reason: string) => void,
): void {
  let loops = typingLoops.get(deps);
  if (!loops) typingLoops.set(deps, (loops = new Map()));
  void keepTeamsTyping({
    loops,
    key: queued.routeId,
    eventId,
    send: () => sendTyping(app, m),
    pending: () => teamsReplyPending(deps.db, i, { eventId, replySequence: queued.replySequence }),
  }).catch(() => {
    // The indicator is a courtesy; the reply is delivered either way.
    observed("typing_stopped");
  });
}

/**
 * A linked person's 1:1 message with workspace routing: switch commands,
 * then the route (see teams-routing.ts), then the queue. The person's
 * identity and their access to the chosen workspace are read live here,
 * again inside the enqueue transaction, at session admission and before
 * every delivery. A route that doesn't work is refused with the reason;
 * nothing starts in another workspace instead.
 */
async function routeTeamsPersonalMessage(
  deps: ApiRouteDeps,
  app: App,
  m: TeamsMessage,
  i: TeamsInstallation,
  replies: TeamsReplies,
  observed: (reason: string) => void,
): Promise<{ status: number }> {
  const reply = async (outcome: string, text: string | TeamsExperienceReply) => {
    const sent = await replies.once(() =>
      typeof text === "string" ? send(replies.app, m, text) : sendTeamsReply(replies.app, m, text),
    );
    observed(sent === DUPLICATE_REPLY ? "reply_duplicate" : outcome);
    return { status: 200 };
  };
  const identity = await teamsIdentity(deps, i, m.actorId);
  if (!identity) {
    const sent = await replies.once(() =>
      sendTeamsOnboarding(
        replies.app,
        m,
        "link",
        proofLink(deps, m, i),
        deps.settings.teamsAppName,
      ),
    );
    observed(sent === DUPLICATE_REPLY ? "reply_duplicate" : "link_required");
    return { status: 200 };
  }
  const who = { actorId: m.actorId, subjectId: identity.subjectId };
  const directory = await loadTeamsRouteDirectory(deps.db, i, identity.subjectId);
  const remember = (target: TeamsChatTarget) =>
    setTeamsChatChoice(deps.db, i, { ...who, ...target });
  const optionLabels = (target: TeamsChatTarget) => {
    const agent = target.agentId
      ? directory.agents.find(
          (a) => a.id === target.agentId && a.targetWorkspaceId === target.workspaceId,
        )
      : undefined;
    return {
      // An agent anyone in the organization may use can live in a workspace
      // that isn't one of the person's.
      workspaceLabel:
        directory.candidates.find((c) => c.workspaceId === target.workspaceId)?.label ??
        agent?.targetWorkspaceLabel ??
        "",
      agentName: agent?.name ?? null,
    };
  };
  // A card option counts only while it is still one of the person's options.
  const stillOffered = (target: TeamsChatTarget) => teamsRouteTargetOffered(directory, target);
  const showCard = async (waiting: TeamsMessage | null) => {
    const options = teamsRouteOptions(directory);
    if (options.length === 0) return await reply("route_no_workspace", TEAMS_NO_WORKSPACE_TEXT);
    if (options.length === 1 && !waiting) {
      const only = options[0]!;
      await remember(only);
      return await reply(
        "route_single_choice",
        `You have one ${only.agentId ? "agent" : "workspace"}: **${only.title}**. New messages go there.`,
      );
    }
    await putTeamsRoutePrompt(deps.db, i, {
      ...who,
      payload: waiting ? (waiting as unknown as Record<string, unknown>) : null,
      options,
    });
    void pruneTeamsRoutePrompts(deps.db, i).catch(() => {
      // Pruning is housekeeping; the next card tries again.
    });
    const choice = waiting ? null : await getTeamsChatChoice(deps.db, i, who);
    return await reply(waiting ? "route_asked" : "route_card_sent", {
      text: teamsSwitchCardText(options, choice ? optionLabels(choice) : null, Boolean(waiting)),
      choices: options.map((option, index) => ({
        title: `${index + 1}. ${option.title}`,
        command: `switch ${index + 1}`,
      })),
    });
  };

  const command = teamsSwitchCommand(m.text);
  if (command?.kind === "list") return await showCard(null);
  if (command?.kind === "pick") {
    const taken = await takeTeamsRoutePromptOption(deps.db, i, {
      ...who,
      position: command.position,
    });
    if (!taken || !stillOffered(taken.target))
      return await reply(
        "route_choice_expired",
        "That choice is no longer available. Send **switch** to see your workspaces and agents again.",
      );
    await remember(taken.target);
    const labels = optionLabels(taken.target);
    const waiting = taken.payload as TeamsMessage | null;
    if (!waiting) return await reply("route_switched", teamsSwitchedText(labels));
    return await enqueueRoutedMessage(deps, app, i, waiting, identity.subjectId, {
      target: taken.target,
      text: waiting.text,
      ...labels,
      announce: true,
      directory,
      replies,
      observed,
    });
  }
  const named = command?.kind === "named" ? teamsRouteOptionNamed(directory, command.name) : null;
  // "switch to dark mode" names nothing here: it's a request, not a switch.
  // A single unknown word ("switch Desgin") is most likely a typo.
  if (command?.kind === "named" && (named || !/\s/u.test(command.name.trim()))) {
    const option = named;
    if (option === "ambiguous")
      return await reply(
        "route_choice_ambiguous",
        `More than one workspace or agent is called **${command.name}**. Send **switch** and pick one by number.`,
      );
    if (!option)
      return await reply(
        "route_choice_unknown",
        `You have no workspace or agent called **${command.name}**. Send **switch** to see them.`,
      );
    await remember(option);
    return await reply("route_switched", teamsSwitchedText(optionLabels(option)));
  }

  const choice = await getTeamsChatChoice(deps.db, i, who);
  const resolution = resolveTeamsRoute({
    text: m.text,
    appName: deps.settings.teamsAppName,
    directory,
    choice,
  });
  switch (resolution.kind) {
    case "denied": {
      if (resolution.forgetChoice) {
        await clearTeamsChatChoice(deps.db, i, who);
        // A workspace the person can no longer see is still named to them.
        if (choice && !directory.candidates.some((c) => c.workspaceId === choice.workspaceId))
          return await reply(
            "route_choice_unavailable",
            teamsChoiceUnavailableText(
              await teamsWorkspaceName(deps.db, {
                accountId: i.account_id,
                workspaceId: choice.workspaceId,
              }),
            ),
          );
      }
      return await reply("route_denied", resolution.text);
    }
    case "hint":
      return await reply("route_address_hint", resolution.text);
    case "ask":
      return await showCard(resolution.text === undefined ? m : { ...m, text: resolution.text });
    case "resolved":
      // Addressing a workspace, an agent or the main assistant is for this
      // one message; only a switch changes the chat's choice.
      return await enqueueRoutedMessage(deps, app, i, m, identity.subjectId, {
        ...resolution,
        oneOff: resolution.source === "prefix" || resolution.source === "main",
        directory,
        replies,
        observed,
      });
  }
}

/** What Teams says about the sender of a 1:1 message, or null when it can't say. */
async function readTeamsSender(app: App, m: TeamsMessage): Promise<TeamsMemberFacts | null> {
  try {
    const member = await app.api
      .fromServiceUrl({ serviceUrl: teamsServiceUrl(m.serviceUrl) })
      .conversations.getMemberById(m.conversationId, m.actorId);
    return member && typeof member === "object" ? (member as TeamsMemberFacts) : null;
  } catch {
    return null;
  }
}

/**
 * Queues a routed 1:1 message once the person's live access to its
 * workspace holds. Someone that workspace doesn't let start chats can still
 * ask an agent anyone in the organization may use, as the agent (see
 * teams-organization-agents.ts), when Teams says they are a full member of
 * the tenant; members keep their own chat, unchanged.
 */
async function enqueueRoutedMessage(
  deps: ApiRouteDeps,
  app: App,
  i: TeamsInstallation,
  m: TeamsMessage,
  subjectId: string,
  route: {
    target: TeamsChatTarget;
    text: string;
    workspaceLabel: string;
    agentName: string | null;
    announce: boolean;
    /** A one-off `in <Workspace>: …` (or app-name) message: its replies name the workspace. */
    oneOff?: boolean;
    directory: TeamsRouteDirectory;
    replies: TeamsReplies;
    observed: (reason: string) => void;
  },
): Promise<{ status: number }> {
  const { target, replies, observed } = route;
  const reply = async (outcome: string, text: string) => {
    const sent = await replies.once(() => send(replies.app, m, text));
    observed(sent === DUPLICATE_REPLY ? "reply_duplicate" : outcome);
    return { status: 200 };
  };
  const canStart = async (db: ApiRouteDeps["db"]) => {
    const grant = await teamsTargetGrant(db, i, subjectId, target.workspaceId);
    return Boolean(grant && hasPermission(grant.permissions, "sessions:create"));
  };
  const refuse = async () =>
    await reply(
      "sessions_create_denied",
      `Your Opengeni account can't start chats in **${route.workspaceLabel || "that workspace"}**. Send **switch** to choose another workspace. No chat was started.`,
    );
  // The agent in that workspace, read live in `db` (the enqueue transaction).
  const liveAgent = async (db: ApiRouteDeps["db"], agentId: string) => {
    const agent = await getTeamsAgentInWorkspace(db, {
      accountId: i.account_id,
      workspaceId: target.workspaceId,
      agentId,
    });
    return agent && agent.accountId === i.account_id ? agent : null;
  };
  const directoryAgent = target.agentId
    ? (route.directory.agents.find(
        (agent) => agent.id === target.agentId && agent.targetWorkspaceId === target.workspaceId,
      ) ?? null)
    : null;
  // The installation's own workspace keeps a route with no session workspace,
  // as before; any other workspace is named on the route and checked again in
  // the enqueue transaction.
  const sessionWorkspaceId = target.workspaceId === i.workspace_id ? null : target.workspaceId;
  const eventId = `${m.identity}:${i.generation}`;
  let senderChecked = false;
  for (let attempt = 0; ; attempt += 1) {
    const member = await canStart(deps.db);
    const organizationAgent = !member && directoryAgent?.open ? directoryAgent : null;
    if (!member && !organizationAgent) return await refuse();
    if (organizationAgent && !senderChecked) {
      senderChecked = true;
      // Teams must say this is a full member of the connected tenant, and
      // Opengeni that the linked person is an active member of the
      // organization (as Slack asks of its open agents).
      if (
        !teamsFullTenantMember(await readTeamsSender(app, m), {
          tenantId: i.tenant_id,
          actorId: m.actorId,
        })
      )
        return await reply(
          "organization_agent_not_eligible",
          teamsOrganizationAgentNotEligibleText(organizationAgent.name),
        );
      const person = await organizationAgentAskerPerson(deps.db, {
        connectionAccountId: i.account_id,
        agentAccountId: organizationAgent.targetAccountId,
        linkedSubjectId: subjectId,
      });
      if ("refusal" in person)
        return await reply(
          "organization_agent_person_refused",
          teamsOrganizationAgentMembersOnlyText(organizationAgent.name),
        );
    }
    const routeId = organizationAgent
      ? teamsOrganizationAgentRouteId(
          m,
          i.generation,
          subjectId,
          sessionWorkspaceId,
          organizationAgent.id,
        )
      : teamsRouteId(m, i.generation, subjectId, sessionWorkspaceId, target.agentId);
    const payload: TeamsRoutedPayload = {
      ...m,
      text: route.text,
      teamsRouting: {
        workspaceLabel: route.workspaceLabel,
        agentName: route.agentName,
        // An organization agent's first reply always says where it went and
        // who can see it.
        announce: route.announce || Boolean(organizationAgent),
        ...(route.oneOff ? { oneOff: true } : {}),
      },
    };
    let queued: Awaited<ReturnType<typeof enqueueTeamsMessage>>;
    try {
      queued = await enqueueTeamsMessage(deps.db, i, {
        routeId,
        actorId: m.actorId,
        subjectId,
        personal: true,
        sessionWorkspaceId,
        authorizeSessionWorkspace: async (tx, checked) => {
          if (checked.workspaceId !== target.workspaceId || checked.agentId !== target.agentId)
            return false;
          if (organizationAgent)
            return Boolean(
              (await namedSubjectIsActiveOrganizationMember(tx, {
                accountId: i.account_id,
                subjectId,
              })) &&
              (await liveAgent(tx, organizationAgent.id))?.organizationAccess &&
              (await teamsWorkspaceInReach(tx, i, subjectId, target.workspaceId)),
            );
          return (
            (await canStart(tx)) &&
            (!checked.agentId || Boolean(await liveAgent(tx, checked.agentId)))
          );
        },
        agentId: target.agentId,
        channelId: null,
        conversationId: m.conversationId,
        threadId: m.threadId,
        serviceUrl: m.serviceUrl,
        botId: m.botId,
        eventId,
        payload,
      });
    } catch (error) {
      // The organization's reach changed while access was checked: check again, once.
      if (error instanceof Error && error.message === "teams_reach_changed" && attempt === 0)
        continue;
      // Access changed between the check above and the queue's own check.
      if (
        error instanceof Error &&
        (error.message === "teams_route_unavailable" || error.message === "teams_reach_changed")
      )
        return organizationAgent
          ? await reply(
              "organization_agent_unavailable",
              teamsOrganizationAgentUnavailableText(organizationAgent.name),
            )
          : await refuse();
      throw error;
    }
    if (!queued.queued) return { status: 200 };
    startTeamsTyping(deps, app, m, i, queued, eventId, observed);
    return { status: 200 };
  }
}
