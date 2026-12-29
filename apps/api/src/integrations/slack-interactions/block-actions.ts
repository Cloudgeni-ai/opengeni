import {
  type AccessGrant,
  type HumanInputQuestion,
  evaluateSlackTaskPolicy,
} from "@opengeni/contracts";
import { type ApiRouteDeps, controlHumanSessionWorkstream, hasPermission } from "@opengeni/core";
import {
  SessionApprovalAnswerError,
  SessionApprovalForbiddenError,
  type SlackInteraction,
  type SlackInteractionActionHandle,
  type SlackInteractionActionKind,
  type SlackInteractionInboxEntry,
  acceptSessionApprovalDecision,
  acceptSessionHumanInputResponse,
  getActiveSlackTaskPolicy,
  getSession,
  getSessionEvent,
  getSessionHumanInputRequest,
  getSlackBotPostOperation,
  getSlackBotUserLink,
  getSlackInteractionActionHandle,
  getSlackInteractionById,
  getSlackSharedTaskOrigin,
  probeSlackActionHandleTenancy,
  resolveSlackInstallationRoute,
  resolveSlackTargetAuthority,
  settleSlackInteractionActionHandles,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import {
  SLACK_AGENT_PROPOSAL_CANCEL_ACTION_ID,
  SLACK_AGENT_PROPOSAL_CREATE_ACTION_ID,
  handleSlackAgentProposalAction,
} from "../slack-agent-proposals";
import { SLACK_AGENT_SUGGESTION_ASK_ACTION_ID } from "../slack-agents";
import { type OpenGeniSlackBotClient } from "../slack-bot/client";
import { SlackBotProviderError } from "../slack-bot/api";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import { handleSlackAgentSuggestionAction } from "./agent-handoff";
import { postSlackControlCard } from "./control-cards";
import {
  deliverSlackModelText,
  resolveSlackDeliveryHome,
  slackModelTextLinks,
} from "./delivery-posts";
import { SlackInteractionPermanentError } from "./errors";
import { makeRecurringText, openSessionText } from "./links";
import { handleSlackRouteChoice } from "./route-choice";
import {
  slackAcknowledgementOperationId,
  slackFirstTaskHintText,
  slackPostSeed,
  swapSlackStartMessageButton,
  withWorkspaceLine,
} from "./start-message";
import { deterministicUuid } from "../../deterministic-uuid";
import {
  SLACK_ACTION_ID_BY_KIND,
  boundedOutput,
  safePayloadText,
  slackRequesterMention,
} from "./text";

export async function processSlackBlockAction(
  deps: ApiRouteDeps,
  entry: SlackInteractionInboxEntry,
) {
  const separator = entry.text.lastIndexOf(":");
  const actionId = separator > 0 ? entry.text.slice(0, separator) : "";
  const handleId = separator > 0 ? entry.text.slice(separator + 1) : "";
  // The block-action inbox row carries HOME tenancy, exactly like every other
  // inbox row: it is the installation binding that received the click.
  const home = { accountId: entry.accountId, workspaceId: entry.workspaceId } as const;
  const route = await resolveSlackInstallationRoute(deps.db, entry.slackTeamId);
  if (
    !route ||
    route.accountId !== entry.accountId ||
    route.workspaceId !== entry.workspaceId ||
    route.connectionId !== entry.connectionId
  ) {
    throw new SlackInteractionPermanentError("slack_action_installation_changed");
  }
  // A route choice is not an action handle: the picker exists BEFORE any
  // session, so there is no handle row to load and the ordinary path below
  // would refuse it. Branch first.
  if (actionId === "opengeni.route.select" || actionId === "opengeni.route.cancel") {
    await handleSlackRouteChoice(deps, home, entry, actionId, handleId);
    return;
  }
  // A proposal card is checked against its stored proposal, not a handle.
  if (
    actionId === SLACK_AGENT_PROPOSAL_CREATE_ACTION_ID ||
    actionId === SLACK_AGENT_PROPOSAL_CANCEL_ACTION_ID
  ) {
    await handleSlackAgentProposalAction(deps, home, entry, actionId, handleId);
    return;
  }
  // A suggestion's button is checked against its stored suggestion, not a handle.
  if (actionId === SLACK_AGENT_SUGGESTION_ASK_ACTION_ID) {
    await handleSlackAgentSuggestionAction(deps, home, entry, handleId, route.botUserId);
    return;
  }
  // A handle lives in the workspace that owns its session, which is not the
  // installation's workspace once routing is on. Learn that scope from the
  // content-free probe, then read the full handle under it: every authorization
  // check below is unchanged and still runs in the handle's own tenancy.
  const handleTenancy =
    (await probeSlackActionHandleTenancy(deps.db, {
      accountId: home.accountId,
      connectionId: entry.connectionId,
      handleId,
    })) ?? home;
  const handle = await getSlackInteractionActionHandle(deps.db, {
    ...handleTenancy,
    handleId,
  });
  if (!handle || SLACK_ACTION_ID_BY_KIND[handle.actionKind] !== actionId) {
    throw new SlackInteractionPermanentError("slack_action_handle_invalid");
  }
  // An action handle is a TARGET fact: it is composite-FK'd to its interaction
  // and its RESTRICTIVE session-visibility policy resolves the session under the
  // handle's own tenancy, so every read, settle and interaction lookup below
  // uses the handle's scope rather than the installation's.
  const target = { accountId: handle.accountId, workspaceId: handle.workspaceId } as const;
  if (handle.status !== "pending") return;
  if (handle.expiresAt.getTime() <= Date.now()) {
    await settleSlackInteractionActionHandles(deps.db, {
      ...target,
      handleId: handle.id,
      result: "expired",
      stale: true,
    });
    return;
  }
  if (handle.authorizedSlackUserId !== entry.slackUserId) {
    throw new SlackInteractionPermanentError("slack_action_user_mismatch");
  }
  const [interaction, link, post] = await Promise.all([
    getSlackInteractionById(deps.db, {
      ...target,
      interactionId: handle.interactionId,
    }),
    // Identity stays HOME.
    getSlackBotUserLink(deps.db, home.workspaceId, entry.connectionId, entry.slackUserId),
    // The post ledger is written by the bot credential, so it stays HOME too.
    getSlackBotPostOperation(
      deps.db,
      home.workspaceId,
      entry.connectionId,
      handle.messageOperationId,
    ),
  ]);
  if (
    !interaction ||
    interaction.connectionId !== entry.connectionId ||
    interaction.slackTeamId !== entry.slackTeamId ||
    interaction.sessionId !== handle.sessionId ||
    interaction.owningSubjectId !== handle.authorizedSubjectId ||
    interaction.initiatingSlackUserId !== handle.authorizedSlackUserId ||
    !link ||
    link.subjectId !== handle.authorizedSubjectId ||
    !post ||
    post.status !== "completed" ||
    post.slackChannelId !== entry.slackChannelId ||
    post.slackMessageTimestamp !== entry.slackMessageTs
  ) {
    throw new SlackInteractionPermanentError("slack_action_authority_changed");
  }
  const grant = await resolveSlackTargetAuthority(deps.db, {
    subjectId: link.subjectId,
    targetAccountId: target.accountId,
    targetWorkspaceId: target.workspaceId,
  });
  if (!grant || !hasPermission(grant.permissions, "sessions:control")) {
    throw new SlackInteractionPermanentError("sessions_control_denied");
  }
  const client = await createOpenGeniSlackBotInteractionClient(deps, {
    ...home,
    connectionId: entry.connectionId,
    subjectId: grant.subjectId,
    sessionId: handle.sessionId,
  });
  const outcome = await executeSlackAction(deps, grant, interaction, handle);
  // A compact task's controls live only on its first message. Control buttons
  // anywhere else on a compact interaction were rendered by an older image during
  // a rolling deploy, so they keep that format's outcome, including the controls
  // card that carries Resume.
  if (
    interaction.startMessageLine !== null &&
    (!SLACK_CONTROL_ACTION_KINDS.has(handle.actionKind) ||
      handle.messageOperationId === slackAcknowledgementOperationId(interaction))
  ) {
    await applyCompactSlackActionOutcome(
      deps,
      client,
      { ...interaction, startMessageLine: interaction.startMessageLine },
      handle,
      outcome,
      entry,
    );
    return;
  }
  // A control click replaces the message it was pressed on. When that message
  // is this interaction's acknowledgement and this interaction won the one-time
  // onboarding hint, the update carries the hint forward: otherwise pressing
  // Status would permanently destroy the only copy of prose a Slack identity is
  // ever shown. The handle's message operation identifies the acknowledgement
  // exactly, independent of route rekeying. Later control cards have their own
  // operation ids, so the hint still appears on exactly one message.
  const onAcknowledgement =
    handle.messageOperationId === slackAcknowledgementOperationId(interaction);
  // Older acknowledgements may still carry a frozen defaults line.
  const outcomeText =
    onAcknowledgement && interaction.sessionDefaultsLine
      ? `${outcome.text}\n${interaction.sessionDefaultsLine}`
      : outcome.text;
  const updateText =
    interaction.firstTaskHint === true && onAcknowledgement
      ? `${outcomeText}${slackFirstTaskHintText(deps)}`
      : outcomeText;
  // Preserve the bytes on those older acknowledgements for update retries.
  const rendered = withWorkspaceLine(interaction.routedWorkspaceLabel, updateText, [
    { type: "section", text: { type: "mrkdwn", text: updateText } },
  ]);
  await client.updateMessage({
    operationId: deterministicUuid(
      slackPostSeed(interaction, `slack-action-update:${handle.id}:${outcome.result}`),
    ),
    channelId: entry.slackChannelId,
    timestamp: entry.slackMessageTs,
    text: rendered.text,
    ...(rendered.blocks ? { blocks: rendered.blocks } : {}),
  });
  await settleSlackInteractionActionHandles(deps.db, {
    ...target,
    handleId: handle.id,
    result: outcome.result,
    ...(outcome.stale ? { stale: true } : {}),
  });
  if (outcome.controlState) {
    await postSlackControlCard(
      deps,
      client,
      interaction,
      outcome.controlState,
      entry.providerEventId,
    );
  }
}

/**
 * Show a compact task's click outcome. Nothing here posts a new message.
 *
 * Stop and Resume live on the first message and swap in place: the click's own
 * lifecycle action has already run, the replacement button is reserved under a
 * key derived from the pressed handle (so a retry finds the same one), the
 * message is re-rendered from its frozen line, and only then is the pressed
 * handle settled, without superseding the replacement it now sits next to.
 *
 * Any other card (an approval, a question, a publication) is replaced by the
 * outcome sentence, with no workspace line. Its update id keeps the
 * `slackPostSeed` identity, so an unlabelled interaction renders exactly the
 * bytes an older image would for the same click.
 */
async function applyCompactSlackActionOutcome(
  deps: ApiRouteDeps,
  client: OpenGeniSlackBotClient,
  interaction: SlackInteraction & { startMessageLine: string },
  handle: SlackInteractionActionHandle,
  outcome: Awaited<ReturnType<typeof executeSlackAction>>,
  entry: SlackInteractionInboxEntry,
) {
  const target = { accountId: handle.accountId, workspaceId: handle.workspaceId } as const;
  if (
    (handle.actionKind === "session_pause" || handle.actionKind === "session_resume") &&
    handle.messageOperationId === slackAcknowledgementOperationId(interaction)
  ) {
    await swapSlackStartMessageButton(deps, client, interaction, handle, outcome.result, {
      channelId: entry.slackChannelId,
      timestamp: entry.slackMessageTs,
    });
    return;
  }
  // Exactly the previous format's bytes for an unlabelled interaction.
  const text = outcome.text;
  await client.updateMessage({
    operationId: deterministicUuid(
      slackPostSeed(interaction, `slack-action-update:${handle.id}:${outcome.result}`),
    ),
    channelId: entry.slackChannelId,
    timestamp: entry.slackMessageTs,
    text,
    blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
  });
  await settleSlackInteractionActionHandles(deps.db, {
    ...target,
    handleId: handle.id,
    result: outcome.result,
    ...(outcome.stale ? { stale: true } : {}),
  });
}

const SLACK_CONTROL_ACTION_KINDS: ReadonlySet<SlackInteractionActionKind> = new Set([
  "session_status",
  "session_pause",
  "session_resume",
]);

async function executeSlackAction(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  interaction: SlackInteraction,
  handle: SlackInteractionActionHandle,
): Promise<{
  result: string;
  text: string;
  stale?: boolean;
  controlState?: "active" | "paused";
}> {
  const mention = slackRequesterMention(interaction);
  if (handle.actionKind === "shared_result_publish") {
    return await publishSlackSharedResult(deps, grant, interaction, handle);
  }
  if (handle.actionKind === "approval_approve" || handle.actionKind === "approval_reject") {
    if (!handle.targetId) throw new SlackInteractionPermanentError("slack_action_target_invalid");
    const decision = handle.actionKind === "approval_approve" ? "approve" : "reject";
    // An MCP server's question names the round the card showed, so a card
    // for an earlier question cannot answer a newer one.
    const elicitationRound =
      handle.targetValue && /^[1-9]\d?$/u.test(handle.targetValue)
        ? Number(handle.targetValue)
        : undefined;
    let accepted: Awaited<ReturnType<typeof acceptSessionApprovalDecision>>;
    try {
      accepted = await acceptSessionApprovalDecision(deps.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: handle.sessionId,
        subjectId: grant.subjectId,
        payload: {
          approvalId: handle.targetId,
          decision,
          ...(elicitationRound !== undefined ? { elicitationRound } : {}),
        },
        clientEventId: `slack-action:${handle.id}`,
      });
    } catch (error) {
      // The call runs on someone's own account: only they can approve it.
      if (error instanceof SessionApprovalForbiddenError) {
        return {
          result: "forbidden",
          text: `${mention}${error.message} ${openSessionText(deps, interaction.workspaceId, handle.sessionId)}`,
        };
      }
      // The MCP server's question needs typed answers, or it asked again
      // since this card was posted: the person answers in the session.
      if (!(error instanceof SessionApprovalAnswerError)) throw error;
      return {
        result: "needs_answer",
        text: `${mention}This approval has a question to answer in the session. ${openSessionText(deps, interaction.workspaceId, handle.sessionId)}`,
      };
    }
    if (accepted.action === "conflict") {
      return {
        result: "stale",
        stale: true,
        text: `${mention}${accepted.message}`,
      };
    }
    await publishDurableSessionEvents(
      deps.bus,
      grant.workspaceId,
      handle.sessionId,
      accepted.events,
    );
    await deps.workflowClient.signalApprovalDecision({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: handle.sessionId,
      eventId: accepted.event.id,
      workflowId: `session-${handle.sessionId}`,
      workflowWakeRevision: accepted.workflowWakeRevision,
    });
    return {
      result: decision === "approve" ? "approved" : "rejected",
      text: `${mention}${decision === "approve" ? "Approved. Waiting to run." : "Declined. This action will not run."} ${openSessionText(deps, interaction.workspaceId, handle.sessionId)}`,
    };
  }
  if (handle.actionKind === "human_input_select" || handle.actionKind === "human_input_skip") {
    if (!handle.targetId) throw new SlackInteractionPermanentError("slack_action_target_invalid");
    const request = await getSessionHumanInputRequest(
      deps.db,
      grant.workspaceId,
      handle.sessionId,
      handle.targetId,
    );
    if (!request || request.status !== "pending") {
      return {
        result: "stale",
        stale: true,
        text: `${mention}This question is no longer pending.`,
      };
    }
    let response:
      | { outcome: "skipped" }
      | {
          outcome: "answered";
          answers: Array<{ questionId: string; values: string[] }>;
        };
    if (handle.actionKind === "human_input_skip") {
      if (!request.allowSkip) {
        throw new SlackInteractionPermanentError("slack_action_skip_not_allowed");
      }
      response = { outcome: "skipped" };
    } else {
      let selected: unknown;
      try {
        selected = JSON.parse(handle.targetValue ?? "");
      } catch {
        throw new SlackInteractionPermanentError("slack_action_target_invalid");
      }
      if (
        !Array.isArray(selected) ||
        selected.length !== 2 ||
        typeof selected[0] !== "string" ||
        typeof selected[1] !== "string"
      ) {
        throw new SlackInteractionPermanentError("slack_action_target_invalid");
      }
      response = {
        outcome: "answered",
        answers: [{ questionId: selected[0], values: [selected[1]] }],
      };
    }
    const accepted = await acceptSessionHumanInputResponse(deps.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: handle.sessionId,
      requestId: handle.targetId,
      response,
      respondedBy: grant.subjectId,
      clientEventId: `slack-action:${handle.id}`,
    });
    if (accepted.action === "not_found" || accepted.action === "conflict") {
      return {
        result: "stale",
        stale: true,
        text: `${mention}This question is no longer pending.`,
      };
    }
    if (accepted.events.length > 0) {
      await publishDurableSessionEvents(
        deps.bus,
        grant.workspaceId,
        handle.sessionId,
        accepted.events,
      );
    }
    if (accepted.workflowWakeRevision !== null) {
      await deps.workflowClient.signalApprovalDecision({
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: handle.sessionId,
        eventId: accepted.events[0]?.id ?? handle.targetId,
        workflowId: `session-${handle.sessionId}`,
        workflowWakeRevision: accepted.workflowWakeRevision,
      });
    }
    const committedOutcome = accepted.request.response?.outcome ?? response.outcome;
    if (committedOutcome !== "answered" && committedOutcome !== "skipped") {
      return {
        result: "stale",
        stale: true,
        text: `${mention}This question is already ${committedOutcome}.`,
      };
    }
    return {
      result: committedOutcome === "skipped" ? "skipped" : "answered",
      text: `${mention}${committedOutcome === "skipped" ? "Skipped the question" : "Answer submitted"}. Opengeni will continue.`,
    };
  }
  if (handle.actionKind === "session_pause" || handle.actionKind === "session_resume") {
    const action = handle.actionKind === "session_pause" ? "pause" : "resume";
    await controlHumanSessionWorkstream(
      deps,
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: grant.subjectId,
        sessionId: handle.sessionId,
      },
      {
        action,
        clientEventId: deterministicUuid(`slack-action:${handle.id}`),
        reason: `${action === "pause" ? "Paused" : "Resumed"} from the originating Slack thread`,
      },
    );
    return {
      result: action === "pause" ? "paused" : "resumed",
      text: `${mention}Opengeni task ${action === "pause" ? "paused" : "resumed"}.`,
      controlState: action === "pause" ? "paused" : "active",
    };
  }
  const session = await getSession(deps.db, grant.workspaceId, handle.sessionId);
  if (!session) throw new SlackInteractionPermanentError("slack_action_session_missing");
  // Status exists only on interactions bound before compact messages; new tasks
  // have no Status button. Its reply is kept byte for byte so a click an older
  // image started re-renders identically, including Make recurring, and only
  // while this exact requester still holds schedule authority in this
  // workspace. The deep link and the schedules authority behind it are
  // unchanged: the browser rechecks both.
  const recurring =
    hasPermission(grant.permissions, "sessions:read") &&
    hasPermission(grant.permissions, "scheduled_tasks:manage")
      ? makeRecurringText(deps, grant.workspaceId, handle.sessionId)
      : null;
  return {
    result: "status",
    text: `${mention}Opengeni task status: *${session.status.replaceAll("_", " ")}*.${
      recurring ? `\n\n${recurring}` : ""
    }`,
    ...(session.status === "cancelled" || session.status === "failed"
      ? {}
      : { controlState: "active" as const }),
  };
}

