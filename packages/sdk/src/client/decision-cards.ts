import type {
  AnswerDecisionCardRequest,
  DecisionCard,
  DecisionCardSettings,
  ListDecisionCardsResponse,
  UpdateDecisionCardRequest,
} from "../types";
import { InboxApi } from "./inbox";

const cardPath = (card: Pick<DecisionCard, "workspaceId" | "id">): string =>
  `/v1/workspaces/${card.workspaceId}/decision-cards/${encodeURIComponent(card.id)}`;

/** The person's decision cards. @internal */
export class DecisionCardsApi extends InboxApi {
  /**
   * What agents need the signed-in person for, as one ordered stack across
   * their workspaces: waiting cards in order, then those answered lately.
   */
  async listDecisionCards(): Promise<ListDecisionCardsResponse> {
    return await this.requestJson<ListDecisionCardsResponse>("GET", "/v1/decision-cards");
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
    return await this.requestJson<DecisionCard>("POST", `${cardPath(card)}/answers`, request);
  }

  /** Put a waiting card away until a time, bring it back, or move it in the person's stack. */
  async updateDecisionCard(
    card: Pick<DecisionCard, "workspaceId" | "id">,
    request: UpdateDecisionCardRequest,
  ): Promise<DecisionCard> {
    return await this.requestJson<DecisionCard>("PATCH", cardPath(card), request);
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
