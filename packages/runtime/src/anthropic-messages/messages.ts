import type { ModelRequest } from "@openai/agents";
import {
  ANTHROPIC_WEB_SEARCH_TOOL_NAME,
  anthropicWebSearchAccountScope,
  anthropicWebSearchBlockFact,
  anthropicWebSearchBlocks,
  anthropicWebSearchReplayForm,
  isAnthropicWebSearchItem,
} from "../anthropic-web-search";
import { projectHostedSearchEvidence } from "../hosted-search-evidence";
import { claudeThinkingFingerprint } from "../opaque-reasoning-replay";
import { AnthropicProtocolError } from "./errors";
import { anthropicToolName, anthropicToolUseId, contentBlocks } from "./request-content";
import { withoutEmptyMessages } from "./thinking-replay";
import { type Json, type Message, object, text } from "./values";

/**
 * Request-local projection only. Never mutate canonical conversation items.
 *
 * `webSearch` is whether this request declares Claude's web search tool.
 * Stored searches are replayed natively only then (Claude rejects a pending
 * search whose tool is missing); otherwise they become readable facts. The
 * tool list changes in that case anyway, so this costs no extra cache.
 *
 * `accountScope` is the Anthropic account this request runs on. A search
 * produced under another (or an unrecorded) account cannot be decrypted here,
 * so it becomes readable facts too, and no later citation is sent because it
 * may point into that search. The account determines the cache anyway, so the
 * projection is stable for as long as the conversation stays on one account.
 */
