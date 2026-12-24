import type { AccessGrant } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  type SlackInteraction,
  type SlackInteractionActionHandle,
  type SlackInteractionActionKind,
  type SlackInteractionInboxEntry,
  claimSlackAgentOpenNotice,
  getSlackAgentSuggestion,
  getSlackBotPostOperation,
  getSlackInteractionById,
  listPendingSlackInteractionMessageActionHandles,
  rekeySlackInteractionRoute,
  reserveSlackInteractionActionHandles,
  resolveSlackInteractionFirstTaskHint,
  settleSlackInteractionActionHandles,
  touchSlackAgentUserState,
} from "@opengeni/db";
import {
  type LoadedSlackAgents,
  buildSlackAgentSuggestionAskedMessage,
  loadSlackAgentsForConnection,
  renderSlackAgentStartLine,
  slackAgentHintLine,
} from "../slack-agents";
import { type OpenGeniSlackBotClient } from "../slack-bot/client";
import { SlackBotProviderError } from "../slack-bot/api";
import { type SlackMessageBlock } from "../slack-bot/messages";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import { isOpenSlackAgentSubject, renderSlackOpenAgentStartLine } from "../slack-open-agents";
import type { SlackRouteTenancy } from "../slack-routing";
import { permanentSlackDeliveryError, slackDeliveryErrorCode } from "./errors";
import { openSessionText, slackAcknowledgementSessionUrl } from "./links";
import { slackContinueInstruction, withSlackPreviousContinuationCopy } from "./session-policy";
import { deterministicUuid } from "../../deterministic-uuid";
import {
  MAX_SLACK_TEXT_CHARS,
  SLACK_ACTION_ID_BY_KIND,
  SLACK_ACTION_TTL_MS,
  SLACK_INTERACTION_BOT_SUBJECT_ID,
  boundedOutput,
  isDirectMessageShortcut,
  slackChannelIsDirectMessage,
  slackRouteKey,
} from "./text";
import { escapeXmlText } from "@opengeni/contracts/values";

/**
 * Say where the work went, quietly.
 *
 * The line exists to stop work landing somewhere surprising, so it appears only
 * when the routing decision was a genuine choice: a null label means routing is
 * off, or the person had exactly one workspace anyway, and a constant footer on
 * every message would be noise rather than information.
 *
 * The label is frozen on the interaction rather than looked up here, because a
 * workspace rename between the original post and a reconciliation would make the
 * post ledger's byte comparison raise.
 */
export function withWorkspaceLine(
  label: string | null,
  text: string,
  blocks?: SlackMessageBlock[],
): { text: string; blocks?: SlackMessageBlock[] } {
  if (!label) return blocks ? { text, blocks } : { text };
  const suffix = `\n-> ${label}`;
  // Reserve the suffix rather than truncating after the fact, so the bounded
  // body plus the line still fits.
  const body = boundedOutput(text, MAX_SLACK_TEXT_CHARS - suffix.length);
  const line: SlackMessageBlock = {
    type: "context",
    elements: [{ type: "mrkdwn", text: `-> ${label}` }],
  };
  return {
    text: `${body}${suffix}`,
    ...(blocks ? { blocks: [...blocks, line] } : {}),
  };
}

/**
 * The post-ledger seed for one interaction's messages.
 *
 * The ledger binds one operation id to a digest over the rendered bytes, so
 * adding the workspace line under an unchanged id would wedge every interaction
 * with a claimed-but-unposted row. But bumping the id for interactions whose
 * bytes did NOT change is not free either: their ledger rows become unreachable,
 * so a repair or a cross-deploy retry posts a duplicate instead of finding the
 * completed original, and an action handle still points at the old operation.
 *
 * Only a labelled interaction renders different bytes, and the label is written
 * once at insert and never updated, so it is a stable discriminator. Version the
 * id on the label rather than on the release: a labelled interaction can only
 * have been created by an image that already renders the line, and every
 * pre-existing and unlabelled interaction keeps its exact ledger identity.
 *
 * A compact interaction (one with a frozen `startMessageLine`) names its
 * workspace once, on its first message, and nowhere else. For a labelled one
 * that is again different bytes from what an older image renders for the same
 * message, so its ids move once more, to `:v3`. Unlabelled interactions render
 * the same bytes in both formats and keep their ids.
 */
export function slackPostSeed(
  interaction: Pick<SlackInteraction, "routedWorkspaceLabel" | "startMessageLine">,
  seed: string,
): string {
  if (!interaction.routedWorkspaceLabel) return seed;
  return interaction.startMessageLine === null ? `${seed}:v2` : `${seed}:v3`;
}

