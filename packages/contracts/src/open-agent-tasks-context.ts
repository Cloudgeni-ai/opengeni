/**
 * The open tasks of a chat, put after the summary when its history is compacted.
 * A later compaction drops it and writes a new one. It holds what the chat was
 * told and wrote itself, so it is the same in a turn for any person.
 */
const PREFIX = "[Your tasks as of ";

export function openAgentTasksContextItem(asOf: string, lines: string): Record<string, unknown> {
  return { type: "message", role: "system", content: `${PREFIX}${asOf}]\n${lines}` };
}

export function isOpenAgentTasksContext(item: Record<string, unknown>): boolean {
  if (item.type !== "message" || item.role !== "system") return false;
  const first = Array.isArray(item.content) ? item.content[0]?.text : item.content;
  return typeof first === "string" && first.startsWith(PREFIX);
}