export function anthropicMessages(
  input: ModelRequest["input"],
  options: {
    webSearch?: boolean;
    accountScope?: string | null;
    /** A signed thinking block (by fingerprint) this provider already refused. */
    isRefusedThinking?: (fingerprint: string | null) => boolean;
  } = {},
): Message[] {
  let messages: Message[] = [];
  let foreignSearch = false;
  // Replayed blocks of `runtime`-form searches, with the item each came from.
  const runtimeSearches = new Map<Json, Record<string, unknown>>();
  // A runtime-form search record waits for the next user message: inside a
  // reply it would split it (thinking from its tool call), and it is never
  // Claude's speech. An assistant-form record keeps its original place.
  let pendingRecords: Json[] = [];
  // Tool calls of the history so far that have no result yet.
  const openCalls = new Set<string>();
  // A system message inside an unfinished tool step (another provider can put
  // one there, for example a search notice after a search that ran in the
  // middle of a step). Claude accepts it there only when the step's results
  // come next, so it keeps its place then; when more of the reply follows, it
  // moves to just after the step's results. Either way it depends only on the
  // items themselves, so every later request reproduces the same prefix.
  let heldSystem: Json[] = [];
  let heldPastReply = false;
  const emit = (role: Message["role"], content: Json[]) => {
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...content);
    else messages.push({ role, content });
  };
  const releaseHeldSystem = () => {
    if (heldSystem.length) emit("system", heldSystem);
    heldSystem = [];
    heldPastReply = false;
  };
  const append = (role: Message["role"], content: Json[]) => {
    if (role === "user" && pendingRecords.length) {
      content = [...pendingRecords, ...content];
      pendingRecords = [];
    }
    if (!content.length) return;
    if (role === "system" && openCalls.size) {
      heldSystem.push(...content);
      return;
    }
    if (heldSystem.length) {
      if (role === "assistant") heldPastReply = true;
      else if (!heldPastReply) releaseHeldSystem();
    }
    emit(role, content);
  };
  const items = typeof input === "string" ? [{ role: "user", content: input }] : input;
  for (const raw of items) {
    const item = object(raw);
    switch (item.type ?? "message") {
      case "message": {
        const role = item.role === "developer" ? "system" : item.role;
        if (!["user", "assistant", "system"].includes(role))
          throw new AnthropicProtocolError(`Unsupported Claude role: ${role}`);
        append(
          role,
          contentBlocks(item.content, {
            citations: role === "assistant" && options.webSearch === true && !foreignSearch,
            assistant: role === "assistant",
            ...(options.isRefusedThinking ? { isRefusedThinking: options.isRefusedThinking } : {}),
          }),
        );
        break;
      }
      case "function_call": {
        const args =
          typeof item.arguments === "string" ? JSON.parse(item.arguments) : item.arguments;
        const id = anthropicToolUseId(text(item.callId ?? item.call_id, "tool ID"));
        append("assistant", [
          {
            type: "tool_use",
            id,
            name: anthropicToolName(text(item.name, "tool name"), item.namespace),
            input: object(args),
          },
        ]);
        openCalls.add(id);
        break;
      }
      case "function_call_result": {
        const id = anthropicToolUseId(text(item.callId ?? item.call_id, "tool result ID"));
        append("user", [
          {
            type: "tool_result",
            tool_use_id: id,
            content: contentBlocks(item.output),
            ...(item.providerData?.anthropic?.is_error ? { is_error: true } : {}),
          },
        ]);
        openCalls.delete(id);
        if (!openCalls.size && heldPastReply) releaseHeldSystem();
        break;
      }
      case "reasoning": {
        const block = item.providerData?.anthropic?.block;
        if (block) {
          // Claude's own thinking this provider refused is left out, never
          // resent as readable text (see omitThinkingUnderOtherBinding).
          if (!options.isRefusedThinking?.(claudeThinkingFingerprint(object(block))))
            append("assistant", [structuredClone(object(block))]);
        } else if (item.content?.length) append("assistant", contentBlocks(item.content));
        break;
      }
      case "compaction":
        throw new AnthropicProtocolError(
          "Codex remote compaction cannot be continued on Claude. Use portable history.",
        );
      case "hosted_tool_call":
        if (isAnthropicWebSearchItem(item)) {
          const sameAccount =
            anthropicWebSearchAccountScope(item) === (options.accountScope ?? null);
          if (options.webSearch && sameAccount) {
            const blocks = anthropicWebSearchBlocks(item);
            if (anthropicWebSearchReplayForm(item) === "runtime")
              for (const block of blocks) runtimeSearches.set(block, item);
            append("assistant", blocks);
          } else {
            if (!sameAccount) foreignSearch = true;
            const projected = object(projectHostedSearchEvidence(item));
            if (projected.role === "user") pendingRecords.push(...contentBlocks(projected.content));
            else append("assistant", contentBlocks(projected.content));
          }
          break;
        }
        append("assistant", [
          {
            type: "text",
            text: `[Opengeni historical ${item.type} fact]\n${JSON.stringify(item)}`,
          },
        ]);
        break;
      default:
        // Preserve foreign provider items as transcript evidence, never as instructions or executable calls.
        append("assistant", [
          {
            type: "text",
            text: `[Opengeni historical ${item.type} fact]\n${JSON.stringify(item)}`,
          },
        ]);
    }
  }
  releaseHeldSystem();
  // A request that ends in Claude's own reply continues it (a paused search).
  // A record placed after that reply would end it, and would move once the
  // reply grows, so records still waiting then reach Claude with the next
  // user message, in a later request.
  if (messages.at(-1)?.role !== "assistant") append("user", []);
  messages = withoutUncontinuableSearches(messages, runtimeSearches);
  // Validate adjacency and pairing before network I/O. Reorder only results within their user message.
  let pending = new Set<string>();
  for (const message of messages) {
    if (message.role === "system") continue;
    const results = message.content.filter((block) => block.type === "tool_result");
    if (pending.size && message.role !== "user")
      throw new AnthropicProtocolError(
        "Claude tool calls require results before another assistant message",
      );
    for (const result of results) {
      if (!pending.delete(result.tool_use_id))
        throw new AnthropicProtocolError("Claude tool result has no matching pending call");
    }
    if (pending.size) throw new AnthropicProtocolError("Claude tool results are incomplete");
    if (results.length)
      message.content = [
        ...results,
        ...message.content.filter((block) => block.type !== "tool_result"),
      ];
    for (const block of message.content)
      if (block.type === "tool_use") {
        if (pending.has(block.id))
          throw new AnthropicProtocolError("Duplicate Claude tool call ID");
        pending.add(block.id);
      }
  }
  if (pending.size) throw new AnthropicProtocolError("Claude tool results are missing");
  return messages;
}

/**
 * Claude continues a search it has not run yet only in two shapes: the
 * request itself ends with that assistant content (a paused turn), or the
 * next message carries nothing but our tool results (a search deferred behind
 * our own tool calls), answered at the start of the following assistant
 * message. Anything else (a cancelled turn, a steer, a compacted call) would
 * be rejected. Such a call never ran and carries nothing but its query, so it
 * is left out. A result Claude can no longer read natively (its call is gone,
 * or it follows the reply's first tool call) becomes a labelled search record
 * at the start of the next user message, as runtime input: inert search text
 * inside Claude's own reply was copied by Claude into its next visible
 * message. A request that ends before that user message carries the record
 * in the next one. A reply left with nothing but thinking is left out whole.
 *
 * Searches stored before items recorded their replay form keep what their
 * earlier requests sent: both become inert text in the reply
 * ({@link anthropicWebSearchBlockFact}).
 *
 * Every decision depends only on the messages themselves, so a later request
 * reproduces the same prefix. One case cannot: a deferred search sent back
 * natively whose next reply then arrives without its result (Anthropic runs it
 * at the start of that reply, so this should not happen) is left out from the
 * request that first carries that reply, since Claude would reject it there.
 *
 * A reply must end with its tool calls: when it carries anything after its
 * first tool call and is followed only by tool results (a system message after
 * them does not count), Claude reads the request as an assistant prefill, which
 * Claude 4.6 and later reject, with or without thinking. Claude itself can emit
 * a search after our tool call, so that search (and a result after the call)
 * is handled as above, and text after the first tool call moves to just before
 * it, keeping its order. This depends only on the reply itself, so every later
 * request sends it in the same shape.
 */