/**
 * The acknowledgement seed for interactions that already carry a frozen
 * "Using" line from before new acknowledgements stopped including it.
 *
 * The old line was written once at session bind and never changes, so a
 * historical retry must keep the same ledger identity and bytes. New
 * interactions bind no line and use the original acknowledgement seed.
 */
export function slackDefaultsLinePostSeed(
  interaction: Pick<SlackInteraction, "sessionDefaultsLine">,
  seed: string,
): string {
  return interaction.sessionDefaultsLine ? `${seed}:defaults` : seed;
}

/**
 * The post operation of an interaction's first message.
 *
 * A compact first message shares no bytes with anything an older image renders
 * for the same interaction, so it has its own seed: an older image repairing it
 * during a rolling deploy posts a second message rather than wedging on a digest
 * conflict. Every handle on the first message carries this id.
 */
export function slackAcknowledgementOperationId(
  interaction: Pick<
    SlackInteraction,
    "id" | "routedWorkspaceLabel" | "sessionDefaultsLine" | "startMessageLine"
  >,
): string {
  if (interaction.startMessageLine !== null) {
    return deterministicUuid(`slack-ack:${interaction.id}:start`);
  }
  return deterministicUuid(
    slackDefaultsLinePostSeed(
      interaction,
      slackPostSeed(interaction, `slack-ack:${interaction.id}`),
    ),
  );
}

/** Where a compact task's first message says the task came from. */
export type SlackStartMessageOrigin =
  | { kind: "task" }
  | { kind: "private_dm_message" }
  | { kind: "private_conversation" }
  | { kind: "reaction"; emoji: string; inDirectMessage?: boolean };

/**
 * The opening sentence of a new task's first Slack message.
 *
 * The sentence itself links to the session, and a routed workspace is named
 * inline, here and on no other message. The private variants keep their privacy
 * sentence, and the reaction variant keeps its how-to, because a reaction-started
 * task has no button and never shows the one-time hint.
 *
 * Rendered once when the session binds and frozen as `startMessageLine`, so a
 * later change to the web base URL or the workspace name cannot change the bytes
 * of a message the post and update ledgers already hold.
 */
export function renderSlackStartMessageLine(input: {
  sessionUrl: string;
  routedWorkspaceLabel: string | null;
  origin: SlackStartMessageOrigin;
}): string {
  const where = input.routedWorkspaceLabel
    ? ` in *${escapeXmlText(input.routedWorkspaceLabel)}*`
    : "";
  switch (input.origin.kind) {
    case "private_dm_message":
      return `<${input.sessionUrl}|Opengeni started a private task>${where} from the selected DM message. The source DM was not opened to the bot or made workspace-visible.`;
    case "private_conversation":
      return `<${input.sessionUrl}|Opengeni started a private task>${where} from the selected Slack conversation. Results stay private unless a separate authorized publication is approved.`;
    case "reaction":
      return input.origin.inDirectMessage === false
        ? `<${input.sessionUrl}|Opengeni started this task>${where} from the :${input.origin.emoji}: reaction. If the request is unclear, Opengeni will ask in this thread. Mention Opengeni in this thread to continue, or reply \`stop\` to stop.`
        : `<${input.sessionUrl}|Opengeni started this task>${where} from the :${input.origin.emoji}: reaction. If the request is unclear, Opengeni will ask in this thread. Reply here to continue, or reply \`stop\` to stop.`;
    case "task":
      return `<${input.sessionUrl}|Opengeni started this task>${where}.`;
  }
}

/**
 * The start line to freeze for a mention, command, DM, or shortcut task, or
 * null to keep the previous format. Null only when the deployment has no
 * absolute web base URL, which the acknowledgement then reports exactly as it
 * always did.
 */
function slackStartMessageLineForEntry(
  deps: ApiRouteDeps,
  interaction: Pick<SlackInteraction, "workspaceId" | "visibility" | "routedWorkspaceLabel">,
  sessionId: string,
  entry: Pick<SlackInteractionInboxEntry, "triggerKind" | "slackChannelId">,
): string | null {
  const sessionUrl = slackAcknowledgementSessionUrl(deps, interaction.workspaceId, sessionId);
  if (!sessionUrl) return null;
  const directMessageShortcut = isDirectMessageShortcut(entry);
  return renderSlackStartMessageLine({
    sessionUrl,
    routedWorkspaceLabel: interaction.routedWorkspaceLabel,
    origin: directMessageShortcut
      ? { kind: "private_dm_message" }
      : interaction.visibility === "private" && entry.triggerKind !== "dm"
        ? { kind: "private_conversation" }
        : { kind: "task" },
  });
}

/**
 * The start line for a chat a Slack agent answers: "<Agent> is on it", who
 * passed it on, and the one-time "next time" hint. Anything else, including a
 * private task, keeps the ordinary line. Records that the person used the
 * agent; the hint claim is replay-stable, so a repair renders the same bytes.
 */
