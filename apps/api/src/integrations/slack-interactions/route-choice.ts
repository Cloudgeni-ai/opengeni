import { type ApiRouteDeps, hasPermission } from "@opengeni/core";
import {
  type SlackAgentRecord,
  type SlackInteractionInboxEntry,
  type SlackRoutableWorkspace,
  answerSlackRoutePrompt,
  getOrganizationPrivacyPreferences,
  getSlackAgent,
  getSlackBotPostOperation,
  getSlackBotUserLink,
  getSlackChannelRoute,
  getSlackRoutePromptByOption,
  getSlackUserDmRoute,
  getWorkspace,
  listNamedSubjectSlackRoutableWorkspaces,
  openSlackRoutePrompt,
  resolveSlackTargetAuthority,
  settleSlackRoutePrompt,
} from "@opengeni/db";
import { organizationAgentAskerPerson } from "../organization-agents";
import {
  type LoadedSlackAgents,
  slackNoAccessToAgentText,
  slackUnknownAgentText,
} from "../slack-agents";
import { escapeSlackMrkdwn } from "../slack-app-home";
import { type OpenGeniSlackBotClient } from "../slack-bot/client";
import { type SlackMessageBlock } from "../slack-bot/messages";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import {
  type OpenSlackAgentPersonRefusal,
  slackOpenAgentLinkRequiredText,
  slackOpenAgentOrganizationMembersOnlyText,
} from "../slack-open-agents";
import {
  postSlackRouteChoiceWithAgentsCard,
  slackRouteChoiceQuestion,
  slackRouteWorkspaceMenu,
} from "../slack-route-choice-card";
import {
  type SlackRouteResolution,
  type SlackRouteTenancy,
  type SlackRoutingAgent,
  isSlackDirectMessageConversation,
  resolveSlackWorkspaceRoute,
  slackAgentAddressForEntry,
  slackAgentAddressMayMoveThread,
  slackRouteChoicesForPersonalWorkspaces,
} from "../slack-routing";
import { SlackInteractionPermanentError } from "./errors";
import { linkUrl, slackWorkspaceUrl } from "./links";
import { deterministicUuid } from "../../deterministic-uuid";
import { SLACK_INTERACTION_BOT_SUBJECT_ID, boundedOutput } from "./text";

/**
 * Gather the durable facts the routing decision needs, then decide.
 *
 * With the flag off nothing is read at all: the resolver short-circuits to the
 * installation's own workspace, so an existing single-workspace install issues
 * exactly the queries it issued before.
 */
