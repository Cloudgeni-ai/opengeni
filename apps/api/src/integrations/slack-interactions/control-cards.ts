import {
  type ChildRequiresActionPayload,
  type HumanInputQuestion,
  McpElicitationApprovalRequest,
  type SessionEvent,
  approvalIdentifier,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  type SlackInteraction,
  type SlackInteractionActionKind,
  childRequiresActionResolutionExists,
  isChildAdmissionBlockedNotice,
  getSessionHumanInputRequest,
  getSessionSystemUpdateById,
  getSlackSharedTaskOrigin,
  getToolActionAccountOwner,
  getToolActionReview,
  reserveSlackInteractionActionHandles,
} from "@opengeni/db";
import type { OpenGeniSlackBotClient } from "../slack-bot/client";
import type { SlackMessageBlock } from "../slack-bot/messages";
import {
  slackServerQuestion,
  slackToolReviewBlocks,
  slackToolReviewCanDecide,
} from "../slack-tool-review";
import { slackSessionUrl } from "./links";
import { controlActionBlocks, slackPostSeed } from "./start-message";
import { deterministicUuid } from "../../deterministic-uuid";
import {
  SLACK_ACTION_ID_BY_KIND,
  SLACK_ACTION_TTL_MS,
  boundedOutput,
  boundedString,
  hasSecretQuestion,
  safePayloadText,
  slackRequesterMention,
} from "./text";
import { recordOrNull, escapeXmlText } from "@opengeni/contracts/values";

const MAX_SLACK_APPROVALS_PER_CARD = 8;

const MAX_SLACK_ACTIONS_PER_CARD = 20;

/** Blocked-worker cards are pointers, so the question preview stays short. */
const MAX_SLACK_CHILD_DETAIL_CHARS = 240;

const SLACK_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export async function postSlackControlCard(
  deps: ApiRouteDeps,
  client: OpenGeniSlackBotClient,
  interaction: SlackInteraction,
  state: "active" | "paused",
  providerEventId: string,
) {
  if (!interaction.sessionId) return;
  const operationId = deterministicUuid(
    `slack-control:${interaction.id}:${providerEventId}:${state}`,
  );
  const text = `${slackRequesterMention(interaction)}Opengeni task controls.`;
  const controls = await controlActionBlocks(deps, interaction, {
    messageOperationId: operationId,
    sessionEventSequence: 0,
    state,
  });
  await client.postMessage({
    operationId,
    channelId: interaction.slackChannelId,
    threadTimestamp: interaction.slackThreadTs,
    text,
    blocks: [{ type: "section", text: { type: "mrkdwn", text } }, ...controls],
  });
}

type SlackApprovalSummary = {
  id: string;
  name: string;
  /** The MCP server's question that paused this call, from the event itself. */
  question: McpElicitationApprovalRequest | null;
};

function slackApprovalSummaries(payload: unknown): SlackApprovalSummary[] {
  const approvals = recordOrNull(payload)?.approvals;
  if (!Array.isArray(approvals)) return [];
  return approvals
    .map((approval) => {
      const value = recordOrNull(approval);
      const rawItem = recordOrNull(value?.rawItem);
      const id = approvalIdentifier(approval);
      const name = boundedString(value?.name ?? value?.toolName ?? rawItem?.name, 256);
      const question = McpElicitationApprovalRequest.safeParse(value?.elicitation);
      return id
        ? {
            id,
            name: name ?? "Opengeni action",
            question: question.success ? question.data : null,
          }
        : null;
    })
    .filter((approval): approval is SlackApprovalSummary => approval !== null)
    .slice(0, MAX_SLACK_APPROVALS_PER_CARD);
}

