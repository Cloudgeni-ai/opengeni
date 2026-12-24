import type { InboxEntry, OpenGeniClient } from "@opengeni/sdk";
import { approvableUnseen } from "@opengeni/sdk/tool-review-reach";

import type { InboxAction } from "./inbox-model";

/**
 * Answer an item from its notification, exactly as the inbox would. Returns
 * false when the item needs the full session view instead: the question
 * changed, was already answered, or asks for more than one plain answer, or
 * the action is another person's to approve (it runs on their own login).
 */
export async function actOnInboxItem(
  client: OpenGeniClient,
  item: InboxEntry,
  action: InboxAction,
): Promise<boolean> {
  if (action.kind === "open") return false;
  const sessionId = item.sessionId;
  // A notice about something other than a chat has nothing to answer.
  if (sessionId === null) return false;
  if (action.kind === "approve" || action.kind === "deny") {
    if (item.kind !== "approval") return false;
    // The notification may have stood since before the action could be changed on
    // its card, or before the agent changed it: asked again at the press.
    if (action.kind === "approve" && !item.serverQuestion) {
      const approvable = await client
        .getToolActionReview(item.workspaceId, sessionId, item.sourceKey)
        .then(approvableUnseen, () => false);
      if (!approvable) return false;
    }
    try {
      await client.sendApprovalDecision(item.workspaceId, sessionId, {
        approvalId: item.sourceKey,
        decision: action.kind === "approve" ? "approve" : "reject",
      });
    } catch (error) {
      if ((error as { status?: number }).status === 403) return false;
      throw error;
    }
    return true;
  }
  if (item.kind !== "question") return false;
  const request = await client.getHumanInputRequest(item.workspaceId, sessionId, item.sourceKey);
  const question = request.questions[0];
  if (request.status !== "pending" || request.questions.length !== 1 || !question) return false;
  if (action.kind === "choose") {
    await client.submitHumanInputResponse(item.workspaceId, sessionId, item.sourceKey, {
      outcome: "answered",
      answers: [{ questionId: question.id, values: [action.choiceId] }],
    });
    return true;
  }
  const answer = action.text.trim();
  // A secret is never typed into a notification; the session opens on the secure card.
  if (!answer || question.kind === "secret") return false;
  if (question.kind === "text") {
    await client.submitHumanInputResponse(item.workspaceId, sessionId, item.sourceKey, {
      outcome: "answered",
      answers: [{ questionId: question.id, values: [answer] }],
    });
    return true;
  }
  if (!question.allowOther) return false;
  await client.submitHumanInputResponse(item.workspaceId, sessionId, item.sourceKey, {
    outcome: "answered",
    answers: [{ questionId: question.id, values: [], other: answer }],
  });
  return true;
}