async function publishSlackSharedResult(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  interaction: SlackInteraction,
  handle: SlackInteractionActionHandle,
): Promise<{ result: string; text: string; stale?: boolean }> {
  const mention = slackRequesterMention(interaction);
  if (!handle.targetId || !interaction.sessionId) {
    throw new SlackInteractionPermanentError("slack_shared_publication_target_invalid");
  }
  const publicationHome = await resolveSlackDeliveryHome(deps, interaction);
  const [origin, event] = await Promise.all([
    getSlackSharedTaskOrigin(deps.db, {
      accountId: interaction.accountId,
      workspaceId: interaction.workspaceId,
      interactionId: interaction.id,
    }),
    getSessionEvent(deps.db, interaction.workspaceId, handle.targetId),
  ]);
  // The Slack task policy governs what may be read out of, and published back
  // to, the Slack conversation, so it is an installation-surface fact. The
  // origin froze which tenancy that was; a row written before routing existed
  // carries null and implied its own, because the two could not differ then.
  const activePolicy = origin
    ? await getActiveSlackTaskPolicy(deps.db, {
        accountId: origin.policyAccountId ?? origin.accountId,
        workspaceId: origin.policyWorkspaceId ?? origin.workspaceId,
      })
    : null;
  if (
    !origin ||
    origin.connectionId !== interaction.connectionId ||
    origin.sessionId !== interaction.sessionId ||
    origin.initiatingSlackUserId !== handle.authorizedSlackUserId ||
    !activePolicy ||
    activePolicy.revision.id !== origin.policyRevisionId ||
    activePolicy.revision.policyHash !== origin.policyHash ||
    activePolicy.head.activationVersion !== origin.policyActivationVersion ||
    origin.publicationMode === "never" ||
    !event ||
    event.sessionId !== interaction.sessionId ||
    event.type !== "turn.completed"
  ) {
    return {
      result: "stale",
      stale: true,
      text: `${mention}This publication approval is stale. The result was not posted.`,
    };
  }
  const client = await createOpenGeniSlackBotInteractionClient(deps, {
    ...publicationHome,
    connectionId: interaction.connectionId,
    subjectId: grant.subjectId,
    sessionId: interaction.sessionId,
  });
  let decision: ReturnType<typeof evaluateSlackTaskPolicy>;
  try {
    const facts = await client.slackTaskPolicyFacts(
      origin.sourceChannelId,
      origin.initiatingSlackUserId,
    );
    decision = evaluateSlackTaskPolicy({
      policy: activePolicy.revision.policy,
      conversation: {
        installationTeamId: origin.slackTeamId,
        conversationId: facts.conversation.id,
        contextTeamId: facts.conversation.contextTeamId,
        connectedTeamIds: facts.conversation.connectedTeamIds,
        sharedTeamIds: facts.conversation.sharedTeamIds,
        isShared: facts.conversation.isShared,
        isExternallyShared: facts.conversation.isExternallyShared,
        isOrgShared: facts.conversation.isOrgShared,
        isPendingExternallyShared: facts.conversation.isPendingExternallyShared,
        isMpim: facts.conversation.isMpim,
      },
      initiator: facts.initiator ?? { teamId: null, isGuest: null, isExternal: null },
    });
  } catch (error) {
    if (error instanceof SlackBotProviderError) {
      return {
        result: "stale",
        stale: true,
        text: `${mention}The shared conversation is no longer authorized. The result was not posted.`,
      };
    }
    throw error;
  }
  if (decision.disposition !== "private_handoff" || decision.publication === "never") {
    return {
      result: "stale",
      stale: true,
      text: `${mention}The shared conversation is no longer authorized. The result was not posted.`,
    };
  }
  const output = safePayloadText(event.payload, "output").trim();
  if (!output) {
    return {
      result: "stale",
      stale: true,
      text: `${mention}This result is no longer available for publication.`,
    };
  }
  const publicationOperationId = deterministicUuid(
    `slack-shared-result:${origin.interactionId}:${event.id}:${origin.policyActivationVersion}`,
  );
  const identity = await client.sessionIdentity(interaction.workspaceId, interaction.sessionId);
  await deliverSlackModelText(slackModelTextLinks(deps, interaction), async (format) => {
    await client.postMessage({
      operationId: publicationOperationId,
      channelId: origin.sourceChannelId,
      threadTimestamp: origin.sourceThreadTs,
      text: `<@${origin.initiatingSlackUserId}> ${boundedOutput(format(output))}`,
      ...(identity ? { identity } : {}),
    });
  });
  return {
    result: "published",
    text: `${mention}Published the approved result to the original shared conversation.`,
  };
}

export function humanInputResponse(questions: HumanInputQuestion[], text: string) {
  if (questions.length !== 1) return null;
  const question = questions[0]!;
  if (question.kind === "text") {
    return {
      outcome: "answered" as const,
      answers: [{ questionId: question.id, values: [text] }],
    };
  }
  const normalized = text.trim().toLowerCase();
  const matches = question.options.filter(
    (option) => option.id.toLowerCase() === normalized || option.label.toLowerCase() === normalized,
  );
  if (matches.length !== 1) {
    const other = text.trim();
    if (!other) return null;
    return {
      outcome: "answered" as const,
      answers: [{ questionId: question.id, values: [], other }],
    };
  }
  return {
    outcome: "answered" as const,
    answers: [{ questionId: question.id, values: [matches[0]!.id] }],
  };
}

export function slackSecretAnswerRefusalText(sessionUrl: string | null): string {
  return `This question asks for a secret, so it can only be answered in Opengeni, where it is saved to a vault: ${
    sessionUrl ? `<${sessionUrl}|answer in Opengeni>` : "open the task in Opengeni"
  }. Your reply was not sent to the agent; if it contained a password, delete it from Slack.`;
}