/** Byte-compatible repair only for an existing pre-review post ledger entry. */
export async function legacySlackApprovalCard(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
  event: SessionEvent,
  mention: string,
  requesterAuthorized: boolean,
): Promise<{ text: string; blocks?: SlackMessageBlock[]; operationId: string }> {
  const operationId = deterministicUuid(
    slackPostSeed(interaction, `slack-delivery:${interaction.id}:${event.sequence}:approval`),
  );
  const approvals = slackApprovalSummaries(event.payload);
  const fallback = approvals.length
    ? `${mention}Opengeni needs approval for ${approvals.map((approval) => approval.name).join(", ")}.`
    : `${mention}Opengeni needs approval. Open the task to review it.`;
  if (
    !requesterAuthorized ||
    !interaction.sessionId ||
    !interaction.initiatingSlackUserId ||
    approvals.length === 0
  ) {
    return { text: fallback, operationId };
  }
  const specs = approvals
    .flatMap((approval) => [
      {
        actionKind: "approval_approve" as const,
        actionKey: `approval:${approval.id}:approve`,
        targetId: approval.id,
      },
      {
        actionKind: "approval_reject" as const,
        actionKey: `approval:${approval.id}:reject`,
        targetId: approval.id,
      },
    ])
    .slice(0, MAX_SLACK_ACTIONS_PER_CARD);
  const handles = await reserveSlackInteractionActionHandles(deps.db, {
    interaction,
    sessionEventSequence: event.sequence,
    messageOperationId: operationId,
    expiresAt: new Date(Date.now() + SLACK_ACTION_TTL_MS),
    actions: specs,
  });
  const byKey = new Map(handles.map((handle) => [handle.actionKey, handle]));
  const blocks: SlackMessageBlock[] = [];
  for (const approval of approvals) {
    const approve = byKey.get(`approval:${approval.id}:approve`);
    const reject = byKey.get(`approval:${approval.id}:reject`);
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `*Approval required*\n${approval.name}` },
    });
    if (approve?.status === "pending" && reject?.status === "pending") {
      blocks.push({
        type: "actions",
        block_id: `opengeni_approval_${event.sequence}_${blocks.length}`,
        elements: [
          {
            type: "button",
            action_id: SLACK_ACTION_ID_BY_KIND.approval_approve,
            value: approve.id,
            text: { type: "plain_text", text: "Approve once", emoji: true },
            style: "primary",
          },
          {
            type: "button",
            action_id: SLACK_ACTION_ID_BY_KIND.approval_reject,
            value: reject.id,
            text: { type: "plain_text", text: "Reject", emoji: true },
            style: "danger",
          },
        ],
      });
    }
  }
  return {
    text: fallback,
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: `${mention}Opengeni needs your approval.` },
      },
      ...blocks,
    ],
    operationId,
  };
}

