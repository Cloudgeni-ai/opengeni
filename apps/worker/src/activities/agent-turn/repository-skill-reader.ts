import type { SessionPromptEpoch } from "@opengeni/db";
import { REPOSITORY_SKILL_READ_TOOL_NAME, type RepositorySkillReaderMode } from "@opengeni/runtime";
import { promptEpochPrefixFromStored } from "./prompt-epoch";

/**
 * How a chat with repositories offers `repository_skill_read`, from its stored
 * prompt epoch (docs/prompt-epochs.md). Adding a tool mid-epoch changes the
 * request's tool list, which every provider caches ahead of the messages, so
 * a chat whose epoch began without the reader (its first repository came
 * mid-chat) keeps it behind the turn's tool search, or, with no search that
 * turn, leaves it out so the index says to read SKILL.md with file tools.
 * The epoch is the newest on this model (readLatestSessionPromptEpoch), so a
 * compaction keeps the mode and the tool list stays byte-identical across it.
 * Listed when the chat has no epoch on this model (a new chat or a model
 * switch, whose first request renders its tools afresh anyway) or the epoch
 * already sends it.
 */
export function repositorySkillReaderMode(input: {
  epoch: SessionPromptEpoch | null | undefined;
  searchRouterPresent: boolean;
}): RepositorySkillReaderMode {
  const prefix = input.epoch ? promptEpochPrefixFromStored(input.epoch) : null;
  if (!prefix || prefix.tools.some((tool) => tool.name === REPOSITORY_SKILL_READ_TOOL_NAME))
    return "listed";
  return input.searchRouterPresent ? "searchable" : "files";
}