export async function slackStartMessageLineForAgentEntry(
  deps: ApiRouteDeps,
  home: SlackRouteTenancy,
  interaction: Pick<
    SlackInteraction,
    | "id"
    | "workspaceId"
    | "visibility"
    | "routedWorkspaceLabel"
    | "slackAgentId"
    | "owningSubjectId"
  > &
    Partial<Pick<SlackInteraction, "handoffFromSlackAgentId">>,
  sessionId: string,
  entry: Pick<
    SlackInteractionInboxEntry,
    "triggerKind" | "slackChannelId" | "connectionId" | "slackUserId"
  >,
  context: { agents: LoadedSlackAgents; source: string; botUserId: string | null },
): Promise<string | null> {
  const agent = interaction.slackAgentId
    ? context.agents.records.find((candidate) => candidate.id === interaction.slackAgentId)
    : undefined;
  if (agent && isOpenSlackAgentSubject(interaction.owningSubjectId)) {
    // An open chat has no link (only members can open it) and tells each
    // person once that members of the workspace can read what they say.
    const notice = await claimSlackAgentOpenNotice(deps.db, home, {
      connectionId: entry.connectionId,
      slackAgentId: agent.id,
      slackUserId: entry.slackUserId,
      interactionId: interaction.id,
    });
    return renderSlackOpenAgentStartLine({
      agentName: agent.name,
      workspaceName: context.agents.labels.get(agent.targetWorkspaceId) ?? null,
      handedOffByName: null,
      notice,
    });
  }
  const privateTask =
    isDirectMessageShortcut(entry) ||
    (interaction.visibility === "private" && entry.triggerKind !== "dm");
  if (!agent || privateTask) {
    return slackStartMessageLineForEntry(deps, interaction, sessionId, entry);
  }
  const sessionUrl = slackAcknowledgementSessionUrl(deps, interaction.workspaceId, sessionId);
  if (!sessionUrl) return null;
  // The hint is claimed once per person and agent. Someone who already typed
  // the name uses up the claim without being shown it.
  const claim = await touchSlackAgentUserState(deps.db, home, {
    connectionId: entry.connectionId,
    slackAgentId: agent.id,
    slackUserId: entry.slackUserId,
    hintInteractionId: interaction.id,
  });
  const showHint = claim.showHint && context.source !== "agent_name";
  const handedOffBy = interaction.handoffFromSlackAgentId
    ? context.agents.records.find(
        (candidate) => candidate.id === interaction.handoffFromSlackAgentId,
      )
    : undefined;
  return renderSlackAgentStartLine({
    sessionUrl,
    agentName: agent.name,
    handedOffByName: handedOffBy?.name ?? null,
    hint: showHint
      ? slackAgentHintLine(agent, context.botUserId, {
          // The channel's "Who answers" chose this agent: a workspace prefix
          // still reaches Opengeni itself there. Not for an open agent, whose
          // workspace the person may not be able to use.
          plainOpengeniWorkspace:
            context.source === "channel" && !agent.open
              ? (context.agents.labels.get(agent.targetWorkspaceId) ?? null)
              : null,
        })
      : null,
  });
}

/** The start line to freeze for a reaction-started task, or null (see above). */
export function slackStartMessageLineForReaction(
  deps: ApiRouteDeps,
  interaction: Pick<SlackInteraction, "workspaceId" | "routedWorkspaceLabel" | "slackChannelId">,
  sessionId: string,
  emoji: string,
): string | null {
  const sessionUrl = slackAcknowledgementSessionUrl(deps, interaction.workspaceId, sessionId);
  if (!sessionUrl) return null;
  return renderSlackStartMessageLine({
    sessionUrl,
    routedWorkspaceLabel: interaction.routedWorkspaceLabel,
    origin: {
      kind: "reaction",
      emoji,
      inDirectMessage: slackChannelIsDirectMessage(interaction.slackChannelId),
    },
  });
}

/**
 * A compact task's first message: the frozen opening sentence, a note once the
 * requester stopped it, the one-time hint when this interaction won it, and at
 * most one button (Stop while running, Resume once stopped, none once settled).
 *
 * A pure function of frozen facts and the handle it is given, so a repair, a
 * retried click, and the settle update each reproduce their exact bytes. The
 * button is rendered from the handle whatever its status: a repair after the
 * button was pressed must still match the bytes the post ledger holds.
 */
