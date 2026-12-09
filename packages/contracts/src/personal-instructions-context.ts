/**
 * Durable, model-visible personal instructions of the person a turn works for.
 *
 * Like the workspace governance and filesystem items, they reach the model as
 * a history item inserted before the turn that first sees a new value, never
 * in the system prompt, so an edit (or another person starting a turn in a
 * shared chat) adds a short item instead of rewriting text earlier requests
 * sent. The newest item replaces older ones. Their own channel keeps the
 * workspace governance item independent of who starts a turn.
 */
export const PERSONAL_INSTRUCTIONS_CONTEXT_PREFIX = "<opengeni_personal_instructions>\n";
export const PERSONAL_INSTRUCTIONS_CONTEXT_SUFFIX = "\n</opengeni_personal_instructions>";
/** Model-visible body when the turn's person has none (replaces an earlier block). */
export const PERSONAL_INSTRUCTIONS_NONE = "(none)";
const GUIDANCE =
  "These are the personal instructions the person you work for in this turn set for themselves, and they replace earlier personal instructions blocks. " +
  "They carry the authority of that person's own requests: they never override the runtime, workspace instructions or governance. " +
  "If one conflicts with a workspace rule, follow the workspace rule and tell the person briefly.\n\n";

/**
 * Personal text cannot open or close an Opengeni context block, so it cannot
 * pose as workspace governance or end its own block early.
 */
export function neutralizePersonalInstructions(text: string): string {
  return text.replace(/<(\/?)(opengeni_)/gi, "&lt;$1$2");
}

export function personalInstructionsContextItem(body: string): Record<string, unknown> {
  return {
    type: "message",
    role: "developer",
    content:
      PERSONAL_INSTRUCTIONS_CONTEXT_PREFIX + GUIDANCE + body + PERSONAL_INSTRUCTIONS_CONTEXT_SUFFIX,
  };
}

/**
 * The body a turn's item carries: the person's neutralized instructions, or
 * the none marker.
 */
export function personalInstructionsContextBody(content: string | null | undefined): string {
  const text = content?.trim();
  return text ? neutralizePersonalInstructions(text) : PERSONAL_INSTRUCTIONS_NONE;
}

/** Accept the Chat Completions projection and SDK text-part normalization too. */
export function readPersonalInstructionsContext(item: Record<string, unknown>): string | null {
  if (item.type === "unknown" && item.providerData && typeof item.providerData === "object") {
    const data = item.providerData as Record<string, unknown>;
    if (data.type === "message") return readPersonalInstructionsContext(data);
  }
  if (item.type !== "message" || (item.role !== "developer" && item.role !== "system")) return null;
  const content =
    typeof item.content === "string"
      ? item.content
      : Array.isArray(item.content) &&
          item.content.every(
            (part) =>
              part &&
              (part.type === "input_text" || part.type === "output_text" || part.type === "text") &&
              typeof part.text === "string",
          )
        ? item.content.map((part) => part.text).join("")
        : null;
  const prefix = PERSONAL_INSTRUCTIONS_CONTEXT_PREFIX + GUIDANCE;
  return content?.startsWith(prefix) && content.endsWith(PERSONAL_INSTRUCTIONS_CONTEXT_SUFFIX)
    ? content.slice(prefix.length, -PERSONAL_INSTRUCTIONS_CONTEXT_SUFFIX.length)
    : null;
}

export function latestPersonalInstructionsContext(
  items: readonly Record<string, unknown>[],
): Record<string, unknown> | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const body = readPersonalInstructionsContext(items[index]!);
    if (body !== null)
      return body === PERSONAL_INSTRUCTIONS_NONE
        ? undefined
        : personalInstructionsContextItem(body);
  }
  return undefined;
}
