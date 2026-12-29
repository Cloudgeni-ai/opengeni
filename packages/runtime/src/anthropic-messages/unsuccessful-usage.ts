import type { UnsuccessfulModelResponse } from "../model-call-lifecycle";
import { STREAMED_TEXT_MAX_CHARS } from "../unsuccessful-response-usage";
import type { AnthropicPartialMessage } from "./paused-turn";
import { addUsage, normalizeUsage } from "./usage";
import type { Json } from "./values";

/** One logical response in progress: its finished paused requests and the current one. */
export type AnthropicResponseProgress = {
  merged?: Json | undefined;
  partial: AnthropicPartialMessage;
  /** Set when the response was cut off but ended normally: its usage, to report as unsuccessful. */
  recovered?: UnsuccessfulModelResponse | undefined;
};

function streamedText(partial: AnthropicPartialMessage): string {
  let text = "";
  for (const { block, json } of partial.blocks?.values() ?? []) {
    for (const part of [block.text, block.thinking, json])
      if (typeof part === "string") text += part;
    if (text.length >= STREAMED_TEXT_MAX_CHARS) break;
  }
  return text.slice(0, STREAMED_TEXT_MAX_CHARS);
}

/**
 * The usage of a Claude response that never became a finished one, although
 * Claude bills it: a refusal, an error event, unusable output, a lost
 * connection or a cancellation. Claude reports a request's input at
 * `message_start` and its final output at `message_delta`; a request that
 * ended in between is `interrupted`, with the output it streamed. A request
 * Claude never started is not billed and gives `undefined`.
 */
export function unsuccessfulAnthropicResponse({
  merged,
  partial,
}: AnthropicResponseProgress): UnsuccessfulModelResponse | undefined {
  const current = partial.message;
  const id = merged?.id ?? current?.id;
  if (typeof id !== "string" || !id) return undefined;
  const currentUsage = current?.usage as Json | undefined;
  const usage =
    merged && currentUsage
      ? addUsage(merged.usage ?? {}, currentUsage)
      : (merged?.usage ?? currentUsage);
  const response = usage
    ? {
        id,
        usage: normalizeUsage(usage as Json, [
          ...((merged?.requestUsages as Json[] | undefined) ?? []),
          ...(currentUsage ? [currentUsage] : []),
        ]),
      }
    : undefined;
  if (response && (!current || partial.final))
    return {
      status: (current ?? merged)?.stop_reason === "max_tokens" ? "incomplete" : "failed",
      response,
    };
  return {
    status: "interrupted",
    responseId: id,
    streamedText: streamedText(partial),
    ...(response ? { response } : {}),
  };
}
