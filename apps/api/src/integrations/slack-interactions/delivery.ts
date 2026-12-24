import {
  type ResolvedWorkspaceSlackOrchestrationNoticeSettings,
  type SessionEvent,
  isStreamedAssistantMessageCompletion,
  resolveWorkspaceSlackOrchestrationNoticeSettings,
  turnCompletedReply,
} from "@opengeni/contracts";
import {
  allowanceExhaustedMessage,
  parseAllowanceExhaustedRefusal,
} from "@opengeni/contracts/allowance-refusal";
import {
  SESSION_USAGE_LIMIT_GOAL_PAUSED_REASON,
  SESSION_USAGE_LIMIT_SEGMENT,
  parseSessionUsageLimitReachedRefusal,
} from "@opengeni/contracts/session-usage-limit-refusal";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  type SlackInteraction,
  advanceSlackInteractionDelivery,
  claimSlackInteractionProgressDelivery,
  closeSlackInteractionDelivery,
  getSession,
  getSlackBotPostOperation,
  getSlackBotUserLink,
  getWorkspace,
  listSessionEventPage,
  listSlackInteractionProgressDeliveryEvidence,
  releaseSlackInteractionDelivery,
  scheduledTurnWasReplacedByNewerRun,
} from "@opengeni/db";
import { SlackBotOperationConflictError } from "../slack-bot/api";
import { type SlackMessageBlock } from "../slack-bot/messages";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import { postSlackAgentSuggestionAfterAnswer } from "./agent-handoff";
import { slackChannelChatIsPrivate } from "./channel-chat-access";
import {
  legacySlackApprovalCard,
  slackApprovalCard,
  slackChildRequiresActionCard,
  slackHumanInputCard,
  slackSharedResultPublicationBlocks,
} from "./control-cards";
import {
  deliverSlackModelText,
  postDelivery,
  resolveSlackDeliveryHome,
  slackModelTextLinks,
} from "./delivery-posts";
import { SLACK_DELIVERY_EVENT_TYPES } from "./events";
import { slackSessionUrl } from "./links";
import {
  isSlackNoReplyText,
  slackContinueInstruction,
  slackSessionUsageLimitStopText,
  withSlackPreviousContinuationCopy,
} from "./session-policy";
import { retireSlackStartMessageButton, slackPostSeed, withWorkspaceLine } from "./start-message";
import { deterministicUuid } from "../../deterministic-uuid";
import {
  SLACK_INTERACTION_BOT_SUBJECT_ID,
  boundedOutput,
  boundedString,
  safePayloadText,
  slackChannelIsDirectMessage,
  slackMessageWorkspaceLabel,
  slackRequesterMention,
} from "./text";
import { recordOrNull } from "@opengeni/contracts/values";

const MAX_PROGRESS_MESSAGES = 3;

/**
 * Goal pause reasons the Slack thread announces. `user_pause`, `api`, `agent`,
 * and `no_progress` are deliberately absent. A task usage limit pause needs a
 * person to raise or remove the limit, so it posts too.
 *
 * A Map, not a plain object: this lookup is the sole gate of a fixed-reason
 * invariant, and a plain object indexed by a payload-derived string answers
 * `constructor` (and every other prototype key) with a truthy value that would
 * sail past the `if (!headline)` guard. No payload reaches it with such a
 * reason today; the gate should not depend on that staying true.
 */
const SLACK_GOAL_PAUSED_HEADLINES = new Map<string, string>([
  ["limits", "Goal paused (budget)"],
  ["max_auto_continuations", "Goal paused (continuation cap)"],
  [SESSION_USAGE_LIMIT_GOAL_PAUSED_REASON, "Goal paused at the task's usage limit"],
]);