export async function resolveSlackRouteForEntry(
  deps: ApiRouteDeps,
  home: SlackRouteTenancy,
  entry: SlackInteractionInboxEntry,
  /** Null for someone with no Opengeni identity: they have no workspaces. */
  subjectId: string | null,
  options: {
    threadTenancy: SlackRouteTenancy | null;
    askEnabled: boolean;
    botUserId: string | null;
    /** The installation's Slack agents. None keeps every decision as it was. */
    agents?: LoadedSlackAgents;
    /** The agent of the chat already mapped to this thread, if any. */
    threadAgentId?: string | null;
  },
): Promise<SlackRouteResolution> {
  const agents = options.agents?.routing ?? [];
  const base = {
    home,
    entry,
    botUserId: options.botUserId,
    threadTenancy: options.threadTenancy,
    channelRoute: null,
    dmRoute: null,
    personalWorkspaceId: null,
    candidates: [] as const,
    routingEnabled: false,
    askEnabled: false,
  } as const;
  // A mapped thread wins outright, and with the flag off nothing is consulted at
  // all, so neither case reads anything. Naming a Slack agent inside a mapped
  // thread, or choosing one on the Ask form for a message in it, is the one
  // exception: it can move the thread to that agent.
  if (
    !deps.settings.slackWorkspaceRoutingEnabled ||
    (options.threadTenancy &&
      (agents.length === 0 ||
        (!slackAgentAddressMayMoveThread(
          slackAgentAddressForEntry(entry, agents, options.botUserId),
        ) &&
          !(
            entry.targetSlackAgentId &&
            !entry.handoffFromSlackAgentId &&
            entry.targetSlackAgentId !== (options.threadAgentId ?? null)
          ))))
  ) {
    return resolveSlackWorkspaceRoute(base);
  }
  const directMessage = isSlackDirectMessageConversation(entry);
  const [channelRoute, storedDmRoute, allCandidates, privacy] = await Promise.all([
    directMessage
      ? Promise.resolve(null)
      : getSlackChannelRoute(deps.db, home, {
          connectionId: entry.connectionId,
          slackChannelId: entry.slackChannelId,
        }),
    directMessage
      ? getSlackUserDmRoute(deps.db, home, {
          connectionId: entry.connectionId,
          slackUserId: entry.slackUserId,
        })
      : Promise.resolve(null),
    subjectId
      ? listNamedSubjectSlackRoutableWorkspaces(deps.db, { accountId: home.accountId, subjectId })
      : Promise.resolve([]),
    getOrganizationPrivacyPreferences(deps.db, home.accountId),
  ]);
  // With Personal workspaces turned off, new Slack work never lands in one.
  const { candidates, dmRoute } = slackRouteChoicesForPersonalWorkspaces({
    personalWorkspacesEnabled: privacy.personalWorkspacesEnabled,
    candidates: allCandidates,
    dmRoute: storedDmRoute,
  });
  return resolveSlackWorkspaceRoute({
    ...base,
    channelRoute,
    dmRoute,
    candidates,
    // The candidate set is built from the same derived pointer, so reading it
    // again would be a second query for an answer already in hand.
    personalWorkspaceId: candidates.find((candidate) => candidate.personal)?.workspaceId ?? null,
    routingEnabled: true,
    askEnabled: options.askEnabled,
    ...(agents.length > 0
      ? {
          agents,
          threadAgentId: options.threadAgentId ?? null,
          handoffAgentId: entry.targetSlackAgentId ?? null,
          handedOffBySlackAgentId: entry.handoffFromSlackAgentId ?? null,
        }
      : {}),
  });
}

/**
 * The Opengeni person behind a message to an open agent, or why there is
 * none: the Slack account must be linked to someone who is an active, full
 * member of the installation's organization. Read live, never cached; the
 * agent works in that same organization (table CHECK), and a mismatch fails
 * closed.
 */
export async function openSlackAgentAskerPerson(
  deps: ApiRouteDeps,
  home: SlackRouteTenancy,
  agent: Pick<SlackAgentRecord, "targetAccountId">,
  link: { subjectId: string } | null,
): Promise<{ subjectId: string } | { refusal: OpenSlackAgentPersonRefusal }> {
  return await organizationAgentAskerPerson(deps.db, {
    connectionAccountId: home.accountId,
    agentAccountId: agent.targetAccountId,
    linkedSubjectId: link?.subjectId ?? null,
  });
}

/** The one private reply for a person an open agent can't take: link, or why not. */
export function openSlackAgentPersonRefusalText(
  deps: ApiRouteDeps,
  agent: Pick<SlackAgentRecord, "name">,
  refusal: OpenSlackAgentPersonRefusal,
  linkFor: Pick<
    SlackInteractionInboxEntry,
    "workspaceId" | "connectionId" | "slackTeamId" | "slackUserId"
  >,
  mintedAtMs: number,
): string {
  return boundedOutput(
    refusal === "not_linked"
      ? slackOpenAgentLinkRequiredText(agent.name, linkUrl(deps, linkFor, mintedAtMs))
      : slackOpenAgentOrganizationMembersOnlyText(agent.name),
  );
}