export async function slackApprovalCard(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
  event: SessionEvent,
  mention: string,
  requesterAuthorized: boolean,
): Promise<{ text: string; blocks?: SlackMessageBlock[]; operationId: string }> {
  const operationId = deterministicUuid(
    slackPostSeed(interaction, `slack-delivery:${interaction.id}:${event.sequence}:approval`),
  );
  const approvals = slackApprovalSummaries(event.payload);
  const link = interaction.sessionId
    ? slackSessionUrl(deps, interaction.workspaceId, interaction.sessionId)
    : null;
  const fallback = `${mention}An action needs review.${link ? ` <${link}|Open the task to review>` : " Open the task to review it."}`;
  // A linked requester does not prove that everyone in a channel may see mail.
  // The provider-verified interaction route identifies a private bot DM.
  const privateAudience =
    requesterAuthorized &&
    interaction.visibility === "private" &&
    interaction.slackChannelId.startsWith("D");
  if (
    !privateAudience ||
    !interaction.sessionId ||
    !interaction.initiatingSlackUserId ||
    approvals.length === 0
  )
    return { text: fallback, operationId };
  const reviews = await Promise.all(
    approvals.map((approval) =>
      getToolActionReview(deps.db, {
        accountId: interaction.accountId,
        workspaceId: interaction.workspaceId,
        sessionId: interaction.sessionId!,
        approvalId: approval.id,
      }),
    ),
  );
  const reviewById = new Map(
    reviews.flatMap((review) => (review ? [[review.id, review] as const] : [])),
  );
  // An action on someone else's own login is theirs to approve: this card
  // offers only Decline and says who can approve. The owner is frozen with
  // the action, so the card renders the same bytes on every retry.
  const owners = await Promise.all(
    approvals.map((approval) =>
      getToolActionAccountOwner(deps.db, {
        accountId: interaction.accountId,
        workspaceId: interaction.workspaceId,
        sessionId: interaction.sessionId!,
        approvalId: approval.id,
      }),
    ),
  );
  const otherOwnerById = new Map(
    approvals.flatMap((approval, index) => {
      const owner = owners[index];
      return owner && owner.subjectId !== interaction.owningSubjectId
        ? [[approval.id, owner] as const]
        : [];
    }),
  );
  const actionable = approvals.filter((approval) => {
    // A server's question is the decision itself, so it needs no saved review.
    if (approval.question) return true;
    const review = reviewById.get(approval.id);
    return review && slackToolReviewCanDecide(review);
  });
  const specs = actionable
    .flatMap((approval) => [
      ...((approval.question && !slackServerQuestion(approval.question).answerableInSlack) ||
      otherOwnerById.has(approval.id)
        ? []
        : [
            {
              actionKind: "approval_approve" as const,
              actionKey: approval.question
                ? `approval:${approval.id}:approve:${approval.question.round}`
                : `approval:${approval.id}:approve`,
              targetId: approval.id,
              ...(approval.question ? { targetValue: String(approval.question.round) } : {}),
            },
          ]),
      {
        actionKind: "approval_reject" as const,
        actionKey: approval.question
          ? `approval:${approval.id}:reject:${approval.question.round}`
          : `approval:${approval.id}:reject`,
        targetId: approval.id,
      },
    ])
    .slice(0, MAX_SLACK_ACTIONS_PER_CARD);
  const handles = specs.length
    ? await reserveSlackInteractionActionHandles(deps.db, {
        interaction,
        sessionEventSequence: event.sequence,
        messageOperationId: operationId,
        expiresAt: new Date(Date.now() + SLACK_ACTION_TTL_MS),
        actions: specs,
      })
    : [];
  const byKey = new Map(handles.map((handle) => [handle.actionKey, handle]));
  const blocks: SlackMessageBlock[] = [];
  for (const approval of approvals) {
    const round = approval.question ? `:${approval.question.round}` : "";
    const approve = byKey.get(`approval:${approval.id}:approve${round}`);
    const reject = byKey.get(`approval:${approval.id}:reject${round}`);
    const review = reviewById.get(approval.id);
    if (approval.question) {
      // What the call does (when it can be shown), then the server's question
      // right above its answer. Anything to fill in is answered in the session.
      if (review && slackToolReviewCanDecide(review)) {
        blocks.push(...slackToolReviewBlocks(review, privateAudience));
      }
      const question = slackServerQuestion(approval.question);
      blocks.push(question.block);
      const questionOwner = otherOwnerById.get(approval.id);
      if (questionOwner) blocks.push(slackAccountOwnerNote(questionOwner.label));
      if (!question.answerableInSlack && link) {
        blocks.push({
          type: "section",
          text: { type: "mrkdwn", text: `<${link}|Answer in Opengeni>` },
        });
      }
      const elements: Extract<SlackMessageBlock, { type: "actions" }>["elements"] = [];
      if (question.answerableInSlack && approve) {
        elements.push({
          type: "button",
          action_id: SLACK_ACTION_ID_BY_KIND.approval_approve,
          value: approve.id,
          text: { type: "plain_text", text: "Allow", emoji: true },
          style: "primary",
        });
      }
      if (reject) {
        elements.push({
          type: "button",
          action_id: SLACK_ACTION_ID_BY_KIND.approval_reject,
          value: reject.id,
          text: { type: "plain_text", text: "Decline", emoji: true },
        });
      }
      if (elements.length) {
        blocks.push({
          type: "actions",
          block_id: `opengeni_approval_${event.sequence}_${blocks.length}`,
          elements,
        });
      }
      continue;
    }
    if (!review) continue;
    blocks.push(...slackToolReviewBlocks(review, privateAudience));
    const owner = otherOwnerById.get(approval.id);
    if (owner && reject) {
      blocks.push(slackAccountOwnerNote(owner.label));
      blocks.push({
        type: "actions",
        block_id: `opengeni_approval_${event.sequence}_${blocks.length}`,
        elements: [
          {
            type: "button",
            action_id: SLACK_ACTION_ID_BY_KIND.approval_reject,
            value: reject.id,
            text: { type: "plain_text", text: "Decline", emoji: true },
          },
        ],
      });
      continue;
    }
    // Render the original event deterministically, even after a decision. The
    // signed handler checks live access and the canonical pending request; a
    // stale button cannot approve again. Changing these bytes breaks replay of
    // an uncertain Slack post under its durable operation id.
    if (approve && reject) {
      blocks.push({
        type: "actions",
        block_id: `opengeni_approval_${event.sequence}_${blocks.length}`,
        elements: [
          {
            type: "button",
            action_id: SLACK_ACTION_ID_BY_KIND.approval_approve,
            value: approve.id,
            text: { type: "plain_text", text: review.approveLabel.slice(0, 75), emoji: true },
            style: "primary",
          },
          {
            type: "button",
            action_id: SLACK_ACTION_ID_BY_KIND.approval_reject,
            value: reject.id,
            text: { type: "plain_text", text: "Decline", emoji: true },
          },
        ],
      });
    }
  }
  return {
    text: fallback,
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: fallback },
      },
      ...blocks,
    ],
    operationId,
  };
}