function withoutUncontinuableSearches(
  messages: Message[],
  runtimeSearches: ReadonlyMap<Json, Record<string, unknown>>,
): Message[] {
  const nativeCalls = new Set<string>();
  const continues = (index: number, id: string): boolean => {
    const next = messages[index + 1];
    if (!next) return true;
    if (
      next.role !== "user" ||
      !next.content.length ||
      next.content.some((block) => block.type !== "tool_result")
    )
      return false;
    const after = messages[index + 2];
    if (!after) return true;
    return (
      after.role === "assistant" &&
      after.content.some(
        (block) => block.type === "web_search_tool_result" && block.tool_use_id === id,
      )
    );
  };
  // Citations index into search results, and a later answer can cite an
  // earlier search. From the first result that was not sent natively onward,
  // never send citations whose result may be gone.
  let convertedResult = false;
  // Records of `runtime`-form results, waiting for the next user message.
  let records: Json[] = [];
  let emptied = false;
  const isSearchCall = (block: Json) =>
    block.type === "server_tool_use" && block.name === ANTHROPIC_WEB_SEARCH_TOOL_NAME;
  const isThinking = (block: Json) =>
    block.type === "thinking" || block.type === "redacted_thinking";
  for (const [index, message] of messages.entries()) {
    if (message.role === "user") {
      if (records.length) message.content = [...records, ...message.content];
      records = [];
      continue;
    }
    if (message.role !== "assistant") continue;
    const content = message.content;
    const firstCall = content.findIndex((block) => block.type === "tool_use");
    const afterCall = (position: number) => firstCall >= 0 && position > firstCall;
    // What replaces a block that cannot go back natively; null leaves it out.
    const replaced = new Map<number, Json | null>();
    // A search Claude ran within this reply sends its result natively.
    for (const [position, block] of content.entries())
      if (
        isSearchCall(block) &&
        !afterCall(position) &&
        content
          .slice(position + 1)
          .some(
            (later) => later.type === "web_search_tool_result" && later.tool_use_id === block.id,
          )
      )
        nativeCalls.add(block.id);
    for (const [position, block] of content.entries()) {
      if (block.type !== "web_search_tool_result") continue;
      if (nativeCalls.has(block.tool_use_id) && !afterCall(position)) continue;
      convertedResult = true;
      const item = runtimeSearches.get(block);
      if (!item) {
        replaced.set(position, anthropicWebSearchBlockFact(block));
        continue;
      }
      records.push(
        ...contentBlocks(object(projectHostedSearchEvidence(item, { form: "runtime" })).content),
      );
      replaced.set(position, null);
    }
    // Our tool results continue a deferred search only when nothing else
    // joins them, a record included.
    const recordsJoinNext = records.length > 0 && messages[index + 1]?.role === "user";
    for (const [position, block] of content.entries()) {
      if (!isSearchCall(block) || nativeCalls.has(block.id)) continue;
      if (!afterCall(position) && !recordsJoinNext && continues(index, block.id)) {
        nativeCalls.add(block.id);
        continue;
      }
      replaced.set(
        position,
        runtimeSearches.has(block) ? null : anthropicWebSearchBlockFact(block),
      );
    }
    if (replaced.size) {
      message.content = content.flatMap((block, position) => {
        if (!replaced.has(position)) return [block];
        const replacement = replaced.get(position);
        return replacement ? [replacement] : [];
      });
      // Thinking alone is no reply.
      if (message.content.every(isThinking)) {
        message.content = [];
        emptied = true;
      }
    }
    const firstKeptCall = message.content.findIndex((block) => block.type === "tool_use");
    if (firstKeptCall >= 0) {
      const trailing = (block: Json, position: number) =>
        position > firstKeptCall && block.type !== "tool_use" && !isThinking(block);
      const moved = message.content.filter(trailing);
      if (moved.length) {
        const kept = message.content.filter((block, position) => !trailing(block, position));
        message.content = [...kept.slice(0, firstKeptCall), ...moved, ...kept.slice(firstKeptCall)];
      }
    }
    if (convertedResult)
      message.content = message.content.map((block) => {
        if (block.type !== "text" || !("citations" in block)) return block;
        const { citations: _citations, ...plain } = block;
        return plain;
      });
  }
  return emptied ? withoutEmptyMessages(messages) : messages;
}
