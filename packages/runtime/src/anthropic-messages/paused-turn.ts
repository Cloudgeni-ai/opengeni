import type { ModelRequest } from "@openai/agents";
import { AnthropicProtocolError } from "./errors";
import { anthropicResponse } from "./response";
import { addUsage } from "./usage";
import type { Json } from "./values";

/**
 * A long server-side search loop can pause; each continuation re-sends the
 * paused content. Bounded like any retry loop so a misbehaving provider cannot
 * hold a turn forever.
 */
export const ANTHROPIC_PAUSE_TURN_MAX_REQUESTS = 8;

/** What the request in progress had received when it was cut short. */
export type AnthropicPartialMessage = {
  message?: Json | undefined;
  blocks?: Map<number, { block: Json; json: string; stopped: boolean; item: number }> | undefined;
  requestId?: string | undefined;
  /** Claude reported this request's final usage. */
  final?: boolean;
};

/**
 * The logical response a preempted stream leaves: the closed text blocks of
 * earlier paused requests and of the current one, as assistant messages under
 * the same ids their streamed text used (adjacent text blocks are one message,
 * as in {@link anthropicResponse}), with the usage Claude reported for each
 * request so far. `undefined` when no request had started.
 */
export function preemptedAnthropicMessage(
  merged: Json | undefined,
  partial: AnthropicPartialMessage,
): { message: Json & { requestUsages: Json[] }; output: unknown[] } | undefined {
  const current = partial.message;
  if (!merged && !current) return undefined;
  const id = (merged?.id ?? current?.id) as string;
  // Merged-response index of each message -> its text parts, in order.
  const texts = new Map<number, string[]>();
  const add = (item: number, block: Json) => {
    if (typeof block?.text !== "string" || block.text.length === 0) return;
    const group = texts.get(item);
    if (group) group.push(block.text);
    else texts.set(item, [block.text]);
  };
  const earlier = (merged?.content as Json[] | undefined) ?? [];
  let runStart: number | undefined;
  earlier.forEach((block, index) => {
    if (block?.type !== "text") {
      runStart = undefined;
      return;
    }
    runStart ??= index;
    add(runStart, block);
  });
  if (current) {
    // Adjacent text blocks are one message; it is finished only when every
    // block of its run has closed, so a message never keeps part of its text.
    const states = [...(partial.blocks?.entries() ?? [])].sort(([x], [y]) => x - y);
    const open = new Set(
      states
        .filter(([, state]) => !state.stopped && state.block?.type === "text")
        .map(([, state]) => state.item),
    );
    for (const [, state] of states) {
      if (state.stopped && state.block?.type === "text" && !open.has(state.item))
        add(state.item, state.block);
    }
    for (const item of open) texts.delete(item);
  }
  const output = [...texts.entries()]
    .sort(([x], [y]) => x - y)
    .map(([item, parts]) => ({
      type: "message",
      role: "assistant",
      id: `${id}:${item}`,
      status: "completed",
      content: parts.map((part) => ({ type: "output_text", text: part })),
    }));
  const currentUsage = current ? ((current.usage as Json | undefined) ?? {}) : undefined;
  return {
    message: {
      ...(merged ?? current),
      id,
      stop_reason: "end_turn",
      content: [],
      usage:
        merged && currentUsage
          ? addUsage(merged.usage ?? {}, currentUsage)
          : (merged?.usage ?? currentUsage ?? {}),
      requestUsages: [
        ...((merged?.requestUsages as Json[] | undefined) ?? []),
        ...(currentUsage ? [currentUsage] : []),
      ],
    },
    output,
  };
}

export function assertPauseContinuationAllowed(continuation: number): void {
  if (continuation + 1 >= ANTHROPIC_PAUSE_TURN_MAX_REQUESTS)
    throw new AnthropicProtocolError(
      `Claude paused its web search ${ANTHROPIC_PAUSE_TURN_MAX_REQUESTS} times without finishing`,
    );
}

/** Index of the first block of the text run that ends `content`, if it ends in text. */
export function trailingTextRunStart(content: Json[]): { textRunStart?: number } {
  let start = content.length;
  while (start > 0 && content[start - 1]?.type === "text") start -= 1;
  return start < content.length ? { textRunStart: start } : {};
}

/**
 * One logical response from a paused turn and its continuations: the
 * continuation's blocks extend the paused content, ids stay those of the first
 * message, and usage covers every request that was billed.
 */
export function mergePausedMessage(previous: Json | undefined, next: Json): Json {
  if (!Array.isArray(next.content))
    throw new AnthropicProtocolError("Claude response content must be an array");
  if (!previous) return { ...next, content: [...next.content], requestUsages: [next.usage ?? {}] };
  return {
    ...next,
    id: previous.id,
    content: [...previous.content, ...next.content],
    usage: addUsage(previous.usage ?? {}, next.usage ?? {}),
    requestUsages: [...previous.requestUsages, next.usage ?? {}],
    ...(previous.input_transformations || next.input_transformations
      ? {
          input_transformations: [
            ...(Array.isArray(previous.input_transformations)
              ? previous.input_transformations
              : []),
            ...(Array.isArray(next.input_transformations) ? next.input_transformations : []),
          ],
        }
      : {}),
  };
}

/**
 * The continuation of a paused turn: the same request with the paused
 * assistant content appended unchanged, through the ordinary projection, so
 * the continuation and every later request send identical blocks.
 */
export function pausedTurnRequest(
  request: ModelRequest,
  paused: Json,
  names: Map<string, { name: string; namespace?: string }>,
  searchQueries: ReadonlyMap<string, string>,
  accountScope: string | null,
  replayScope: string,
): ModelRequest {
  // Its thinking was signed under this same request's binding moments ago.
  const replay = anthropicResponse(
    { ...paused, stop_reason: "pause_turn" },
    undefined,
    names,
    searchQueries,
    [],
    accountScope,
    { replayScope },
  ).output;
  const input =
    typeof request.input === "string"
      ? [{ type: "message", role: "user", content: request.input }]
      : request.input;
  return { ...request, input: [...input, ...replay] as ModelRequest["input"] };
}
