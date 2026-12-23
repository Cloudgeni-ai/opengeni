import {
  type ClaudeCiteSource,
  hasClaudeCiteTag,
  rewriteClaudeCiteTags,
} from "@opengeni/contracts/claude-cite-tags";
import type { Json } from "./values";

/**
 * Claude's web-search results in the order it numbers them for citations:
 * each `web_search_result` of each result block, counted from 1.
 */
export function anthropicSearchResultSources(blocks: Iterable<unknown>): ClaudeCiteSource[] {
  const sources: ClaudeCiteSource[] = [];
  for (const block of blocks) {
    const result = block as Json | null;
    if (result?.type !== "web_search_tool_result" || !Array.isArray(result.content)) continue;
    for (const entry of result.content as Json[])
      if (entry?.type === "web_search_result")
        sources.push({
          url: typeof entry.url === "string" ? entry.url : "",
          title: typeof entry.title === "string" ? entry.title : null,
        });
  }
  return sources;
}

/** The search results a built request sends, in order. */
export function requestSearchResultSources(body: Json): ClaudeCiteSource[] {
  const messages = Array.isArray(body.messages) ? (body.messages as Json[]) : [];
  return messages.flatMap((message) =>
    Array.isArray(message.content) ? anthropicSearchResultSources(message.content) : [],
  );
}

/**
 * With native web search, Anthropic tells Claude to mark quotes with citation
 * tags (a `cite` tag whose `index="N-M"` names search result N, sentence M),
 * and turns them into structured citations only in ordinary answer text. A
 * `wait_for_input` or `goal_complete` call's `reply` is shown verbatim as the
 * turn's answer, so its tags would reach the person as raw markup. They become
 * the quoted text, linked to the search result the index names among the
 * results this request and response hold, or plain text when it names none.
 * Only that reply is changed: other tool arguments, such as file edits, keep
 * their exact text.
 */
export function withLinkedReplyCitations(
  toolName: string,
  input: Json,
  searchResults: () => readonly ClaudeCiteSource[],
): Json {
  if (!/(?:^|__)(?:wait_for_input|goal_complete)$/u.test(toolName)) return input;
  const reply = input.reply;
  if (typeof reply !== "string" || !hasClaudeCiteTag(reply)) return input;
  const sources = searchResults();
  return {
    ...input,
    reply: rewriteClaudeCiteTags(reply, (result) => sources[result - 1] ?? null),
  };
}
