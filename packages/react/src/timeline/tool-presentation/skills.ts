import { normalizeMcpOutput } from "@opengeni/sdk";
import { humanizeName, skillReadLabels } from "../../app/lib/skill-names";
import { parsePartialJson } from "../../interactive-answer-model";
import { parseToolArgs } from "../parsers";
import { mcpToolLeaf } from "../tool-display-name";
import type { ToolCallItem } from "../types";
import { truncatePreview } from "./text";

const SKILL_TOOLS: ReadonlySet<string> = new Set([
  "skill_read",
  "repository_skill_read",
  "skill_checkout",
  "skill_search",
  "skill_save",
  "skill_publish",
  "skill_install",
  "skill_remove",
]);

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "operate-smart-home" → "Operate smart home"; "builtin:documents" → "Documents". */
function readableSkillName(name: string): string | null {
  const bare = name.trim().replace(/^builtin:/, "");
  if (!bare || UUID_LIKE.test(bare)) return null;
  return humanizeName(bare) || null;
}

const SKILL_OUTPUT_CUT =
  /\n…\[\d+ characters omitted from this preview\]…\n|…\[\d+ bytes omitted\]…/u;

function skillMarkdown(value: unknown): string | null {
  if (typeof value === "string") return /^\uFEFF?---\r?\n/.test(value) ? value : null;
  const files = value && typeof value === "object" && "files" in value ? value.files : undefined;
  if (!Array.isArray(files)) return null;
  const skill = files.find((file) => file?.path === "SKILL.md");
  return typeof skill?.content === "string" ? skill.content : null;
}

function skillMarkdownInOutput(output: unknown): string | null {
  const { value, text, isError } = normalizeMcpOutput(output);
  if (isError) return null;
  const markdown = skillMarkdown(value);
  if (markdown !== null) {
    const cut = markdown.search(SKILL_OUTPUT_CUT);
    return cut < 0 ? markdown : completeLines(markdown.slice(0, cut));
  }
  // The timeline can receive only the head and tail of the JSON result. Use
  // the head's complete fields, never infer a heading across omitted text.
  const cut = text.search(SKILL_OUTPUT_CUT);
  const head = cut < 0 ? null : skillMarkdown(parsePartialJson(text.slice(0, cut)));
  return head === null ? null : completeLines(head);
}

function completeLines(text: string): string {
  return text.slice(0, text.lastIndexOf("\n") + 1);
}

/** The skill a skill step was called with: its name, else its id. */
function requestedSkill(args: Record<string, unknown>): string | null {
  return typeof args.skill === "string"
    ? args.skill
    : typeof args.name === "string"
      ? args.name
      : typeof args.skillId === "string"
        ? args.skillId
        : null;
}

/** One key per skill however it was named: "builtin:Documents" and "documents" match. */
function skillTitleKey(name: string): string {
  return name
    .trim()
    .replace(/^builtin:/, "")
    .toLowerCase();
}

/**
 * The titles of the skills whose SKILL.md the timeline holds, keyed by the
 * name or id each was called with and by its stable name. Every other step
 * for the same skill then reads with that title (`skillTitles`).
 */
export function knownSkillTitles(items: readonly { kind: string }[]): Map<string, string> {
  const titles = new Map<string, string>();
  for (const entry of items) {
    if (entry.kind !== "tool-call") continue;
    const item = entry as ToolCallItem;
    if (item.status === "running" || !SKILL_TOOLS.has(mcpToolLeaf(item.name))) continue;
    const markdown = skillMarkdownInOutput(item.output);
    if (markdown === null) continue;
    const labels = skillReadLabels(markdown);
    const title = labels.title ?? readableSkillName(labels.name ?? "");
    if (!title) continue;
    for (const name of [requestedSkill(parseToolArgs(item.arguments)), labels.name]) {
      if (name && name.trim()) titles.set(skillTitleKey(name), title);
    }
  }
  return titles;
}

/** "references/plan.md" → "plan.md": the files a reference read opened, SKILL.md aside. */
function skillReferenceNote(args: Record<string, unknown>): string | null {
  if (!Array.isArray(args.paths)) return null;
  const files = args.paths
    .filter((path): path is string => typeof path === "string")
    .map((path) => path.trim().split("/").pop() ?? "")
    .filter((file) => file && file !== "SKILL.md");
  return files.length > 0 ? files.join(", ") : null;
}

/**
 * Which skill a skill step used: its authored title, else its stable name or
 * the name or query it was called with. A step whose result carries no title
 * (a reference read, a running or a failed read) takes the title the timeline
 * already knows for the same skill (`skillTitles`), so one skill never reads
 * as two. A reference read names the files it opened. A bare id is never shown.
 */
export function skillToolPreview(
  item: ToolCallItem,
  skillTitles?: ReadonlyMap<string, string>,
): string | null {
  const leaf = mcpToolLeaf(item.name);
  if (!SKILL_TOOLS.has(leaf)) return null;
  const args = parseToolArgs(item.arguments);
  if (leaf === "skill_search") {
    return typeof args.query === "string" && args.query.trim()
      ? truncatePreview(args.query, 72)
      : null;
  }
  const markdown = item.status === "running" ? null : skillMarkdownInOutput(item.output);
  const returned = markdown === null ? null : skillReadLabels(markdown);
  const requested = requestedSkill(args);
  const known = (name: string | null | undefined) =>
    name && name.trim() ? skillTitles?.get(skillTitleKey(name)) : undefined;
  const name =
    returned?.title ??
    known(returned?.name) ??
    known(requested) ??
    readableSkillName(returned?.name ?? requested ?? "");
  const reference = skillReferenceNote(args);
  const shown = name && reference ? `${name} · ${reference}` : (name ?? reference);
  return shown ? truncatePreview(shown, 72) : null;
}