function slackStartMessage(
  deps: ApiRouteDeps,
  startMessageLine: string,
  options: {
    hint: boolean;
    stopped: boolean;
    button: SlackInteractionActionHandle | null;
    /**
     * Whether the message lives in a bot DM, where every reply continues the
     * task; a channel thread continues only on a mention. Must be the same for
     * every render of one message, so the post and update ledgers stay stable.
     */
    inDirectMessage: boolean;
  },
): { text: string; blocks: SlackMessageBlock[] } {
  const text = `${startMessageLine}${options.stopped ? "\nStopped." : ""}${
    options.hint ? slackStartMessageFirstTaskHintText(deps, options.inDirectMessage) : ""
  }`;
  const button = options.button;
  return {
    text,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text } },
      ...(button
        ? [
            {
              type: "actions" as const,
              block_id: `opengeni_start_${button.messageOperationId}`,
              elements: [
                {
                  type: "button" as const,
                  action_id: SLACK_ACTION_ID_BY_KIND[button.actionKind],
                  value: button.id,
                  text: {
                    type: "plain_text" as const,
                    text: button.actionKind === "session_resume" ? "Resume" : "Stop",
                    emoji: true,
                  },
                  ...(button.actionKind === "session_pause" ? { style: "danger" as const } : {}),
                },
              ],
            },
          ]
        : []),
    ] as SlackMessageBlock[],
  };
}

/**
 * After a chat started from a suggestion's button posts its first message,
 * the suggestion line becomes "<person> asked <Agent>." without the button.
 * Best effort: a lost update leaves a button that re-sends the same request.
 */
async function markSlackAgentSuggestionAsked(
  deps: ApiRouteDeps,
  entry: SlackInteractionInboxEntry,
): Promise<void> {
  const match = /^suggest:([0-9a-f-]{36}):/u.exec(entry.providerEventId);
  if (!match) return;
  const home = { accountId: entry.accountId, workspaceId: entry.workspaceId };
  const suggestion = await getSlackAgentSuggestion(deps.db, home, { suggestionId: match[1]! });
  if (!suggestion || suggestion.connectionId !== entry.connectionId) return;
  const posted = await getSlackBotPostOperation(
    deps.db,
    home.workspaceId,
    entry.connectionId,
    deterministicUuid(`slack-agent-suggestion:${suggestion.id}`),
  );
  if (!posted?.slackMessageTimestamp) return;
  const loaded = await loadSlackAgentsForConnection(deps, home, entry.connectionId);
  const agent = loaded.records.find((candidate) => candidate.id === suggestion.slackAgentId);
  if (!agent) return;
  const asked = buildSlackAgentSuggestionAskedMessage({
    agentName: agent.name,
    slackUserId: entry.slackUserId,
  });
  const client = await createOpenGeniSlackBotInteractionClient(deps, {
    ...home,
    connectionId: entry.connectionId,
    subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
  });
  await client.updateMessage({
    operationId: deterministicUuid(`slack-agent-suggestion-asked:${suggestion.id}`),
    channelId: suggestion.slackChannelId,
    timestamp: posted.slackMessageTimestamp,
    text: asked.text,
    blocks: asked.blocks,
  });
}