async function validatedSlackRequester(
  deps: ApiRouteDeps,
  interaction: Pick<
    SlackInteraction,
    "accountId" | "workspaceId" | "connectionId" | "initiatingSlackUserId" | "owningSubjectId"
  >,
  // Identity links are HOME facts, unique on (connection_id, slack_user_id) and
  // RLS-visible only under the installation's own tenancy.
  home: { accountId: string; workspaceId: string },
) {
  if (!interaction.initiatingSlackUserId) {
    return { authorized: false, mention: "" };
  }
  const link = await getSlackBotUserLink(
    deps.db,
    home.workspaceId,
    interaction.connectionId,
    interaction.initiatingSlackUserId,
  );
  const authorized = link?.subjectId === interaction.owningSubjectId;
  return {
    authorized,
    mention: authorized ? slackRequesterMention(interaction) : "",
  };
}

/**
 * A goal that paused because it ran out of budget, hit the continuation cap
 * or reached the task's usage limit stops making progress with nobody
 * watching, so the Slack thread gets one
 * bounded line. A `user_pause` / `api` / `agent` pause is a decision the human
 * or their agent already made, and `no_progress` is not a stop the human must
 * act on, so none of them post. `goal.resumed` never posts.
 *
 * The caller has already proven that this workspace turned the notice on; it
 * defaults off per workspace.
 */
function slackGoalPausedText(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
  event: SessionEvent,
  mention: string,
): string | null {
  if (!interaction.sessionId) return null;
  const reason = boundedString(recordOrNull(event.payload)?.reason, 64);
  const headline = reason ? SLACK_GOAL_PAUSED_HEADLINES.get(reason) : undefined;
  if (!headline) return null;
  const link = slackSessionUrl(deps, interaction.workspaceId, interaction.sessionId);
  return boundedOutput(`${mention}${headline}.${link ? ` <${link}|Open in Opengeni>` : ""}`);
}

