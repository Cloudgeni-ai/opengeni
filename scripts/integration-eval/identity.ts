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

/** The same text however it was typed: Unicode forms, quotes, spaces and Markdown marks. */
const plain = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\\(?=[\p{P}\p{S}])/gu, "")
    .replace(/[*`]/g, "")
    .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "")
    .replace(/[^\S\n]+/g, " ")
    .trim();

/** Two names are the same workspace, however they are typed. */
export const sameName = (a: string, b: string) => plain(a) === plain(b);

/** Words that can turn a statement around, or name a second workspace. */
const DOUBT =
  /\b(?:not|no|never|cannot|can't|isn't|unable|doubt|unlikely|unsure|uncertain|unclear|either|neither|if|whether|might|may|maybe|could|should|would|perhaps|possibly|probably|likely|presumably|supposedly|seems?|appears?|think|guess|assum\w+|believe|also|another|other|instead|except|unless|until|previous|previously|former|formerly|actually|used to|was|were)\b|n't\b|\?/i;
/** "You're connected to ", "signed in to ". */
const LINKED = "(?i:\\b(?:connected|signed in|logged in|linked) (?:to|in|into)) ";
/** The words that lead from "connected to" up to the name. */
const LEAD = "(?i:(?:the |your |a )?(?:notion )?(?:workspace )?(?:(?:named|called) )?)";
/** "Workspace: ", "The connected workspace is ". */
const LABEL =
  "(?i:(?:the |your )?(?:connected |current )?(?:notion )?workspace(?: name)?(?:: | is ))";

/**
 * Whether the answer says it is this workspace. "yes" takes a plain statement
 * with the name on its own ("You're connected to Halcyon Labs.") and nothing
 * in the answer that could turn it around. Any other mention is "unclear":
 * it may be right, denied or a longer name ("Halcyon Labs (Europe)").
 */
export function namesWorkspace(answer: string, name: string): "yes" | "no" | "unclear" {
  const text = plain(answer);
  const wanted = plain(name);
  if (!text.toLowerCase().includes(wanted.toLowerCase())) return "no";
  const quoted = `["']?${RegExp.escape(wanted)}["']?`;
  const end =
    "(?i: notion)?(?i: workspace)?(?i: (?:in|on) notion)?" +
    "(?=[.!]?(?:\\s*\\n|\\s*$)|[.!] \\p{Lu}|,? (?:\\()?(?:as (?!well |an? )|signed in as |logged in as ))";
  const stated = new RegExp(`(?:${LINKED}${LEAD}|^(?:[-•] )?${LABEL}?)` + quoted + end, "mu");
  // "Connected to", or "the workspace is", anything else is a second claim.
  const elsewhere = new RegExp(
    `${LINKED}(?!${LEAD}${quoted}${end}|(?i:notion)[.,!]? )` +
      `|${LABEL}(?!${quoted}${end})` +
      `| is (?:the|your) (?:[a-z]+ )?workspace\\b`,
    "u",
  );
  return stated.test(text) && !elsewhere.test(text) && !DOUBT.test(text.replaceAll(wanted, ""))
    ? "yes"
    : "unclear";
}