export async function postOpenSlackAgentPersonRefusal(
  deps: ApiRouteDeps,
  client: OpenGeniSlackBotClient,
  entry: SlackInteractionInboxEntry,
  agent: Pick<SlackAgentRecord, "name">,
  refusal: OpenSlackAgentPersonRefusal,
): Promise<void> {
  await client.postMessage({
    operationId: deterministicUuid(`slack-open-agent-person-refused:${entry.id}`),
    userId: entry.slackUserId,
    // The link token is minted for the installation's own workspace, where
    // the identity link lives and an organization member can link it.
    text: openSlackAgentPersonRefusalText(deps, agent, refusal, entry, entry.createdAt.getTime()),
  });
}

/**
 * Tell the person exactly why nothing started, in their own bot DM.
 *
 * Every branch ends with "No session was created." because the one thing a
 * refusal must never do is leave someone believing work is under way.
 *
 * Only `no_access_to_route` mints an access-request link, and it mints one for
 * the workspace they actually need rather than the installation's. The other
 * two branches deliberately do not: a prefix naming something they cannot
 * reach, and an empty candidate list, both describe a workspace Opengeni has
 * not established it will confirm to this person, so they point at an
 * administrator instead.
 */
export async function postSlackRouteRefusal(
  deps: ApiRouteDeps,
  client: OpenGeniSlackBotClient,
  entry: SlackInteractionInboxEntry,
  refusal: Extract<SlackRouteResolution, { kind: "denied" }> & Partial<SlackRouteTenancy>,
): Promise<void> {
  if (refusal.reason === "unknown_agent" || refusal.reason === "no_access_to_agent") {
    await client.postMessage({
      operationId: deterministicUuid(`slack-route-denied:${entry.id}:${refusal.reason}`),
      userId: entry.slackUserId,
      text: boundedOutput(
        refusal.reason === "unknown_agent" || !refusal.agent
          ? slackUnknownAgentText(refusal.requested ?? "", refusal.usableAgents ?? [])
          : slackNoAccessToAgentText(
              refusal.agent,
              linkUrl(
                deps,
                {
                  workspaceId: refusal.agent.targetWorkspaceId,
                  connectionId: entry.connectionId,
                  slackTeamId: entry.slackTeamId,
                  slackUserId: entry.slackUserId,
                },
                entry.createdAt.getTime(),
              ),
            ),
      ),
    });
    return;
  }
  const available = refusal.candidates.map((candidate) => candidate.label);
  const text =
    refusal.reason === "no_access_to_named"
      ? `Opengeni does not see a workspace named ${JSON.stringify(refusal.requested ?? "")} that you can start work in from here.${
          available.length > 0 ? ` You can use: ${available.join(", ")}.` : ""
        } No session was created.`
      : refusal.reason === "no_access_to_route"
        ? `Opengeni starts work from this conversation in ${
            refusal.requested ?? "another workspace"
          }, and you do not have access to it. Request access: ${linkUrl(
            deps,
            {
              // Minted for the workspace they actually need, not the
              // installation's. The token only decides which workspace an
              // access request may be raised for; approval is unchanged.
              workspaceId: refusal.workspaceId ?? entry.workspaceId,
              connectionId: entry.connectionId,
              slackTeamId: entry.slackTeamId,
              slackUserId: entry.slackUserId,
            },
            entry.createdAt.getTime(),
          )}. No session was created.`
        : // Deliberately "from this conversation" rather than "for you": in a
          // channel this also fires for someone whose only workspace is their
          // own personal one, and telling that person they have no workspace
          // at all would be false. Their bot DM still works.
          "Opengeni has no workspace it can start this task in from this conversation. Ask an Opengeni administrator to give you access to one, or message Opengeni directly to work in your own workspace. No session was created.";
  await client.postMessage({
    operationId: deterministicUuid(`slack-route-denied:${entry.id}:${refusal.reason}`),
    userId: entry.slackUserId,
    text: boundedOutput(text),
  });
}

