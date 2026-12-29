import type { ModelResponse } from "@openai/agents";
import { CUT_OFF_ARGUMENTS } from "../cut-off-tool-call";
import { anthropicStreamShape } from "./errors";
import type { AnthropicPartialMessage } from "./paused-turn";
import type { Json } from "./values";

type BlockState =
  NonNullable<AnthropicPartialMessage["blocks"]> extends Map<number, infer State> ? State : never;

/** Where one request's content was cut off, by position in that content. */
export type AnthropicCutOff = {
  /** Tool calls whose arguments may be incomplete. */
  calls: ReadonlySet<number>;
  /** Blocks Claude never closed. */
  open: ReadonlySet<number>;
  detail: string;
};

/**
 * Whether a response that reached `message_stop` was cut off around a tool
 * call: a call is still open, or the output limit stopped a response with
 * calls. At the output limit Claude closes the block it was writing, so a last
 * block that is a call counts as cut off even when its arguments parse.
 * Undefined when the response holds no tool call that needs this.
 */
export function anthropicCutOff(
  message: Json,
  states: readonly BlockState[],
  finalDelta: boolean,
): AnthropicCutOff | undefined {
  const capped = message.stop_reason === "max_tokens";
  const calls = new Set<number>();
  const open = new Set<number>();
  let anyCall = false;
  states.forEach(({ block, stopped }, position) => {
    if (!stopped) open.add(position);
    if (block.type !== "tool_use") return;
    anyCall = true;
    if (!stopped || (capped && position === states.length - 1)) calls.add(position);
  });
  if (calls.size === 0 && !(capped && anyCall)) return undefined;
  return { calls, open, detail: anthropicStreamShape(message, states, finalDelta) };
}

/**
 * The response a cut-off request leaves, as one that stopped for its tool
 * calls. Complete blocks stay as they are and so do their positions, which
 * name the text already streamed; a cut-off call keeps its id and name and
 * gets the marker as its arguments. `omitted` are the blocks Claude would not
 * accept back: unfinished thinking, blank text, and a search without a result.
 */
export function cutOffAnthropicMessage(
  merged: Json,
  /** Position of this request's first block in `merged`. */
  base: number,
  { calls, open }: AnthropicCutOff,
): { message: Json; omitted: ReadonlySet<number> } {
  const source = merged.content as Json[];
  const omitted = new Set<number>();
  const answeredSearches = new Set(
    source
      .filter((block) => block.type === "web_search_tool_result")
      .map((block) => block.tool_use_id),
  );
  const content = source.map((block, index) => {
    const unfinished = open.has(index - base);
    if (
      (block.type === "thinking" && (unfinished || !block.signature)) ||
      (block.type === "redacted_thinking" && unfinished) ||
      (block.type === "text" && unfinished && !String(block.text ?? "").trim()) ||
      (block.type === "server_tool_use" && !answeredSearches.has(block.id))
    )
      omitted.add(index);
    return calls.has(index - base) ? { ...block, input: CUT_OFF_ARGUMENTS } : block;
  });
  return { message: { ...merged, stop_reason: "tool_use", content }, omitted };
}

/**
 * The finished response of a cut-off request. Its usage is reported as an
 * unsuccessful response's, like any other response that was cut short, so it
 * carries none here.
 */
export function withoutCutOffUsage(result: ModelResponse, stopReason: unknown): ModelResponse {
  const dropped = (result.providerData?.anthropic as Json | undefined)?.thinkingBlocksDropped;
  return {
    ...result,
    usage: { requests: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 } as never,
    providerData: {
      anthropic: {
        stopReason: stopReason ?? null,
        cutOff: true,
        ...(dropped ? { thinkingBlocksDropped: dropped } : {}),
      },
    },
  };
}