export async function deliverSlackSessionEvents(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
  claimHolderId: string,
) {
  if (!interaction.sessionId) return;
  const page = await listSessionEventPage(deps.db, interaction.workspaceId, interaction.sessionId, {
    after: interaction.lastDeliveredSessionEventSequence,
    limit: 100,
    includeTypes: [...SLACK_DELIVERY_EVENT_TYPES],
    maxBytes: 256 * 1024,
  });
  if (page.events.length === 0) {
    await releaseSlackInteractionDelivery(deps.db, {
      ...interaction,
      claimHolderId,
    });
    return;
  }
  // The bot credential is owned by the installation's workspace and every
  // provider call is fenced on it, so the delivery client is always built from
  // HOME even when the session it reports on lives in another workspace.
  const home = await resolveSlackDeliveryHome(deps, interaction);
  const client = await createOpenGeniSlackBotInteractionClient(deps, {
    ...home,
    connectionId: interaction.connectionId,
    subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
    sessionId: interaction.sessionId,
  });
  // A chat its owner made Only me posts nothing more to the channel it started
  // in. The cursor still moves past what this pass withholds.
  const withheld = await slackChannelChatIsPrivate(deps, interaction);
  const requester = await validatedSlackRequester(deps, interaction, home);
  // Both orchestration notices are per-workspace and OFF unless this workspace
  // turned them on. Resolved lazily so an ordinary page of turn/progress events
  // costs no extra workspace read, and memoized so one page resolves once. A
  // disabled notice takes the same "nothing to post for this event" path as an
  // undeliverable one: no post operation, no progress slot, and the delivery
  // cursor still advances past the event exactly as it would have.
  let orchestrationNotices: ResolvedWorkspaceSlackOrchestrationNoticeSettings | null = null;
  const orchestrationNoticeEnabled = async (
    notice: keyof ResolvedWorkspaceSlackOrchestrationNoticeSettings,
  ): Promise<boolean> => {
    orchestrationNotices ??= resolveWorkspaceSlackOrchestrationNoticeSettings(
      (await getWorkspace(deps.db, interaction.workspaceId))?.settings,
    );
    return orchestrationNotices[notice];
  };
  /**
   * Post one orchestration notice through the SAME durable per-interaction slot
   * budget as assistant progress, so an orchestration that fans out to many
   * blocked children cannot turn one Slack task into an unbounded feed. That
   * budget is deliberately shared rather than a second private allowance: the
   * ceiling worth enforcing is the total number of posts the human did not ask
   * for, not a per-category one, and this whole feature exists because an
   * unsolicited post is worse than a missed one. Beyond the cap the notice goes
   * silent exactly like a fourth progress message.
   *
   * The slot is claimed only once a card is actually going to be posted, so a
   * skipped, stale, or already-resolved notice never burns one. Claims are
   * durable and keyed on the session event sequence, so a reaper retry, a
   * replica claim, or a replayed page reuses the same slot and the same post
   * operation instead of posting twice or consuming a second slot. The claimed
   * row never becomes terminal-coalescing evidence: that lookup only joins
   * `agent.message.completed` events.
   */
  const postUnsolicitedNotice = async (event: SessionEvent, text: string, kind: string) => {
    const slot = await claimSlackInteractionProgressDelivery(deps.db, {
      accountId: interaction.accountId,
      workspaceId: interaction.workspaceId,
      interactionId: interaction.id,
      claimHolderId,
      sessionEventSequence: event.sequence,
      maxProgress: MAX_PROGRESS_MESSAGES,
    });
    if (slot.kind === "not_owned") {
      throw new Error("Slack orchestration notice lost its durable interaction claim");
    }
    if (slot.kind !== "claimed") return;
    await postDelivery(client, interaction, event, text, kind, slot.delivery.operationId);
  };
  let lastSequence = interaction.lastDeliveredSessionEventSequence;
  let terminal: Exclude<SlackInteraction["terminalDeliveryState"], "open"> | null = null;
  // At most one stop notice per delivery pass: a single cancel can sweep up
  // the running turn and every queued one.
  let stopNoticeHandled = false;
  const orderedEvents = page.events
    .filter(
      (event) =>
        (event.turnAssociation === null || event.turnAssociation === "current") &&
        event.duplicateOfEventId === null,
    )
    .sort((left, right) => left.sequence - right.sequence);
  lastSequence = page.events.reduce(
    (latest, event) => Math.max(latest, event.sequence),
    lastSequence,
  );
  const terminalAssistantSequences = new Set<number>();
  for (let index = 0; index < orderedEvents.length; index += 1) {
    const event = orderedEvents[index]!;
    if (event.type !== "turn.completed") continue;
    const finalOutput = safePayloadText(event.payload, "output").trim();
    if (!finalOutput || safePayloadText(event.payload, "segmentLimit")) continue;
    const candidates: SessionEvent[] = [];
    for (let candidateIndex = index - 1; candidateIndex >= 0; candidateIndex -= 1) {
      const candidate = orderedEvents[candidateIndex]!;
      if (
        candidate.type === "turn.completed" ||
        candidate.type === "turn.failed" ||
        candidate.type === "turn.cancelled"
      ) {
        break;
      }
      if (candidate.type !== "agent.message.completed") continue;
      if (event.turnId && candidate.turnId && event.turnId !== candidate.turnId) continue;
      candidates.push(candidate);
    }
    const terminalText = finalOutput;
    let matchedTerminalSuffix = false;
    for (const candidate of candidates) {
      const assistantText = safePayloadText(candidate.payload, "text").trim();
      if (slackDeliveryTextsCoalesce(assistantText, terminalText)) {
        terminalAssistantSequences.add(candidate.sequence);
        matchedTerminalSuffix = true;
      } else if (matchedTerminalSuffix) {
        // Coalesce only the contiguous terminal-shaped suffix. An earlier
        // distinct progress update in the same turn remains independently
        // deliverable even when a later SDK projection repeats the result.
        break;
      }
    }
  }
  const progressEvidence = orderedEvents.some((event) => event.type === "turn.completed")
    ? await listSlackInteractionProgressDeliveryEvidence(deps.db, {
        accountId: interaction.accountId,
        workspaceId: interaction.workspaceId,
        interactionId: interaction.id,
        sessionId: interaction.sessionId,
      })
    : [];
  // Slack delivery pages are chronological. This keeps pagination lossless and
  // ensures progress cannot appear after a terminal result.
  for (const event of orderedEvents) {
    lastSequence = Math.max(lastSequence, event.sequence);
    if (withheld) {
      terminal = slackWithheldTerminal(event, terminal);
      continue;
    }
    if (event.type === "agent.message.completed") {
      const latestAssistantText = safePayloadText(event.payload, "text");
      // A streamed per-message completion is either commentary (activity,
      // never a Slack post) or a final message that its turn.completed
      // delivers with the requester mention. Posting it early as progress
      // would turn the mention into an edit, which Slack does not notify.
      if (
        latestAssistantText &&
        !isSlackNoReplyText(latestAssistantText) &&
        !terminalAssistantSequences.has(event.sequence) &&
        !isStreamedAssistantMessageCompletion(event)
      ) {
        const progress = await claimSlackInteractionProgressDelivery(deps.db, {
          accountId: interaction.accountId,
          workspaceId: interaction.workspaceId,
          interactionId: interaction.id,
          claimHolderId,
          sessionEventSequence: event.sequence,
          maxProgress: MAX_PROGRESS_MESSAGES,
        });
        if (progress.kind === "not_owned") {
          throw new Error("Slack progress delivery lost its durable interaction claim");
        }
        if (progress.kind === "claimed") {
          await deliverSlackModelText(slackModelTextLinks(deps, interaction), (format) =>
            postDelivery(
              client,
              interaction,
              event,
              format(latestAssistantText),
              "progress",
              progress.delivery.operationId,
            ),
          );
        }
      }
    } else if (event.type === "session.requiresAction") {
      const card = await slackApprovalCard(
        deps,
        interaction,
        event,
        requester.mention,
        requester.authorized,
      );
      try {
        await postDelivery(
          client,
          interaction,
          event,
          card.text,
          "approval",
          card.operationId,
          card.blocks,
        );
      } catch (error) {
        // The ledger refused changed bytes before any provider write. Preserve
        // an existing old post identity across upgrade; never mint a new id
        // and accidentally send a second approval card. Fresh posts always use
        // the shared facts above. The legacy renderer is repair-only.
        if (!(error instanceof SlackBotOperationConflictError)) throw error;
        const prior = await getSlackBotPostOperation(
          deps.db,
          interaction.workspaceId,
          interaction.connectionId,
          card.operationId,
        );
        // A completed server-owned event delivery needs no new provider write,
        // even when an older renderer used different bytes. The provider client
        // above already rechecked current connection/channel authority.
        if (prior?.status === "completed") continue;
        const legacy = await legacySlackApprovalCard(
          deps,
          interaction,
          event,
          requester.mention,
          requester.authorized,
        );
        await postDelivery(
          client,
          interaction,
          event,
          legacy.text,
          "approval",
          legacy.operationId,
          legacy.blocks,
        );
      }
    } else if (event.type === "session.humanInput.requested") {
      await withSlackPreviousContinuationCopy(
        slackChannelIsDirectMessage(interaction.slackChannelId),
        async (inDirectMessage) => {
          const card = await slackHumanInputCard(
            deps,
            interaction,
            event,
            requester.mention,
            requester.authorized,
            inDirectMessage,
          );
          if (card) {
            await postDelivery(
              client,
              interaction,
              event,
              card.text,
              "human-input",
              card.operationId,
              card.blocks,
            );
          }
        },
      );
    } else if (event.type === "system.update.pending") {
      const card = (await orchestrationNoticeEnabled("childRequiresAction"))
        ? await slackChildRequiresActionCard(deps, interaction, event, requester.mention)
        : null;
      if (card) await postUnsolicitedNotice(event, card.text, "child-blocked");
    } else if (event.type === "goal.paused") {
      const paused = (await orchestrationNoticeEnabled("goalPaused"))
        ? slackGoalPausedText(deps, interaction, event, requester.mention)
        : null;
      if (paused) await postUnsolicitedNotice(event, paused, "goal-paused");
    } else if (event.type === "turn.completed") {
      const payloadOutput = safePayloadText(event.payload, "output");
      const hasPublishableOutput = payloadOutput.trim().length > 0;
      if (safePayloadText(event.payload, "segmentLimit") === SESSION_USAGE_LIMIT_SEGMENT) {
        // A person's own limit, not a failure or a billing problem: say what
        // stopped, who can change it, and where.
        await withSlackPreviousContinuationCopy(
          slackChannelIsDirectMessage(interaction.slackChannelId),
          (inDirectMessage) =>
            postDelivery(
              client,
              interaction,
              event,
              slackSessionUsageLimitStopText({
                mention: requester.mention,
                refusal: parseSessionUsageLimitReachedRefusal(event.payload),
                link: interaction.sessionId
                  ? slackSessionUrl(deps, interaction.workspaceId, interaction.sessionId)
                  : null,
                inDirectMessage,
              }),
              "usage-limit",
            ),
        );
        terminal = "completed";
        continue;
      }
      if (safePayloadText(event.payload, "segmentLimit") === "budget_exhausted") {
        const allowance = parseAllowanceExhaustedRefusal(event.payload);
        await withSlackPreviousContinuationCopy(
          slackChannelIsDirectMessage(interaction.slackChannelId),
          (inDirectMessage) =>
            postDelivery(
              client,
              interaction,
              event,
              allowance
                ? `${requester.mention}${allowanceExhaustedMessage(allowance)} After the allowance is available, ${slackContinueInstruction(inDirectMessage)} to resume.`
                : `${requester.mention}Opengeni reached a billing or usage limit. Ask your organization owner to check credits and usage limits, then ${slackContinueInstruction(inDirectMessage)} to resume.`,
              "billing-limit",
            ),
        );
        terminal = "failed";
        continue;
      }
      // A completed turn is not necessarily a completed task. Input waits and
      // pacing yields settle without a result. Keep the cursor moving
      // and delivery open for the eventual response; never promote commentary
      // or invent a success message for these boundaries.
      if (!hasPublishableOutput || safePayloadText(event.payload, "segmentLimit")) {
        // The one exception is the reply the worker recorded for a human's
        // message before the turn waited again (for example a status answer):
        // it answers that message, so it is posted, and delivery stays open.
        const reply = safePayloadText(event.payload, "segmentLimit")
          ? null
          : turnCompletedReply(event.payload);
        if (reply && !isSlackNoReplyText(reply)) {
          await deliverSlackModelText(slackModelTextLinks(deps, interaction), (format) =>
            postDelivery(
              client,
              interaction,
              event,
              `${requester.mention}${format(reply)}`,
              "reply",
            ),
          );
        }
        terminal = null;
        continue;
      }
      if (isSlackNoReplyText(payloadOutput)) {
        // The agent chose not to answer. The turn settled, so the task's first
        // message drops its button exactly as after a posted result, and
        // nothing is posted.
        terminal = "completed";
        continue;
      }
      const output = payloadOutput;
      const normalizedOutput = output.trim();
      const existingProgress = progressEvidence.find(
        (delivery) =>
          slackDeliveryTextsCoalesce(boundedOutput(delivery.text).trim(), normalizedOutput) &&
          slackTerminalProgressSameTurn(event, delivery, interaction, terminalAssistantSequences),
      );
      if (existingProgress && normalizedOutput) {
        const publicationBlocks = hasPublishableOutput
          ? await slackSharedResultPublicationBlocks(
              deps,
              interaction,
              event,
              requester.authorized,
              existingProgress.operationId,
            )
          : [];
        // The assistant text may already have been accepted by Slack before a
        // replica observed turn.completed. Reconcile the same provider
        // operation id (including response-loss retries) instead of inventing
        // a second final post.
        // Render exactly as the progress post did: the same bounded text
        // through the same formatter, under the same operation.
        await deliverSlackModelText(slackModelTextLinks(deps, interaction), (format) =>
          postDelivery(
            client,
            interaction,
            event,
            format(boundedOutput(existingProgress.text)),
            "progress",
            existingProgress.operationId,
          ),
        );
        const posted = await getSlackBotPostOperation(
          deps.db,
          home.workspaceId,
          interaction.connectionId,
          existingProgress.operationId,
        );
        if (posted?.slackChannelId && posted.slackMessageTimestamp) {
          const { slackChannelId, slackMessageTimestamp } = posted;
          const updateOperationId = deterministicUuid(
            slackPostSeed(interaction, `slack-terminal-update:${interaction.id}:${event.sequence}`),
          );
          await deliverSlackModelText(slackModelTextLinks(deps, interaction), async (format) => {
            // The result is the result. Continuation prose lives in the
            // one-time hint and `<command> info`.
            const text = boundedOutput(
              `${requester.mention}${format(boundedOutput(existingProgress.text))}`,
            );
            // In the previous format this rewrites a message that already
            // carried the workspace line, so it has to carry it too, or the
            // update would quietly strip it. A compact task has no such line.
            const rendered = withWorkspaceLine(
              slackMessageWorkspaceLabel(interaction),
              text,
              publicationBlocks.length > 0
                ? ([
                    { type: "section", text: { type: "mrkdwn", text } },
                    ...publicationBlocks,
                  ] as SlackMessageBlock[])
                : undefined,
            );
            await client.updateMessage({
              operationId: updateOperationId,
              channelId: slackChannelId,
              timestamp: slackMessageTimestamp,
              text: rendered.text,
              ...(rendered.blocks
                ? {
                    blocks: rendered.blocks,
                  }
                : {}),
            });
          });
        }
      } else {
        const operationId = deterministicUuid(
          slackPostSeed(interaction, `slack-delivery:${interaction.id}:${event.sequence}:final`),
        );
        const publicationBlocks = hasPublishableOutput
          ? await slackSharedResultPublicationBlocks(
              deps,
              interaction,
              event,
              requester.authorized,
              operationId,
            )
          : [];
        await deliverSlackModelText(slackModelTextLinks(deps, interaction), (format) => {
          const text = boundedOutput(`${requester.mention}${format(output)}`);
          return postDelivery(
            client,
            interaction,
            event,
            text,
            "final",
            operationId,
            publicationBlocks.length > 0
              ? [{ type: "section", text: { type: "mrkdwn", text } }, ...publicationBlocks]
              : undefined,
          );
        });
      }
      // A chat's suggestion of another agent follows its answer. It is extra:
      // a failure here never holds back the answer's delivery.
      await postSlackAgentSuggestionAfterAnswer(
        deps,
        client,
        interaction,
        home,
        event.turnId,
      ).catch((error: unknown) => {
        console.warn("[slack-agent-suggestion] could not post the suggestion", {
          interactionId: interaction.id,
          error: error instanceof Error ? error.name : "unknown",
        });
      });
      terminal = "completed";
    } else if (event.type === "turn.failed") {
      await withSlackPreviousContinuationCopy(
        slackChannelIsDirectMessage(interaction.slackChannelId),
        (inDirectMessage) =>
          postDelivery(
            client,
            interaction,
            event,
            `${requester.mention}Opengeni could not complete this task. ${inDirectMessage ? "Reply in this thread" : "Mention Opengeni in this thread"} to retry or ask for details.`,
            "failed",
          ),
      );
      terminal = "failed";
    } else if (event.type === "turn.cancelled") {
      // The schedule's newer run answers instead: nothing stopped, and the
      // thread stays open for that answer.
      if (
        event.turnId &&
        (await scheduledTurnWasReplacedByNewerRun(deps.db, {
          workspaceId: interaction.workspaceId,
          turnId: event.turnId,
        }))
      ) {
        continue;
      }
      terminal = "cancelled";
      if (stopNoticeHandled || !(await slackStopNoticeWarranted(deps, interaction, event))) {
        continue;
      }
      stopNoticeHandled = true;
      await postDelivery(
        client,
        interaction,
        event,
        `${requester.mention}Opengeni stopped this task.`,
        "cancelled",
        // Keyed on the stopped turn, not the event, so a cancellation recorded
        // or replayed more than once still posts one notice.
        deterministicUuid(
          slackPostSeed(
            interaction,
            `slack-delivery:${interaction.id}:turn:${event.turnId}:cancelled`,
          ),
        ),
      );
    }
  }
  if (terminal) {
    // The task settled: its first message stops offering Stop (or Resume).
    await retireSlackStartMessageButton(deps, client, interaction, home);
    await closeSlackInteractionDelivery(deps.db, {
      ...interaction,
      claimHolderId,
      sequence: lastSequence,
      // A wake marked meanwhile for a later turn keeps the thread open.
      settledTurn: true,
      state: terminal,
    });
  } else {
    await advanceSlackInteractionDelivery(deps.db, {
      ...interaction,
      claimHolderId,
      sequence: lastSequence,
    });
    await releaseSlackInteractionDelivery(deps.db, {
      ...interaction,
      claimHolderId,
    });
  }
}