export async function acknowledgeSlackSession(
  deps: ApiRouteDeps,
  client: OpenGeniSlackBotClient,
  interaction: SlackInteraction,
  entry: SlackInteractionInboxEntry,
) {
  if (!interaction.sessionId) {
    throw new Error("Slack acknowledgement requires a bound session");
  }
  const directMessageShortcut = isDirectMessageShortcut(entry);
  const privateHandoff =
    !directMessageShortcut && interaction.visibility === "private" && entry.triggerKind !== "dm";
  const privateBotDm = directMessageShortcut || privateHandoff;
  const operationId = slackAcknowledgementOperationId(interaction);
  // The post ledger binds this fixed operation id to a digest over the message
  // text, and this function re-runs on every acknowledgement repair. Resolving
  // the hint freezes it durably before the post, so a repair renders identical
  // bytes; a failure here raises into the retryable inbox path rather than
  // binding the ledger to a hint-less acknowledgement it can never revise.
  // An open chat has its own one-time notice instead, in its start line.
  const showHint = isOpenSlackAgentSubject(interaction.owningSubjectId)
    ? false
    : await resolveSlackInteractionFirstTaskHint(deps.db, {
        // The identity link is HOME; the interaction row is TARGET.
        workspaceId: entry.workspaceId,
        interactionWorkspaceId: interaction.workspaceId,
        connectionId: entry.connectionId,
        slackUserId: entry.slackUserId,
        interactionId: interaction.id,
      });
  const startMessageLine = interaction.startMessageLine;
  const sessionId = interaction.sessionId;
  // "<Agent> is on it" is posted as the agent.
  const agentIdentity = interaction.slackAgentId
    ? await client.sessionIdentity(interaction.workspaceId, sessionId)
    : undefined;
  const button =
    startMessageLine !== null
      ? await reserveSlackStartMessageButton(deps, interaction, operationId, {
          actionKind: "session_pause",
          actionKey: `${operationId}:session_pause`,
        })
      : null;
  const ack = await withSlackPreviousContinuationCopy(
    // A private task's first message is posted to the bot DM before its route
    // is rekeyed there, so a repair must not read the old channel. The
    // previous format never names the mention.
    startMessageLine === null ||
      privateBotDm ||
      slackChannelIsDirectMessage(interaction.slackChannelId),
    async (inDirectMessage) => {
      const acknowledgement =
        startMessageLine !== null
          ? slackStartMessage(deps, startMessageLine, {
              hint: showHint,
              stopped: false,
              inDirectMessage,
              button,
            })
          : await legacySlackAcknowledgement(deps, interaction, {
              sessionId,
              operationId,
              showHint,
              directMessageShortcut,
              privateHandoff,
            });
      return client.postMessage({
        operationId,
        ...(agentIdentity ? { identity: agentIdentity } : {}),
        ...(privateBotDm
          ? { userId: entry.slackUserId }
          : {
              channelId: entry.slackChannelId,
              ...(entry.triggerKind === "slash_command"
                ? {}
                : { threadTimestamp: entry.slackThreadTs ?? entry.slackMessageTs }),
            }),
        text: acknowledgement.text,
        ...(acknowledgement.blocks ? { blocks: acknowledgement.blocks } : {}),
      });
    },
  );
  if (entry.triggerKind === "slash_command" || privateBotDm) {
    const rekeyed = await rekeySlackInteractionRoute(deps.db, {
      ...interaction,
      routeKey: slackRouteKey(ack.channelId, ack.timestamp),
      slackChannelId: ack.channelId,
      slackThreadTs: ack.timestamp,
      ackSlackMessageTs: ack.timestamp,
      repairUnacknowledgedPrivateShortcutDelivery: privateBotDm,
    });
    if (!rekeyed) throw new Error("Slack acknowledgement could not rekey its durable route");
  }
  if (entry.providerEventId.startsWith("suggest:")) {
    await markSlackAgentSuggestionAsked(deps, entry).catch((error: unknown) => {
      console.warn("[slack-agent-suggestion] could not mark the suggestion as asked", {
        interactionId: interaction.id,
        error: error instanceof Error ? error.name : "unknown",
      });
    });
  }
  if (interaction.startMessageLine !== null) {
    // The task may have settled while this post was still being retried, when
    // the delivery pump had no posted message to take the button off.
    const current = await getSlackInteractionById(deps.db, {
      accountId: interaction.accountId,
      workspaceId: interaction.workspaceId,
      interactionId: interaction.id,
    });
    if (current && SLACK_SETTLED_DELIVERY_STATES.has(current.terminalDeliveryState)) {
      await retireSlackStartMessageButton(deps, client, current, {
        accountId: entry.accountId,
        workspaceId: entry.workspaceId,
      });
    }
  }
}

/** Delivery states that mean the task itself settled. */
const SLACK_SETTLED_DELIVERY_STATES: ReadonlySet<SlackInteraction["terminalDeliveryState"]> =
  new Set(["completed", "failed", "cancelled"]);

/**
 * Reserve the one button a compact first message carries. The action key is
 * deterministic, so a repair or a retried click finds the same handle and
 * renders the same bytes. Null when the task has no Slack requester to bind it
 * to, in which case the message has no button at all.
 */
async function reserveSlackStartMessageButton(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
  messageOperationId: string,
  action: { actionKind: "session_pause" | "session_resume"; actionKey: string },
): Promise<SlackInteractionActionHandle | null> {
  if (!interaction.sessionId || !interaction.initiatingSlackUserId) return null;
  // Nobody can press a button on an open chat: its owner is the agent.
  if (isOpenSlackAgentSubject(interaction.owningSubjectId)) return null;
  const [handle] = await reserveSlackInteractionActionHandles(deps.db, {
    interaction,
    sessionEventSequence: 0,
    messageOperationId,
    expiresAt: new Date(Date.now() + SLACK_ACTION_TTL_MS),
    actions: [action],
  });
  return handle ?? null;
}

/**
 * The acknowledgement exactly as interactions bound before compact messages
 * render it: a separate session link, any frozen defaults line, the Status and
 * Stop buttons, and the workspace line. Kept byte for byte because a repair of
 * an acknowledgement that is already in the post ledger must reproduce it.
 */