/** Says who alone can approve an action that runs on their own login. */
function slackAccountOwnerNote(label: string | null): SlackMessageBlock {
  const who = label ? escapeXmlText(label) : "the person whose own account this runs on";
  return {
    type: "section",
    text: {
      type: "mrkdwn",
      text: `Only ${who} can approve this, because it runs on their own account. You can decline it.`,
    },
  };
}

export async function slackSharedResultPublicationBlocks(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
  event: SessionEvent,
  requesterAuthorized: boolean,
  messageOperationId: string,
): Promise<SlackMessageBlock[]> {
  if (!safePayloadText(event.payload, "output").trim()) return [];
  if (!requesterAuthorized || !interaction.sessionId || !interaction.initiatingSlackUserId) {
    return [];
  }
  const origin = await getSlackSharedTaskOrigin(deps.db, {
    accountId: interaction.accountId,
    workspaceId: interaction.workspaceId,
    interactionId: interaction.id,
  });
  if (!origin || origin.publicationMode === "never") return [];
  const [handle] = await reserveSlackInteractionActionHandles(deps.db, {
    interaction,
    sessionEventSequence: event.sequence,
    messageOperationId,
    expiresAt: new Date(Date.now() + SLACK_ACTION_TTL_MS),
    actions: [
      {
        actionKind: "shared_result_publish",
        actionKey: `shared-result:${event.id}:publish`,
        targetId: event.id,
      },
    ],
  });
  if (!handle || handle.status !== "pending") return [];
  return [
    {
      type: "actions",
      block_id: `opengeni_shared_result_${event.sequence}`,
      elements: [
        {
          type: "button",
          action_id: SLACK_ACTION_ID_BY_KIND.shared_result_publish,
          value: handle.id,
          text: {
            type: "plain_text",
            text:
              origin.publicationMode === "approval_required"
                ? "Approve & publish"
                : "Publish result",
            emoji: true,
          },
          style: "primary",
        },
      ],
    },
  ];
}