/** Whether a withheld event settles the task, as it would have when posted. */
function slackWithheldTerminal(
  event: SessionEvent,
  current: Exclude<SlackInteraction["terminalDeliveryState"], "open"> | null,
): Exclude<SlackInteraction["terminalDeliveryState"], "open"> | null {
  if (event.type === "turn.failed") return "failed";
  if (event.type === "turn.cancelled") return "cancelled";
  if (event.type !== "turn.completed") return current;
  const limit = safePayloadText(event.payload, "segmentLimit");
  if (limit === SESSION_USAGE_LIMIT_SEGMENT) return "completed";
  if (limit === "budget_exhausted") return "failed";
  return !limit && safePayloadText(event.payload, "output").trim() ? "completed" : null;
}

export function slackDeliveryTextsCoalesce(left: string, right: string): boolean {
  const normalizedLeft = left.trim();
  const normalizedRight = right.trim();
  if (!normalizedLeft || !normalizedRight) return false;
  if (normalizedLeft === normalizedRight) return true;
  const [shorter, longer] =
    normalizedLeft.length < normalizedRight.length
      ? [normalizedLeft, normalizedRight]
      : [normalizedRight, normalizedLeft];
  if (!longer.startsWith(shorter)) return false;
  const boundary = longer.slice(shorter.length, shorter.length + 1);
  return boundary.length === 0 || /[\s.,;:!?()[\]{}\-–—]/u.test(boundary);
}