/**
 * A workspace name as a Slack button label.
 *
 * Slack renders a button label as plain text and the stored option snapshot caps
 * it at 128 bytes, so bound it once at the boundary: the button, the row and
 * every outcome card then agree. Counted in UTF-8 bytes, because that is what
 * the CHECK counts.
 */
function boundedSlackRouteLabel(label: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(label).length <= 72) return label;
  let bounded = label;
  while (bounded.length > 0 && encoder.encode(`${bounded}...`).length > 72) {
    bounded = bounded.slice(0, -1);
  }
  return `${bounded}...`;
}

/** Sources that mean somebody, or something, actually chose this workspace. */
const SLACK_ROUTE_SOURCES_WORTH_NAMING: ReadonlySet<string> = new Set([
  // Not "thread": a mapped thread reuses the interaction that already exists,
  // so it inherits the label frozen when that interaction was created and never
  // reaches the writer below.
  "prefix",
  "channel",
  "dm_route",
  "dm_personal",
]);

/**
 * The label to freeze on a new interaction, or null to say nothing.
 *
 * `installation` and `sole_candidate` both mean there was only ever one place
 * this could go, so naming it on every message would be noise.
 *
 * Bounded with the picker's own button cap so the frozen label and the button
 * that produced it agree; the column allows 128 bytes, which is headroom.
 */
export async function routedWorkspaceLabelFor(
  deps: ApiRouteDeps,
  resolution: Extract<SlackRouteResolution, { kind: "resolved" }>,
): Promise<string | null> {
  if (!SLACK_ROUTE_SOURCES_WORTH_NAMING.has(resolution.source)) return null;
  const label = resolution.label ?? (await getWorkspace(deps.db, resolution.workspaceId))?.name;
  if (!label) return null;
  const bounded = boundedSlackRouteLabel(label);
  return bounded.length > 0 ? bounded : null;
}

/** How long a first-use picker stays answerable. */
const SLACK_ROUTE_PROMPT_TTL_MS = 24 * 60 * 60 * 1000;

/** Buttons a card can carry before it stops being readable; more become a menu. */
const MAX_SLACK_ROUTE_PROMPT_BUTTONS = 5;

/** What one card offers at most: Slack's limit for a menu group, and room for the whole card. */
const MAX_SLACK_ROUTE_PROMPT_WORKSPACES = 100;
const MAX_SLACK_ROUTE_PROMPT_AGENTS = 50;

/**
 * Ask, once, where this conversation should work.
 *
 * The card is a bot DM rather than an ephemeral message: `chat.postEphemeral`
 * returns no durable `(channel, ts)` and no `client_msg_id` echo, and the whole
 * post ledger and its reconciliation are built on both.
 *
 * Nothing is created in any workspace here. The request is parked on the prompt
 * row and re-queued only once the person answers, so a picker that is never
 * answered leaves no session, no interaction and no half-started work.
 */