async function legacySlackAcknowledgement(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
  input: {
    sessionId: string;
    operationId: string;
    showHint: boolean;
    directMessageShortcut: boolean;
    privateHandoff: boolean;
  },
): Promise<{ text: string; blocks?: SlackMessageBlock[] }> {
  const started = input.directMessageShortcut
    ? `Opengeni started a private task from the selected DM message. ${openSessionText(deps, interaction.workspaceId, input.sessionId)} The source DM was not opened to the bot or made workspace-visible.`
    : input.privateHandoff
      ? `Opengeni started a private task from the selected Slack conversation. ${openSessionText(deps, interaction.workspaceId, input.sessionId)} Results stay private unless a separate authorized publication is approved.`
      : `Opengeni started this task. ${openSessionText(deps, interaction.workspaceId, input.sessionId)}`;
  const startedWithDefaults = interaction.sessionDefaultsLine
    ? `${started}\n${interaction.sessionDefaultsLine}`
    : started;
  const text = `${startedWithDefaults}${input.showHint ? slackFirstTaskHintText(deps) : ""}`;
  const controls = await controlActionBlocks(deps, interaction, {
    messageOperationId: input.operationId,
    sessionEventSequence: 0,
    state: "active",
  });
  // The approval and control cards let `text` and `blocks[0]` diverge, so the
  // line is appended to each independently rather than assuming they match.
  return withWorkspaceLine(
    interaction.routedWorkspaceLabel,
    text,
    controls.length > 0
      ? ([{ type: "section", text: { type: "mrkdwn", text } }, ...controls] as SlackMessageBlock[])
      : undefined,
  );
}

/**
 * The one-time onboarding sentence on a compact task's first message: how to
 * continue and stop it, and where to find the rest. Scheduling is deliberately
 * not named here. Whether the agent can create a schedule depends on the
 * session's tools and the person's `scheduled_tasks:manage`, neither of which
 * is frozen with this text, so the live-gated `<command> info` card names it.
 *
 * Same determinism note as `slackFirstTaskHintText`: the configured command is
 * the only input that is not frozen.
 */
function slackStartMessageFirstTaskHintText(deps: ApiRouteDeps, inDirectMessage: boolean): string {
  const command = deps.settings.slackCommand;
  return `\n\nFirst time here: ${slackContinueInstruction(inDirectMessage)} to continue, or reply \`stop\` to stop. Run \`${command} info\` for more.`;
}

/**
 * The one-time onboarding sentence shown on a Slack identity's first
 * acknowledged task in one installation, in the previous message format.
 *
 * Rendering is a pure function of the configured command plus the frozen
 * `firstTaskHint` fact, so every re-render of the same acknowledgement produces
 * the same bytes for the digest-bound post ledger.
 *
 * Note the one remaining input that is not frozen: the text embeds
 * `settings.slackCommand`. Changing that setting between an acknowledgement
 * post and a later repair of the same interaction would diverge the digest and
 * conflict its post operation. The command is deployment configuration that
 * must already match the registered Slack slash command, so it does not change
 * under a live installation; a deployment that does rename it should drain
 * in-flight Slack interactions first.
 */
export function slackFirstTaskHintText(deps: ApiRouteDeps): string {
  const command = deps.settings.slackCommand;
  return `\n\nFirst time here: reply in this thread to continue this task, or reply \`stop\` to stop it. Start a new top-level DM or run \`${command}\` again for a new task. Run \`${command} info\` any time for the full summary.`;
}

export async function acknowledgeSlackReactionSession(
  deps: ApiRouteDeps,
  client: OpenGeniSlackBotClient,
  interaction: SlackInteraction,
  emoji: string,
) {
  if (!interaction.sessionId) {
    throw new Error("Slack reaction acknowledgement requires a bound session");
  }
  if (interaction.startMessageLine !== null) {
    // The frozen line already names the emoji and the workspace; a reaction
    // task has no button, so the message is the line alone.
    await client.postMessage({
      operationId: deterministicUuid(`slack-reaction-ack:${interaction.id}:start`),
      channelId: interaction.slackChannelId,
      threadTimestamp: interaction.slackThreadTs,
      text: interaction.startMessageLine,
    });
    return;
  }
  const started = `Opengeni started from the :${emoji}: reaction. ${openSessionText(deps, interaction.workspaceId, interaction.sessionId)} If the intended action is unclear, Opengeni will ask in this thread. Reply here to continue, or reply \`stop\` to stop.`;
  const rendered = withWorkspaceLine(
    interaction.routedWorkspaceLabel,
    interaction.sessionDefaultsLine ? `${started}\n${interaction.sessionDefaultsLine}` : started,
  );
  await client.postMessage({
    operationId: deterministicUuid(
      slackDefaultsLinePostSeed(
        interaction,
        slackPostSeed(interaction, `slack-reaction-ack:${interaction.id}`),
      ),
    ),
    channelId: interaction.slackChannelId,
    threadTimestamp: interaction.slackThreadTs,
    text: rendered.text,
  });
}

