/** Turn-frozen source labels and discovery pointers. Only the latest item survives compaction. */
export const KNOWLEDGE_HINTS_CONTEXT_PREFIX = "<opengeni_knowledge_hints>\n";
export const KNOWLEDGE_HINTS_CONTEXT_SUFFIX = "\n</opengeni_knowledge_hints>";
export function knowledgeHintsContextItem(hints: string): Record<string, unknown> {
  return {
    type: "message",
    role: "developer",
    content: KNOWLEDGE_HINTS_CONTEXT_PREFIX + hints + KNOWLEDGE_HINTS_CONTEXT_SUFFIX,
  };
}

/** Accept the Chat Completions projection and SDK text-part normalization too. */
export function readKnowledgeHintsContext(item: Record<string, unknown>): string | null {
  if (item.type === "unknown" && item.providerData && typeof item.providerData === "object") {
    const data = item.providerData as Record<string, unknown>;
    if (data.type === "message") return readKnowledgeHintsContext(data);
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
  const prefix = KNOWLEDGE_HINTS_CONTEXT_PREFIX;
  return content?.startsWith(prefix) && content.endsWith(KNOWLEDGE_HINTS_CONTEXT_SUFFIX)
    ? content.slice(prefix.length, -KNOWLEDGE_HINTS_CONTEXT_SUFFIX.length)
    : null;
}

export function latestKnowledgeHintsContext(
  items: readonly Record<string, unknown>[],
): Record<string, unknown> | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const hints = readKnowledgeHintsContext(items[index]!);
    if (hints !== null) return knowledgeHintsContextItem(hints);
  }
  return undefined;
}
