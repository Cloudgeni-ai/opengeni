import type { SessionPromptEpoch } from "@opengeni/db";
import { HUMAN_INPUT_TOOL_NAME } from "@opengeni/runtime";
import { promptEpochPrefixFromStored } from "./prompt-epoch";

/**
 * Whether `request_human_input` is sent with what it says about decision cards.
 * Its priority is a new field, and a changed tool changes the request ahead of
 * every message, so a chat keeps the tool its prompt epoch began with
 * (docs/prompt-epochs.md) when its workspace turns cards on or off. Until its
 * next epoch, after a compaction, `decision_card` alone says which to use.
 */
export function questionToolKnowsCards(input: {
  /** The epoch of the current live history. */
  epoch: SessionPromptEpoch | null | undefined;
  postsDecisionCards: boolean;
}): boolean {
  const prefix = input.epoch ? promptEpochPrefixFromStored(input.epoch) : null;
  const sent = prefix?.tools.find((tool) => tool.name === HUMAN_INPUT_TOOL_NAME);
  if (!sent) return input.postsDecisionCards;
  const { parameters } = sent as { parameters?: { properties?: Record<string, unknown> } };
  return parameters?.properties?.priority !== undefined;
}