export async function slackHumanInputCard(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
  event: SessionEvent,
  mention: string,
  requesterAuthorized: boolean,
  inDirectMessage: boolean,
) {
  if (!interaction.sessionId) return null;
  const requestId = boundedString(recordOrNull(recordOrNull(event.payload)?.request)?.id, 64);
  if (!requestId) return null;
  const request = await getSessionHumanInputRequest(
    deps.db,
    interaction.workspaceId,
    interaction.sessionId,
    requestId,
  );
  if (!request || request.status !== "pending") return null;
  const operationId = deterministicUuid(
    slackPostSeed(interaction, `slack-delivery:${interaction.id}:${event.sequence}:human-input`),
  );
  const secretQuestion = hasSecretQuestion(request.questions);
  const approvalQuestion = isSecretUseApprovalCard(request);
  const secretUrl =
    secretQuestion || approvalQuestion
      ? slackSessionUrl(deps, interaction.workspaceId, interaction.sessionId)
      : null;
  const answerInOpengeni = secretUrl ? `<${secretUrl}|Answer in Opengeni>` : "Answer in Opengeni";
  const text = secretQuestion
    ? `${mention}Opengeni needs your input:\n${formatQuestions(request.questions)}\n${answerInOpengeni}; secrets are saved to a vault and never posted in Slack${request.allowSkip ? ". You can also choose Skip" : ""}.`
    : approvalQuestion
      ? `${mention}Opengeni needs your approval:\n${formatQuestions(request.questions)}\n${answerInOpengeni}; only you can allow a secret's use, signed in to Opengeni.`
      : `${mention}Opengeni needs your input:\n${formatQuestions(request.questions)}\n${inDirectMessage ? "Reply in this thread" : "Reply in this thread and mention Opengeni"}${request.allowSkip ? " or choose Skip" : ""}.`;
  if (!requesterAuthorized || !interaction.initiatingSlackUserId) return { text, operationId };
  const question = request.questions.length === 1 ? request.questions[0] : null;
  const canUseButtons =
    !approvalQuestion &&
    question?.kind === "single_select" &&
    question.options.length > 0 &&
    question.options.length <= 5;
  const actions: Array<{
    actionKind: SlackInteractionActionKind;
    actionKey: string;
    targetId: string;
    targetValue?: string;
  }> = [];
  if (canUseButtons && question) {
    for (const option of question.options) {
      actions.push({
        actionKind: "human_input_select",
        actionKey: `human:${request.id}:${question.id}:${option.id}`,
        targetId: request.id,
        targetValue: JSON.stringify([question.id, option.id]),
      });
    }
  }
  if (request.allowSkip) {
    actions.push({
      actionKind: "human_input_skip",
      actionKey: `human:${request.id}:skip`,
      targetId: request.id,
    });
  }
  if (actions.length === 0) return { text, operationId };
  const handles = await reserveSlackInteractionActionHandles(deps.db, {
    interaction,
    sessionEventSequence: event.sequence,
    messageOperationId: operationId,
    expiresAt: request.expiresAt
      ? new Date(Math.min(new Date(request.expiresAt).getTime(), Date.now() + SLACK_ACTION_TTL_MS))
      : new Date(Date.now() + SLACK_ACTION_TTL_MS),
    actions,
  });
  const pending = handles.filter((handle) => handle.status === "pending");
  const blocks: SlackMessageBlock[] = [{ type: "section", text: { type: "mrkdwn", text } }];
  if (pending.length > 0) {
    blocks.push({
      type: "actions",
      block_id: `opengeni_human_${event.sequence}`,
      elements: pending.map((handle) => {
        const option = question?.options.find(
          (candidate) => handle.targetValue === JSON.stringify([question.id, candidate.id]),
        );
        return {
          type: "button" as const,
          action_id: SLACK_ACTION_ID_BY_KIND[handle.actionKind],
          value: handle.id,
          text: {
            type: "plain_text" as const,
            text: handle.actionKind === "human_input_skip" ? "Skip" : (option?.label ?? "Choose"),
            emoji: true,
          },
        };
      }),
    });
  }
  return { text, blocks, operationId };
}

/**
 * A child of a Slack-originated session is never itself mapped to a Slack
 * thread, so the parent's bounded `child_requires_action` notice is the only
 * path that can tell the human that a worker they started is blocked. The card
 * is a pointer, not a second question card: one bounded preview of the first
 * question (or the waiting approval count) plus the child link. The child's own
 * Opengeni card remains the place the human actually answers.
 *
 * Every other child lifecycle kind (`child_progress`,
 * `child_waiting_capacity`, `child_requires_action_resolved`, `child_paused`)
 * returns null here so Slack stays quiet, and so does every non-child machine
 * input that shares the `system.update.pending` event type.
 *
 * The caller has already proven that this workspace turned the notice on. The
 * card defaults off per workspace because the in-app rail and priority feed
 * already surface a blocked child.
 */
/**
 * The exact durable notice behind one `system.update.pending` event, or null
 * when it no longer describes a blocked worker.
 *
 * Slack delivery runs behind the session: a widened retry window, a replica
 * claim, or simply a later page can reach this event after the child already
 * got its answer. Two facts have to agree before a card is worth posting.
 *
 * A resolution supersedes a still-`pending` notice in the same commit, so
 * `superseded` (and an explicitly `cancelled` notice) is already a "no longer
 * blocked" fact. But a notice the parent's turn has claimed is `delivered` and
 * keeps that state forever, so state alone is not enough - the resolution row
 * for that exact (child, turn, generation) boundary is checked as well, on the
 * parent's own rows. A re-freeze is a new generation and a new notice. A child
 * that can't start has nothing an answer could resolve, so its notice stands.
 *
 * Every read is wrapped: a malformed or unreadable durable row is not a
 * delivery failure. Throwing would burn a delivery attempt and, after
 * MAX_DELIVERY_ATTEMPTS, close this interaction's whole delivery over one
 * notice nobody could have posted anyway. Silence is the correct outcome, and
 * it is the same outcome every other unpostable notice already takes.
 */