export async function askSlackRouteChoice(
  deps: ApiRouteDeps,
  client: OpenGeniSlackBotClient,
  home: SlackRouteTenancy,
  entry: SlackInteractionInboxEntry,
  candidates: readonly SlackRoutableWorkspace[],
  agents: readonly SlackRoutingAgent[] = [],
  agentRecords: readonly SlackAgentRecord[] = [],
): Promise<void> {
  if (agents.length > 0) {
    await askSlackRouteChoiceWithAgents(
      deps,
      client,
      home,
      entry,
      candidates,
      agents,
      agentRecords,
    );
    return;
  }
  const offered = candidates.slice(0, MAX_SLACK_ROUTE_PROMPT_WORKSPACES);
  // Slack renders a button label as plain text and the stored snapshot caps it
  // at 128 bytes, so bound it once here: the button, the stored row and every
  // outcome card then agree, and the full name still shows in Opengeni.
  const bounded = offered.map((candidate) => ({
    ...candidate,
    label: boundedSlackRouteLabel(candidate.label),
  }));
  const opened = await openSlackRoutePrompt(deps.db, home, {
    connectionId: entry.connectionId,
    inboxId: entry.id,
    slackTeamId: entry.slackTeamId,
    slackUserId: entry.slackUserId,
    slackChannelId: entry.slackChannelId,
    slackMessageTs: entry.slackMessageTs,
    providerEventId: entry.providerEventId,
    triggerKind: entry.triggerKind,
    requestText: entry.text,
    hasFiles: entry.hasFiles,
    slackThreadTs: entry.slackThreadTs,
    messageOperationId: deterministicUuid(`slack-route-prompt:${entry.id}`),
    expiresAt: new Date(Date.now() + SLACK_ROUTE_PROMPT_TTL_MS),
    candidates: bounded,
  });
  if (!opened) return;
  // The prompt commits before the card is posted, so a transient Slack failure
  // would otherwise leave a pending row with no card in front of anybody and
  // silently deaden the conversation. Post unconditionally instead: the
  // operation id is persisted on the prompt and the card is rendered from the
  // prompt's own stored options, so a replay reproduces identical bytes and the
  // post ledger returns the completed original rather than posting twice.
  const where = opened.prompt.slackChannelId.startsWith("D")
    ? "your messages with Opengeni"
    : `<#${opened.prompt.slackChannelId}>`;
  const blocks: SlackMessageBlock[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `Opengeni can start this task in more than one workspace. Pick where ${where} should work. This choice is remembered.`,
      },
    },
    {
      type: "actions",
      block_id: "opengeni-route-choice",
      elements: [
        // Buttons while they stay readable, one menu beyond that. An earlier
        // release never stored more options than fit as buttons, so a card it
        // already posted keeps its exact bytes.
        ...(opened.prompt.options.length <= MAX_SLACK_ROUTE_PROMPT_BUTTONS
          ? opened.prompt.options.map((option) => ({
              type: "button" as const,
              action_id: "opengeni.route.select",
              value: option.id,
              text: { type: "plain_text" as const, text: option.candidateLabel },
            }))
          : [slackRouteWorkspaceMenu(opened.prompt.options)]),
        {
          type: "button" as const,
          action_id: "opengeni.route.cancel",
          value: opened.prompt.options[0]?.id ?? opened.prompt.id,
          text: { type: "plain_text" as const, text: "Not now" },
        },
      ],
    },
  ];
  // Deliberately unconditional rather than derived from the live candidate
  // count: a replay must render identical bytes, and membership can change
  // between attempts.
  const url = slackWorkspaceUrl(deps, home.workspaceId);
  blocks.push({
    type: "section",
    text: {
      type: "mrkdwn",
      text: url
        ? `You can change this later in <${url}|Opengeni>, under Capabilities, then Slack.`
        : "You can change this later in Opengeni, under Capabilities, then Slack.",
    },
  });
  await client.postMessage({
    operationId: opened.prompt.messageOperationId,
    userId: opened.prompt.slackUserId,
    text: boundedOutput(
      `Opengeni can start this task in more than one workspace. Pick where ${where} should work.`,
    ),
    blocks,
  });
}

/**
 * The picker in a channel of an installation with Slack agents: "Who should
 * answer in #channel?", one menu with an Agents group and a Workspaces group.
 * Same prompt row, same ledger and the same re-authorization on the answer.
 */
