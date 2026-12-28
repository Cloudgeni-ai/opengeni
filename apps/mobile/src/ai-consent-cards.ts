import type { DecisionCardPermission } from "@opengeni/react-native/decision-cards";
import type { OpenGeniClient } from "@opengeni/sdk";
import { isAiConsentRequired, type AiConsentGate } from "./ai-consent-gate";

/*
 * The person's AI-provider permission and their decision cards: an answer goes
 * to an agent, as a message does. The stack asks before a card is answered
 * (`aiConsentForCards`). An answer that left while the permission was thought
 * to be there, such as before its text changed, waits for the question the
 * server's refusal opens and goes out again (`aiConsentCardsClient`).
 */

/** The gate as the stack asks it: only what is known to be missing holds an answer up. */
export function aiConsentForCards(gate: AiConsentGate): DecisionCardPermission {
  return { missing: () => gate.snapshot().status?.required === true, ask: gate.ensure };
}

/** `client` as the stack uses it, whose answers wait for the permission they were refused for. */
export function aiConsentCardsClient(
  client: Pick<
    OpenGeniClient,
    | "answerDecisionCard"
    | "approveWithWorkspaceAccess"
    | "getHumanInputRequest"
    | "getSessionAdminAccess"
    | "getToolActionReview"
    | "listDecisionCards"
    | "listEventPage"
    | "sendApprovalDecision"
    | "submitHumanInputResponse"
    | "takeBackDecisionCardAnswer"
    | "updateDecisionCard"
  >,
  gate: AiConsentGate,
): typeof client {
  const allowed = async <T>(send: () => Promise<T>): Promise<T> => {
    try {
      return await send();
    } catch (error) {
      if (!isAiConsentRequired(error) || !(await gate.refused())) throw error;
      return await send();
    }
  };
  return {
    answerDecisionCard: (...args) => allowed(() => client.answerDecisionCard(...args)),
    approveWithWorkspaceAccess: (...args) =>
      allowed(() => client.approveWithWorkspaceAccess(...args)),
    sendApprovalDecision: (...args) => allowed(() => client.sendApprovalDecision(...args)),
    submitHumanInputResponse: (...args) => allowed(() => client.submitHumanInputResponse(...args)),
    getHumanInputRequest: (...args) => client.getHumanInputRequest(...args),
    getSessionAdminAccess: (...args) => client.getSessionAdminAccess(...args),
    getToolActionReview: (...args) => client.getToolActionReview(...args),
    listDecisionCards: (...args) => client.listDecisionCards(...args),
    listEventPage: client.listEventPage.bind(client),
    // Its button says that it couldn't, and is there to press again.
    takeBackDecisionCardAnswer: (...args) => client.takeBackDecisionCardAnswer(...args),
    updateDecisionCard: (...args) => client.updateDecisionCard(...args),
  };
}