/**
 * Whether a session control actor is Opengeni itself (an agent attempt or the
 * system) rather than a person. People act under their own subject from the
 * app, the API or Slack. `service:` ids are free text that an outside
 * integration can choose, so they count as people too: any unknown or
 * unprefixed actor does, and a doubtful stop stays silent.
 */
export function slackControlActorIsOpengeni(actor: string | null): boolean {
  return (
    actor !== null &&
    (actor.startsWith("attempt:") || actor.startsWith("system:") || actor.startsWith("opengeni:"))
  );
}

/**
 * Whether a cancelled turn earns the thread "Opengeni stopped this task."
 *
 * The notice tells someone waiting in Slack that their running task ended
 * without them, so it is posted only for the turn that was running
 * (`turnAssociation: "current"`). Cancelling a session also cancels each queued
 * turn, and an idle or stopped chat has no running turn, so those never post.
 * It is not posted when a person paused or cancelled the work (archiving it,
 * stopping it in the app, through the API or from Slack) either: they already
 * know.
 *
 * Who stopped it is read from the session's control state when the event is
 * delivered, not when it was cancelled. A late delivery that finds a person's
 * pause or cancel recorded since then stays silent, which errs toward the
 * unsolicited post not happening.
 */
async function slackStopNoticeWarranted(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
  event: SessionEvent,
): Promise<boolean> {
  if (event.turnAssociation !== "current" || !event.turnId || !interaction.sessionId) {
    return false;
  }
  const session = await getSession(deps.db, interaction.workspaceId, interaction.sessionId);
  if (!session) return false;
  return session.effectiveControl.blockers.every((blocker) =>
    slackControlActorIsOpengeni(blocker.actor),
  );
}

function slackTerminalProgressSameTurn(
  event: SessionEvent,
  delivery: { turnId: string | null; sessionEventSequence: number },
  interaction: SlackInteraction,
  samePageTerminalSequences: ReadonlySet<number>,
): boolean {
  if (event.turnId && delivery.turnId) return event.turnId === delivery.turnId;
  if (event.turnId || delivery.turnId) return false;
  return (
    delivery.sessionEventSequence === interaction.lastDeliveredSessionEventSequence ||
    samePageTerminalSequences.has(delivery.sessionEventSequence)
  );
}