async function askSlackRouteChoiceWithAgents(
  deps: ApiRouteDeps,
  client: OpenGeniSlackBotClient,
  home: SlackRouteTenancy,
  entry: SlackInteractionInboxEntry,
  candidates: readonly SlackRoutableWorkspace[],
  agents: readonly SlackRoutingAgent[],
  agentRecords: readonly SlackAgentRecord[],
): Promise<void> {
  const offered: SlackRoutableWorkspace[] = [
    ...agents.slice(0, MAX_SLACK_ROUTE_PROMPT_AGENTS).map((agent) => ({
      accountId: agent.targetAccountId,
      workspaceId: agent.targetWorkspaceId,
      label: boundedSlackRouteLabel(agent.name),
      personal: false,
      slackAgentId: agent.id,
    })),
    ...candidates.slice(0, MAX_SLACK_ROUTE_PROMPT_WORKSPACES).map((candidate) => ({
      ...candidate,
      label: boundedSlackRouteLabel(candidate.label),
    })),
  ];
  const opened = await openSlackRoutePrompt(deps.db, home, {
    connectionId: entry.connectionId,
    inboxId: entry.id,
    slackTeamId: entry.slackTeamId,
    slackUserId: entry.slackUserId,
    slackChannelId: entry.slackChannelId,
    slackMessageTs: entry.slackMessageTs,
    providerEventId: entry.providerEventId,
    triggerKind: entry.triggerKind,
    requestText: entry.text,
    hasFiles: entry.hasFiles,
    slackThreadTs: entry.slackThreadTs,
    messageOperationId: deterministicUuid(`slack-route-prompt:${entry.id}`),
    expiresAt: new Date(Date.now() + SLACK_ROUTE_PROMPT_TTL_MS),
    candidates: offered,
  });
  if (!opened) return;
  const channel = `<#${opened.prompt.slackChannelId}>`;
  await postSlackRouteChoiceWithAgentsCard(client, {
    operationId: opened.prompt.messageOperationId,
    userId: opened.prompt.slackUserId,
    text: boundedOutput(slackRouteChoiceQuestion(channel)),
    channel,
    // Rendered from the stored options, so a replay posts the same bytes.
    options: opened.prompt.options,
    cancelValue: opened.prompt.options[0]?.id ?? opened.prompt.id,
    settingsUrl: slackWorkspaceUrl(deps, home.workspaceId),
    agentEmoji: new Map(
      agentRecords.flatMap((agent) =>
        agent.avatar.kind === "emoji" ? [[agent.id, agent.avatar.emoji] as const] : [],
      ),
    ),
    boundLabel: boundedSlackRouteLabel,
    alreadyPosted: async () =>
      (
        await getSlackBotPostOperation(
          deps.db,
          home.workspaceId,
          entry.connectionId,
          opened.prompt.messageOperationId,
        )
      )?.status === "completed",
  });
}

/**
 * Process one click on a picker.
 *
 * The stored option row is a prompt-time snapshot and is NEVER authority: the
 * chosen workspace is re-authorized live, because access can have been revoked
 * between the question and the answer.
 */
