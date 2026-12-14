import type { SessionPromptEpoch } from "@opengeni/db";
import {
  REPOSITORY_SKILL_READ_TOOL_NAME,
  TOOL_SEARCH_NAME,
  type RepositorySkillReaderMode,
} from "@opengeni/runtime";
import {
  GITHUB_REST_MCP_APP_SERVER_ID,
  GITHUB_REST_MCP_PERSONAL_SERVER_ID,
} from "@opengeni/runtime/github-rest-mcp";
import { promptEpochPrefixFromStored } from "./prompt-epoch";

/**
 * Tools a turn leaves out (or keeps behind search) because the chat's prompt
 * epoch began without them: adding a tool mid-epoch changes the request's
 * tool list, which every provider caches ahead of the messages, so the whole
 * cached prefix would be lost (docs/prompt-epochs.md). The next epoch (after
 * compaction or a model change) starts with them.
 */

/** The names of the tools the stored epoch sends; null when there is no readable epoch. */
export function promptEpochToolNames(
  epoch: SessionPromptEpoch | null | undefined,
): ReadonlySet<string> | null {
  if (!epoch) return null;
  const prefix = promptEpochPrefixFromStored(epoch);
  if (!prefix) return null;
  const names = new Set<string>();
  for (const tool of prefix.tools) {
    names.add(tool.name);
    // A hosted search tool is recorded by its type on some wires.
    if (tool.type === TOOL_SEARCH_NAME) names.add(TOOL_SEARCH_NAME);
  }
  return names;
}

/**
 * How a chat with repositories offers `repository_skill_read`. Listed when no
 * epoch exists yet (this request starts one) or the epoch already sends it;
 * otherwise behind the turn's tool search, or, with no search this turn, left
 * out so the index says to read SKILL.md with file tools.
 */
export function repositorySkillReaderMode(input: {
  epochToolNames: ReadonlySet<string> | null;
  searchRouterPresent: boolean;
}): RepositorySkillReaderMode {
  if (!input.epochToolNames || input.epochToolNames.has(REPOSITORY_SKILL_READ_TOOL_NAME))
    return "listed";
  return input.searchRouterPresent ? "searchable" : "files";
}

function isGitHubRestToolName(name: string): boolean {
  return [GITHUB_REST_MCP_APP_SERVER_ID, GITHUB_REST_MCP_PERSONAL_SERVER_ID].some(
    (id) => name === id || name.startsWith(`${id}__`),
  );
}

/**
 * Whether this turn leaves out the GitHub API tools. In a configured agent's
 * chat whose epoch has neither tool search nor any GitHub API tool, the chat's
 * first repository would add them mid-epoch, and as deferred tools they would
 * also bring tool search. Either changes the tool list, so they wait for the
 * next epoch; git in the sandbox works meanwhile. Plain chats keep today's
 * behaviour.
 */
export function holdsBackGitHubRestTools(input: {
  configuredAgent: boolean;
  epochToolNames: ReadonlySet<string> | null;
}): boolean {
  if (!input.configuredAgent || !input.epochToolNames) return false;
  if (input.epochToolNames.has(TOOL_SEARCH_NAME)) return false;
  for (const name of input.epochToolNames) if (isGitHubRestToolName(name)) return false;
  return true;
}