/**
 * Swap the one button on a compact task's first message after its lifecycle
 * action ran: Stop becomes Resume (with a `Stopped.` note), Resume becomes Stop.
 *
 * The replacement is reserved under a key derived from the pressed handle, so a
 * retry finds the same one, the message is re-rendered from its frozen line, and
 * only then is the pressed handle settled, without superseding the replacement
 * it now sits next to. The update has its own seed: an older image renders the
 * previous format for the same click under a different id.
 */
export async function swapSlackStartMessageButton(
  deps: ApiRouteDeps,
  client: OpenGeniSlackBotClient,
  interaction: SlackInteraction & { startMessageLine: string },
  pressed: SlackInteractionActionHandle,
  result: string,
  message: { channelId: string; timestamp: string },
) {
  const stopped = pressed.actionKind === "session_pause";
  const nextKind = stopped ? "session_resume" : "session_pause";
  const next = await reserveSlackStartMessageButton(deps, interaction, pressed.messageOperationId, {
    actionKind: nextKind,
    actionKey: `${pressed.messageOperationId}:${nextKind}:${pressed.id}`,
  });
  await withSlackPreviousContinuationCopy(
    slackChannelIsDirectMessage(interaction.slackChannelId),
    (inDirectMessage) => {
      const rendered = slackStartMessage(deps, interaction.startMessageLine, {
        hint: interaction.firstTaskHint === true,
        stopped,
        button: next,
        inDirectMessage,
      });
      return client.updateMessage({
        operationId: deterministicUuid(`slack-start-update:${pressed.id}:${result}`),
        channelId: message.channelId,
        timestamp: message.timestamp,
        text: rendered.text,
        blocks: rendered.blocks,
      });
    },
  );
  await settleSlackInteractionActionHandles(deps.db, {
    accountId: pressed.accountId,
    workspaceId: pressed.workspaceId,
    handleId: pressed.id,
    result,
    supersedeSiblings: false,
  });
}

/**
 * A `stop` reply pauses exactly like the Stop button, so the first message
 * should say so too: swap its pending Stop to Resume, as a press would.
 * Nothing to do for the previous format, a task without a button (a reaction),
 * or a first message that already shows Resume or has settled.
 *
 * The pause has already committed, so a first message Slack no longer has does
 * not fail the reply.
 */
export async function showSlackStartMessageStopped(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  interaction: SlackInteraction,
  entry: SlackInteractionInboxEntry,
) {
  if (interaction.startMessageLine === null || !interaction.sessionId) return;
  const operationId = slackAcknowledgementOperationId(interaction);
  const stop = (
    await listPendingSlackInteractionMessageActionHandles(deps.db, {
      accountId: interaction.accountId,
      workspaceId: interaction.workspaceId,
      interactionId: interaction.id,
      messageOperationId: operationId,
    })
  ).find((handle) => handle.actionKind === "session_pause");
  if (!stop) return;
  // The first message is written by the bot credential, so its ledger row is HOME.
  const post = await getSlackBotPostOperation(
    deps.db,
    entry.workspaceId,
    entry.connectionId,
    operationId,
  );
  if (post?.status !== "completed" || !post.slackChannelId || !post.slackMessageTimestamp) {
    return;
  }
  const client = await createOpenGeniSlackBotInteractionClient(deps, {
    accountId: entry.accountId,
    workspaceId: entry.workspaceId,
    connectionId: entry.connectionId,
    subjectId: grant.subjectId,
    sessionId: interaction.sessionId,
  });
  try {
    await swapSlackStartMessageButton(
      deps,
      client,
      { ...interaction, startMessageLine: interaction.startMessageLine },
      stop,
      "paused",
      { channelId: post.slackChannelId, timestamp: post.slackMessageTimestamp },
    );
  } catch (error) {
    if (!permanentSlackStartMessageUpdateError(error)) throw error;
    console.warn("[slack-interactions] first message not marked stopped", {
      code: slackDeliveryErrorCode(error),
    });
  }
}

/**
 * Take the button off a compact task's first message once the task settles.
 *
 * Called from the delivery pump when an interaction reaches a terminal
 * delivery state, before that state commits, so a transient failure retries
 * with the delivery. The update id is derived from the pending handle it
 * retires, so a retry reproduces the same operation and a later settle (after a
 * follow-up turn put nothing back) finds no pending handle and does nothing.
 *
 * The first message's own acknowledgement calls it too, once its post
 * completes, for a task that settled while that post was still being retried:
 * the pump found nothing posted to update then.
 *
 * A first message Slack no longer has, or that can no longer be updated, is not
 * worth failing a delivery over: the handle is retired anyway.
 */
