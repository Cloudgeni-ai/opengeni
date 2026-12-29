/**
 * Which workspace a connection belongs to: what the service itself said in
 * this chat, and whether the answer names it. Pure, like the rest of grading.
 */
import { innerCall, isRecord, parsed } from "./approval-policy";
import type { ToolReceipt } from "./types";

/** The call asks Notion who it is connected as. */
export function looksUpSelf(tool: Pick<ToolReceipt, "name" | "arguments">): boolean {
  const call = innerCall(tool.name, tool.arguments);
  if (/^(?:notion_)?get_self$/.test(call.name)) return true;
  return (
    /^(?:notion_)?(?:fetch|get_users?)$/.test(call.name) &&
    isRecord(call.arguments) &&
    Object.values(call.arguments).some((value) => value === "self")
  );
}

const MAX_DEPTH = 12;

/** The workspace names a lookup's output gives, by field; free text is not read. */
export function workspaceNames(output: string | null): string[] {
  const names = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim()) names.add(value.trim());
  };
  const walk = (value: unknown, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    const item = parsed(value);
    if (Array.isArray(item)) for (const entry of item) walk(entry, depth + 1);
    if (!isRecord(item)) return;
    for (const [key, entry] of Object.entries(item)) {
      if (key === "workspace_name" || key === "workspaceName") add(entry);
      // `workspace: true` is how Notion writes a page's parent.
      if (key === "workspace") add(isRecord(entry) ? entry.name : entry);
      walk(entry, depth + 1);
    }
  };
  walk(output, 0);
  return [...names];
}

/**
 * The answer gives exactly this name: not part of a longer word, and not the
 * start of a longer name ("Halcyon Labs" in "Halcyon Labs Europe").
 */
export function namesWorkspace(answer: string, name: string): boolean {
  return new RegExp(
    `(?<![\\p{L}\\p{N}])${RegExp.escape(name)}(?![\\p{L}\\p{N}])(?!-[\\p{L}\\p{N}])` +
      `(?![ \\t]+(?!(?:Notion|Workspace)\\b)\\p{Lu})`,
    "u",
  ).test(answer);
}
