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
 * Listed when no readable epoch exists (this request starts one) or the epoch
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

/** The attempt's reader mode, read at the start of each run. */
export type RepositorySkillReaderState = {
  current: () => RepositorySkillReaderMode;
  /**
   * A compaction inside the turn succeeded: the next run's first request
   * starts a new epoch, so the reader is listed from then on at no cache cost.
   */
  epochRestarted: () => void;
};

export function repositorySkillReaderState(
  initial: RepositorySkillReaderMode,
): RepositorySkillReaderState {
  let mode = initial;
  return {
    current: () => mode,
    epochRestarted: () => {
      mode = "listed";
    },
  };
}