async function resolveSlackBlockedChildNotice(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
  sessionId: string,
  updateId: string,
): Promise<{ payload: ChildRequiresActionPayload; summary: string } | null> {
  try {
    const update = await getSessionSystemUpdateById(
      deps.db,
      interaction.workspaceId,
      sessionId,
      updateId,
    );
    if (!update || update.payload.type !== "child_requires_action") return null;
    if (update.state === "superseded" || update.state === "cancelled") return null;
    const notice = { payload: update.payload, summary: update.summary };
    if (isChildAdmissionBlockedNotice(update.payload)) return notice;
    const resolved = await childRequiresActionResolutionExists(
      deps.db,
      interaction.workspaceId,
      sessionId,
      {
        childSessionId: update.payload.childSessionId,
        childTurnId: update.payload.childTurnId,
        childTurnGeneration: update.payload.childTurnGeneration,
      },
    );
    return resolved ? null : notice;
  } catch {
    return null;
  }
}

export async function slackChildRequiresActionCard(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
  event: SessionEvent,
  mention: string,
): Promise<{ text: string } | null> {
  const sessionId = interaction.sessionId;
  if (!sessionId) return null;
  const preview = recordOrNull(event.payload);
  if (boundedString(preview?.kind, 64) !== "child_requires_action") return null;
  const updateId = boundedString(preview?.updateId, 64);
  if (!updateId || !SLACK_UUID_PATTERN.test(updateId)) return null;
  // The bounded event preview is lossy by construction. Resolve the exact
  // durable notice under the ordinary workspace scope; the child session is
  // never read, only linked.
  const update = await resolveSlackBlockedChildNotice(deps, interaction, sessionId, updateId);
  if (!update) return null;
  const { payload: notice, summary } = update;
  const link = slackSessionUrl(deps, interaction.workspaceId, notice.childSessionId);
  const open = link ? [`<${link}|Open in Opengeni>`] : [];
  if (isChildAdmissionBlockedNotice(notice)) {
    const why = summary.split("\n")[0]!.replace(/^Worker \S+ can't start:\s*/, "");
    return {
      text: boundedOutput(
        [
          `${mention}A worker you started can't start.`,
          `> ${boundedSlackChildDetail(why.charAt(0).toUpperCase() + why.slice(1))}`,
          ...open,
        ].join("\n"),
      ),
    };
  }
  const questions = notice.requests.filter((request) => request.kind === "human_input");
  const approvals = notice.requests.filter((request) => request.kind === "approval");
  const first = questions[0];
  const detail = first
    ? `${boundedSlackChildDetail(first.firstQuestion)}${
        first.questionCount > 1 ? ` (+${first.questionCount - 1} more)` : ""
      }`
    : approvals.length > 0
      ? `${approvals.length} tool approval${approvals.length > 1 ? "s are" : " is"} waiting for a human.`
      : "";
  const lines = [`${mention}A worker you started needs input.`];
  if (detail) lines.push(`> ${detail}`);
  return { text: boundedOutput([...lines, ...open].join("\n")) };
}

/** Opengeni's own approval card for a blocked secret use. */
export function isSecretUseApprovalCard(request: { origin?: string | undefined }): boolean {
  return request.origin === "secret_use_approval";
}

function formatQuestions(questions: HumanInputQuestion[]) {
  return questions
    .slice(0, 5)
    .map((question, index) => {
      if (question.kind === "secret") {
        return `${index + 1}. ${boundedOutput(question.prompt)} (secret: answer in Opengeni)`;
      }
      const options = question.options
        .slice(0, 10)
        .map((option) => option.label)
        .join(", ");
      return `${index + 1}. ${boundedOutput(question.prompt)}${
        options ? ` (${options}, or reply with another value)` : ""
      }`;
    })
    .join("\n");
}

/** Single-line, character-bounded preview for a blocked-worker pointer card. */
function boundedSlackChildDetail(value: string) {
  const collapsed = value.replace(/\s+/gu, " ").trim();
  return collapsed.length <= MAX_SLACK_CHILD_DETAIL_CHARS
    ? collapsed
    : `${collapsed.slice(0, MAX_SLACK_CHILD_DETAIL_CHARS - 1)}…`;
}
