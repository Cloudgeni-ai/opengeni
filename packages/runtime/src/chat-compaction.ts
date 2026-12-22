import type { ModelRequest } from "@openai/agents";
import type { CompactionItem } from "./context-compaction";
import { PREPARED_COMPACTION_TEXT_ONLY_INSTRUCTION } from "./prepared-compaction-request";

export type ChatCompactionOptions = {
  /**
   * The ordinary request this agent prepared for its next model call (system
   * prompt, tools and settings, without history), after every request filter
   * and the prompt epoch.
   */
  preparedRequest: Omit<ModelRequest, "input">;
  signal?: AbortSignal;
  /**
   * Retry after the model called a tool instead of writing the summary. This
   * sets `tool_choice: none` (Gemini: a `NONE` function-calling config), which
   * the ordinary requests never send, so it is never the first attempt.
   */
  forbidToolCalls?: boolean;
};

/**
 * The portable checkpoint request on a Chat Completions route (Gemini through
 * Antigravity, workspace and organization endpoints, other chat providers).
 *
 * It is the agent's ordinary prepared request with the checkpoint history as
 * its input, sent through the route's own chat model, so it serializes the
 * system message, tool declarations, reasoning setting and every history
 * message exactly as the ordinary request did. Providers cache Chat
 * Completions by prefix (Gemini: system instruction, tools, then contents),
 * so the checkpoint reads the cache the chat's last request warmed. Only the
 * checkpoint prompt the caller appended, and the text-only instruction after
 * it when tools stay declared, are new.
 *
 * The settings are the ordinary request's, output cap included. On some chat
 * routes the cap is part of what the provider caches or how it thinks: a
 * budget-thinking Claude model derives its thinking budget from `max_tokens`
 * (a different cap misses the message cache), and OpenRouter, Bedrock and
 * reasoning endpoints share `max_tokens` between thinking and the answer (a
 * smaller cap can end the summary at `length`). Routes whose ordinary requests
 * get a cap from a provider request policy get the same cap here. The caller
 * bounds the stored summary to the compaction output budget instead.
 */
export function chatCompactionRequest(
  input: readonly CompactionItem[],
  options: ChatCompactionOptions,
): ModelRequest {
  const { signal: _preparedSignal, ...prefix } = options.preparedRequest;
  const keepsTools = prefix.tools.length > 0 || prefix.handoffs.length > 0;
  const forbid = options.forbidToolCalls === true && keepsTools;
  // Parallel tool calls are meaningless once tool selection is disabled.
  const { parallelToolCalls: _parallel, ...unforcedSettings } = prefix.modelSettings;
  return {
    ...prefix,
    input: (keepsTools
      ? [
          ...input,
          { type: "message", role: "user", content: PREPARED_COMPACTION_TEXT_ONLY_INSTRUCTION },
        ]
      : [...input]) as ModelRequest["input"],
    modelSettings: {
      ...(forbid ? unforcedSettings : prefix.modelSettings),
      ...(forbid ? { toolChoice: "none" as const } : {}),
    },
    outputType: "text",
    tracing: false,
    ...(options.signal ? { signal: options.signal } : {}),
  };
}
