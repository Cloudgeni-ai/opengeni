import type {
  AnswerDecisionCardRequest,
  DecisionCard,
  DecisionCardSettings,
  ListDecisionCardsResponse,
  UpdateDecisionCardRequest,
} from "../types";
import { InboxApi } from "./inbox";

/** The person's decision cards. @internal */
export class DecisionCardsApi extends InboxApi {
  /**
   * What agents need the signed-in person for, as one ordered stack across
   * their workspaces: waiting cards in order, then those answered lately.
   * With `requests`, also what waits on them in chats: questions, approvals,
   * accounts to connect and paused goals, each with `card.request` set.
   * With `skillChanges` too, Skill changes agents made for them that wait for
   * their approval: approve or decline one with `approveWorkspaceSkill` or
   * `rejectWorkspaceSkill` and the reference in `card.request.skill`.
   */
  async listDecisionCards(
    options: { requests?: boolean; skillChanges?: boolean } = {},
  ): Promise<ListDecisionCardsResponse> {
    return await this.requestJson<ListDecisionCardsResponse>(
      "GET",
      options.requests
        ? options.skillChanges
          ? "/v1/decision-cards?requests=true&skillChanges=true"
          : "/v1/decision-cards?requests=true"
        : "/v1/decision-cards",
    );
  }

  /**
   * Answer a card: its chat gets the answer as a message from the person.
   * Sending the same `answerId` again changes nothing. A 409 carries a
   * `DecisionCardConflict`: someone answered first, or the card changed.
   */
  async answerDecisionCard(
    card: Pick<DecisionCard, "workspaceId" | "id">,
    request: AnswerDecisionCardRequest,
  ): Promise<DecisionCard> {
    return await this.requestJson<DecisionCard>(
      "POST",
      `/v1/workspaces/${card.workspaceId}/decision-cards/${card.id}/answers`,
      request,
    );
  }

  /**
   * Take back an answer an agent gave for the person: its chat is told, and the
   * card waits for them again. Doing it again changes nothing. A 409 carries a
   * `DecisionCardConflict`: the card has moved on since that answer.
   */
  async takeBackDecisionCardAnswer(
    card: Pick<DecisionCard, "workspaceId" | "id">,
    answerId: string,
  ): Promise<DecisionCard> {
    return await this.requestJson<DecisionCard>(
      "POST",
      `/v1/workspaces/${card.workspaceId}/decision-cards/${card.id}/answers/${answerId}/take-back`,
    );
  }

  /** Put a waiting card away until a time, bring it back, or move it in the person's stack. */
  async updateDecisionCard(
    card: Pick<DecisionCard, "workspaceId" | "id">,
    request: UpdateDecisionCardRequest,
  ): Promise<DecisionCard> {
    return await this.requestJson<DecisionCard>(
      "PATCH",
      `/v1/workspaces/${card.workspaceId}/decision-cards/${card.id}`,
      request,
    );
  }

  /** The person's own card settings in the workspace's organization. */
  async getDecisionCardSettings(workspaceId: string): Promise<DecisionCardSettings> {
    return await this.requestJson<DecisionCardSettings>(
      "GET",
      `/v1/workspaces/${workspaceId}/decision-card-settings`,
    );
  }

  /** Choose the chat in this workspace whose agent keeps the person's stack, or nobody. */
  async setDecisionCardSettings(
    workspaceId: string,
    settings: DecisionCardSettings,
  ): Promise<DecisionCardSettings> {
    return await this.requestJson<DecisionCardSettings>(
      "PUT",
      `/v1/workspaces/${workspaceId}/decision-card-settings`,
      settings,
    );
  }
}
