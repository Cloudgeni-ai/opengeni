import type { ModelResponse } from "@openai/agents";
import type { ClaudeCiteSource } from "@opengeni/contracts/claude-cite-tags";
import { ANTHROPIC_WEB_SEARCH_TOOL_NAME, anthropicWebSearchItem } from "../anthropic-web-search";
import { withClaudeSearchFactEchoMark } from "../hosted-search-evidence";
import { ARTIFACT_ORIGIN_KEY } from "../provider-history-adapter";
import {
  AnthropicContextWindowError,
  AnthropicProtocolError,
  claudeRefusal,
  AnthropicSchemaEnforcementError,
  anthropicResponseShape,
  anthropicThinkingIsProgressUpdate,
} from "./errors";
import { anthropicSearchResultSources, withLinkedReplyCitations } from "./search-results";
import { thinkingDropCounts } from "./thinking-replay";
import { normalizeUsage } from "./usage";
import { type Json, object, text } from "./values";

export function anthropicResponse(
  message: Json,
  requestId?: string,
  names = new Map<string, { name: string; namespace?: string }>(),
  searchQueries: ReadonlyMap<string, string> = new Map(),
  requestUsages: Json[] = [],
  accountScope: string | null = null,
  options: {
    progressUpdates?: boolean;
    /** The search results the request sent, in order, read only when needed. */
    requestSearchResults?: () => readonly ClaudeCiteSource[];
    /** The request's binding (`claudeReplayScope`), recorded on signed thinking. */
    replayScope?: string;
    /** Blocks to leave out, by index; the others keep the ids their index gives them. */
    omitted?: ReadonlySet<number>;
  } = {},
): ModelResponse {
  // A refused response can be HTTP 200 with no content blocks. It must not
  // become an empty successful response or admit a tool call from partial output.
  if (message.stop_reason === "refusal") throw claudeRefusal(message, requestId);
  if (message.stop_reason === "schema_enforcement_failed")
    throw new AnthropicSchemaEnforcementError({
      detail: anthropicResponseShape(message),
      ...(requestId ? { requestId } : {}),
    });
  if (message.stop_reason === "model_context_window_exceeded")
    throw new AnthropicContextWindowError({
      detail: anthropicResponseShape(message),
      ...(requestId ? { requestId } : {}),
    });
  // pause_turn is continued inside the transport; it only reaches here to
  // replay the paused content on that continuation.
  if (
    !["end_turn", "tool_use", "stop_sequence", "max_tokens", "pause_turn"].includes(
      message.stop_reason,
    )
  )
    throw new AnthropicProtocolError(`Claude response did not finish: ${message.stop_reason}`);
  text(message.id, "message ID");
  if (!Array.isArray(message.content))
    throw new AnthropicProtocolError("Claude response content must be an array");
  const callIds = new Set<string>();
  const output: ModelResponse["output"] = [];
  const content = message.content as Json[];
  for (let index = 0; index < content.length; index += 1) {
    if (options.omitted?.has(index)) continue;
    const block = object(content[index]);
    const id = `${message.id}:${index}`;
    switch (block.type) {
      case "text": {
        const citations = Array.isArray(block.citations) ? block.citations : [];
        const part = {
          type: "output_text" as const,
          text: text(block.text, "response text"),
          ...(citations.length
            ? { providerData: { anthropic: { citations: structuredClone(citations) } } }
            : {}),
        };
        // Claude splits a cited answer into many adjacent text blocks. They
        // are one message (one part per block, so replay sends the same
        // blocks); separate messages would make the last fragment the reply.
        const previous = output.at(-1);
        if (content[index - 1]?.type === "text" && previous?.type === "message")
          (previous.content as unknown[]).push(part);
        else
          output.push({
            type: "message",
            role: "assistant",
            id,
            status: message.stop_reason === "max_tokens" ? "incomplete" : "completed",
            content: [part],
          });
        break;
      }
      case "server_tool_use":
      case "web_search_tool_result": {
        if (block.type === "server_tool_use" && block.name !== ANTHROPIC_WEB_SEARCH_TOOL_NAME)
          throw new AnthropicProtocolError(`Unsupported Claude server tool: ${block.name}`);
        if (block.type === "server_tool_use") text(block.id, "server tool ID");
        else text(block.tool_use_id, "server tool result ID");
        // A call and the result Claude ran right after it are one search.
        const next = content[index + 1];
        const pair =
          block.type === "server_tool_use" &&
          next?.type === "web_search_tool_result" &&
          next.tool_use_id === block.id;
        output.push(
          anthropicWebSearchItem({
            id,
            blocks: pair ? [block, next] : [block],
            queriesByCallId: searchQueries,
            accountScope,
          }) as ModelResponse["output"][number],
        );
        if (pair) index += 1;
        break;
      }
      case "tool_use":
        if (callIds.has(block.id))
          throw new AnthropicProtocolError("Duplicate Claude response tool call ID");
        callIds.add(text(block.id, "tool ID"));
        // Claude's stop reason does not always agree with its content: a
        // complete tool call can come with end_turn. The completed call
        // decides, as it does for Claude's own clients; its result must follow
        // in the next request either way. Only an output-limit stop (its input
        // may be cut short) or a pause (which never leaves a client call
        // waiting) refuses a call.
        if (message.stop_reason === "max_tokens" || message.stop_reason === "pause_turn")
          throw new AnthropicProtocolError("Claude tool call did not finish with tool_use", {
            detail: anthropicResponseShape(message),
            ...(requestId ? { requestId } : {}),
          });
        output.push({
          type: "function_call",
          id,
          callId: text(block.id, "tool ID"),
          name: names.get(block.name)?.name ?? text(block.name, "tool name"),
          ...(names.get(block.name)?.namespace
            ? { namespace: names.get(block.name)!.namespace }
            : {}),
          // A string is what Claude wrote when it was no JSON object.
          arguments:
            typeof block.input === "string"
              ? block.input
              : JSON.stringify(
                  withLinkedReplyCitations(
                    names.get(block.name)?.name ?? block.name,
                    object(block.input),
                    () => [
                      ...(options.requestSearchResults?.() ?? []),
                      ...anthropicSearchResultSources(content.slice(0, index)),
                    ],
                  ),
                ),
          status: "completed",
        });
        break;
      case "thinking":
      case "redacted_thinking":
        if (block.type === "thinking") {
          text(block.thinking, "thinking text");
          text(block.signature, "thinking signature");
        } else text(block.data, "redacted thinking data");
        // Readable thinking text is always Anthropic's summary (of reasoning
        // or of a progress update), never words the model wrote for the
        // person. It stays reasoning so it is never shown or recorded as the
        // agent's message (anthropicWritesProgressUpdates). A progress update
        // (anthropicThinkingIsProgressUpdate) is marked, because it holds a
        // note for the person that was not shown as written: the
        // wait_for_input guard then asks for the verbatim `reply` argument.
        output.push({
          type: "reasoning",
          id,
          content: block.thinking ? [{ type: "input_text", text: block.thinking }] : [],
          providerData: {
            anthropic: {
              block: structuredClone(block),
              ...(options.progressUpdates &&
              block.type === "thinking" &&
              block.thinking &&
              anthropicThinkingIsProgressUpdate(String(block.signature ?? ""))
                ? { progressUpdate: true }
                : {}),
            },
            ...(options.replayScope ? { [ARTIFACT_ORIGIN_KEY]: options.replayScope } : {}),
          },
        });
        break;
      default:
        throw new AnthropicProtocolError(`Unsupported Claude response block: ${block.type}`);
    }
  }
  // The opposite disagreement (tool_use with no call) is an ordinary reply;
  // with nothing in it, the contentless-response guard handles it.
  const stopReasonMismatch = (message.stop_reason === "tool_use") !== callIds.size > 0;
  // A reply that only copies Claude's inert search text is stored marked, so
  // it never reaches a later request as Claude's own words.
  for (const [index, item] of output.entries()) output[index] = withClaudeSearchFactEchoMark(item);
  const droppedThinking = thinkingDropCounts(message.input_transformations);
  const webSearchRequests = message.usage?.server_tool_use?.web_search_requests;
  return {
    output,
    usage: normalizeUsage(
      message.usage ?? {},
      // The local engine service lists the model requests behind one answer.
      requestUsages.flatMap((usage) =>
        Array.isArray(usage.engine_requests) ? (usage.engine_requests as Json[]) : [usage],
      ),
    ),
    responseId: message.id,
    ...(requestId ? { requestId } : {}),
    providerData: {
      anthropic: {
        stopReason: message.stop_reason,
        ...(stopReasonMismatch ? { stopReasonMismatch: true } : {}),
        usage: message.usage,
        ...(droppedThinking ? { thinkingBlocksDropped: droppedThinking } : {}),
        ...(typeof webSearchRequests === "number" && webSearchRequests > 0
          ? { webSearchRequests }
          : {}),
      },
      ...(message.stop_reason === "max_tokens"
        ? { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }
        : {}),
    },
  };
}