export async function retireSlackStartMessageButton(
  deps: ApiRouteDeps,
  client: OpenGeniSlackBotClient,
  claimed: SlackInteraction,
  home: { accountId: string; workspaceId: string },
) {
  if (claimed.startMessageLine === null) return;
  // Re-read: the caller's snapshot can predate the frozen hint decision, and the
  // settle update must render the same bytes on every attempt.
  const interaction =
    (await getSlackInteractionById(deps.db, {
      accountId: claimed.accountId,
      workspaceId: claimed.workspaceId,
      interactionId: claimed.id,
    })) ?? claimed;
  if (interaction.startMessageLine === null) return;
  const operationId = slackAcknowledgementOperationId(interaction);
  const pending = await listPendingSlackInteractionMessageActionHandles(deps.db, {
    accountId: interaction.accountId,
    workspaceId: interaction.workspaceId,
    interactionId: interaction.id,
    messageOperationId: operationId,
  });
  const first = pending[0];
  if (!first) return;
  // The first message is written by the bot credential, so its ledger row is HOME.
  const post = await getSlackBotPostOperation(
    deps.db,
    home.workspaceId,
    interaction.connectionId,
    operationId,
  );
  // Not posted yet: leave the button alone rather than retire it under a
  // message that may still appear with it.
  if (post?.status !== "completed" || !post.slackChannelId || !post.slackMessageTimestamp) {
    return;
  }
  const postedChannelId = post.slackChannelId;
  const postedTimestamp = post.slackMessageTimestamp;
  const startMessageLine = interaction.startMessageLine;
  try {
    await withSlackPreviousContinuationCopy(
      slackChannelIsDirectMessage(interaction.slackChannelId),
      (inDirectMessage) => {
        const message = slackStartMessage(deps, startMessageLine, {
          hint: interaction.firstTaskHint === true,
          stopped: false,
          button: null,
          inDirectMessage,
        });
        return client.updateMessage({
          operationId: deterministicUuid(`slack-start-settled:${first.id}`),
          channelId: postedChannelId,
          timestamp: postedTimestamp,
          text: message.text,
          blocks: message.blocks,
        });
      },
    );
  } catch (error) {
    if (!permanentSlackStartMessageUpdateError(error)) throw error;
    console.warn("[slack-interactions] first message button not retired", {
      code: slackDeliveryErrorCode(error),
    });
  }
  for (const handle of pending) {
    await settleSlackInteractionActionHandles(deps.db, {
      accountId: handle.accountId,
      workspaceId: handle.workspaceId,
      handleId: handle.id,
      result: "task_settled",
      stale: true,
    });
  }
}

function permanentSlackStartMessageUpdateError(error: unknown): boolean {
  return (
    permanentSlackDeliveryError(error) ||
    (error instanceof SlackBotProviderError &&
      (error.code === "cant_update_message" || error.code === "edit_window_closed"))
  );
}

export async function controlActionBlocks(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
  input: {
    messageOperationId: string;
    sessionEventSequence: number;
    state: "active" | "paused";
  },
): Promise<SlackMessageBlock[]> {
  if (!interaction.sessionId || !interaction.initiatingSlackUserId) return [];
  const kinds: SlackInteractionActionKind[] = [
    "session_status",
    input.state === "paused" ? "session_resume" : "session_pause",
  ];
  const handles = await reserveSlackInteractionActionHandles(deps.db, {
    interaction,
    sessionEventSequence: input.sessionEventSequence,
    messageOperationId: input.messageOperationId,
    expiresAt: new Date(Date.now() + SLACK_ACTION_TTL_MS),
    actions: kinds.map((actionKind) => ({
      actionKind,
      actionKey: `${input.messageOperationId}:${actionKind}`,
    })),
  });
  // Render every reserved handle, whatever its status. These handles are
  // reserved fresh for the message's first post, so they are all pending then;
  // a repair of that post after one was pressed must render the same buttons,
  // or its bytes differ from the ledger's digest and the repair conflicts. A
  // pressed or stale handle is refused when clicked, never re-executed.
  if (handles.length === 0) return [];
  return [
    {
      type: "actions",
      block_id: `opengeni_controls_${input.messageOperationId}`,
      elements: handles.map((handle) => ({
        type: "button" as const,
        action_id: SLACK_ACTION_ID_BY_KIND[handle.actionKind],
        value: handle.id,
        text: {
          type: "plain_text" as const,
          text:
            handle.actionKind === "session_status"
              ? "Status"
              : handle.actionKind === "session_pause"
                ? "Stop"
                : "Resume",
          emoji: true,
        },
        ...(handle.actionKind === "session_pause" ? { style: "danger" as const } : {}),
      })),
    },
  ];
}