export async function handleSlackRouteChoice(
  deps: ApiRouteDeps,
  home: SlackRouteTenancy,
  entry: SlackInteractionInboxEntry,
  actionId: string,
  optionId: string,
): Promise<void> {
  if (!deps.settings.slackWorkspaceRoutingEnabled) {
    // A card can outlive the flag being turned back off. Honouring the click
    // would write a route row and start work through a path the operator has
    // disabled.
    throw new SlackInteractionPermanentError("slack_route_choice_unavailable");
  }
  const found = await getSlackRoutePromptByOption(deps.db, home, optionId);
  if (!found) throw new SlackInteractionPermanentError("slack_route_prompt_invalid");
  const { prompt, chosen } = found;
  // The same authorization pinning ordinary action handles use: a different
  // Slack human clicking someone else's card is ignored, not obeyed.
  if (prompt.slackUserId !== entry.slackUserId) {
    throw new SlackInteractionPermanentError("slack_route_prompt_user_mismatch");
  }
  const client = await createOpenGeniSlackBotInteractionClient(deps, {
    ...home,
    connectionId: entry.connectionId,
    subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
  });
  // The post ledger binds one operation id to a digest over the text, so the
  // outcome has to be part of the seed. A second click on a settled card
  // renders different bytes than the first, and reusing one id would wedge the
  // ledger rather than saying so.
  const replaceCard = async (outcome: string, text: string) => {
    await client.updateMessage({
      operationId: deterministicUuid(
        `slack-route-answered:${prompt.id}:${actionId}:${chosen.id}:${outcome}`,
      ),
      channelId: entry.slackChannelId,
      timestamp: entry.slackMessageTs,
      text,
      // Every button goes with the card, so a sibling option cannot be pressed
      // after the question is settled.
      blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
    });
  };

  if (actionId === "opengeni.route.cancel") {
    const cancelled = await settleSlackRoutePrompt(deps.db, home, {
      promptId: prompt.id,
      status: "cancelled",
    });
    await replaceCard(
      cancelled ? "cancelled" : "already_settled",
      cancelled
        ? "Opengeni did not start this task. No session was created."
        : "Opengeni already settled this choice.",
    );
    return;
  }

  const link = await getSlackBotUserLink(
    deps.db,
    home.workspaceId,
    entry.connectionId,
    entry.slackUserId,
  );
  const grant = link
    ? await resolveSlackTargetAuthority(deps.db, {
        subjectId: link.subjectId,
        targetAccountId: chosen.candidateAccountId,
        targetWorkspaceId: chosen.candidateWorkspaceId,
      })
    : null;
  if (!grant || !hasPermission(grant.permissions, "sessions:create")) {
    // Fail closed WITHOUT touching the card: the person may still have another
    // workspace on it that they can use, and replacing the card would take the
    // remaining buttons away and leave a pending prompt nobody can answer.
    await client.postMessage({
      operationId: deterministicUuid(`slack-route-denied:${prompt.id}:${chosen.id}`),
      userId: entry.slackUserId,
      text: boundedOutput(
        chosen.candidateSlackAgentId
          ? `${chosen.candidateLabel} works in a workspace you don't have access to. No chat was started. Pick another option on the card, or ask an Opengeni administrator for access.`
          : `Opengeni cannot start work in ${chosen.candidateLabel}: you do not have access to it. No session was created. Pick another workspace on the card, or ask an Opengeni administrator for access.`,
      ),
    });
    return;
  }

  // A Slack agent on the card is re-read live too: it may have been deleted
  // since the card was posted.
  const chosenAgent = chosen.candidateSlackAgentId
    ? await getSlackAgent(deps.db, {
        accountId: home.accountId,
        agentId: chosen.candidateSlackAgentId,
        connectionId: entry.connectionId,
      })
    : null;
  if (
    chosen.candidateSlackAgentId &&
    (!chosenAgent ||
      chosenAgent.connectionId !== entry.connectionId ||
      chosenAgent.targetWorkspaceId !== chosen.candidateWorkspaceId)
  ) {
    // The card loses its buttons, so the question is settled with it.
    await settleSlackRoutePrompt(deps.db, home, { promptId: prompt.id, status: "cancelled" });
    await replaceCard("agent_gone", "That agent no longer exists. No chat was started.");
    return;
  }
  const answered = await answerSlackRoutePrompt(deps.db, home, {
    promptId: prompt.id,
    targetAccountId: chosen.candidateAccountId,
    targetWorkspaceId: chosen.candidateWorkspaceId,
    ...(chosenAgent ? { slackAgentId: chosenAgent.id } : {}),
    answeredBySubjectId: grant.subjectId,
    decidedBySlackUserId: entry.slackUserId,
  });
  if (!answered.answered) {
    await replaceCard(
      "settled",
      "Opengeni already settled this choice. No new session was created.",
    );
    return;
  }
  if (chosenAgent) {
    await replaceCard(
      "answered",
      `*${escapeSlackMrkdwn(chosenAgent.name)}* answers in <#${prompt.slackChannelId}> from now on. You can change this in Opengeni under Capabilities, then Slack.`,
    );
    return;
  }
  await replaceCard(
    "answered",
    `Opengeni will use *${chosen.candidateLabel}* here. You can change this in Opengeni under Capabilities, then Slack.`,
  );
}
