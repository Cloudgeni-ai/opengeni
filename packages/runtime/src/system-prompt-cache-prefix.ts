import type { ModelRequest } from "@openai/agents";

/** Shorter prefixes are not worth a breakpoint (Anthropic's minimum is 1,024+ tokens). */
const MIN_PREFIX_CHARS = 2_048;

/**
 * Request-local metadata: object spread carries it through preemption and the
 * prepared checkpoint, but it is never a provider setting or a JSON field.
 * Zero is a deliberate one-block projection, not an unknown boundary.
 */
export const ANTHROPIC_SYSTEM_SPLIT = Symbol("anthropicSystemSplit");
export type SystemSplit = { [ANTHROPIC_SYSTEM_SPLIT]?: number };

/**
 * Locate this agent's shared prefix in the final SDK instructions (which may
 * include a sandbox preamble). Never learn a boundary from another agent.
 * The epoch freezes this UTF-16 offset together with the exact string.
 */
export function prepareAnthropicSystemSplit(
  request: ModelRequest,
  stablePrefix: string | undefined,
): ModelRequest & SystemSplit {
  const text = request.systemInstructions;
  let split = 0;
  if (text && stablePrefix && stablePrefix.length >= MIN_PREFIX_CHARS) {
    const start = text.indexOf(stablePrefix);
    const end = start + stablePrefix.length;
    if (start >= 0 && text.slice(end).trim()) split = end;
  }
  return { ...request, [ANTHROPIC_SYSTEM_SPLIT]: split };
}

export function splitStableSystemPromptPrefix(
  request: ModelRequest & SystemSplit,
): [stable: string, tail: string] | undefined {
  const text = request.systemInstructions;
  const end = request[ANTHROPIC_SYSTEM_SPLIT];
  if (!text || !end || !Number.isInteger(end) || end < 0 || end >= text.length) return undefined;
  // A corrupt offset must not split a surrogate pair and change the encoded text.
  if (text.codePointAt(end - 1)! > 0xffff || !text.slice(end).trim()) return undefined;
  return [text.slice(0, end), text.slice(end)];
}
