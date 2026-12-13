import type { ToolReviewChange } from "./tool-review-changes";
import { diffLines } from "./text-diff";

/**
 * What a Skill revision changes against another: its name and description
 * as old → new, then each file it adds, removes or changes, SKILL.md first.
 * Every surface that approves a Skill update (the chat card, the Save this
 * Skill? question, Knowledge > Review) reads the same rows, drawn by the
 * same diff view an agent update uses.
 */

export type SkillRevisionContent = {
  title: string | null;
  description: string | null;
  files: ReadonlyArray<{ path: string; content: string }>;
};

export type SkillRevisionChange = ToolReviewChange & {
  /** Set on a file's row: the revision adds it, removes it or changes it. */
  file?: "added" | "removed" | "changed" | undefined;
  /** A file that isn't markdown reads in the mono face, lines as they are. */
  code?: boolean | undefined;
  /**
   * Set on a changed file whose line endings change, to what they become
   * ("CRLF", "LF", "CRLF and LF"). The line diff reads past line endings, so
   * without this a script turned to CRLF would look unchanged.
   */
  lineEndings?: string | undefined;
};

/** Text past this many characters (or with a line break) reads as a line diff. */
const SHORT_VALUE_LIMIT = 120;
const MARKDOWN_PATH = /\.(?:md|markdown|mdx)$/iu;

/** SKILL.md first, then the rest by path, as a Skill's folder reads. */
export function skillFilesInReviewOrder<File extends { path: string }>(
  files: readonly File[],
): File[] {
  return [...files].sort((left, right) =>
    left.path === "SKILL.md"
      ? -1
      : right.path === "SKILL.md"
        ? 1
        : left.path.localeCompare(right.path),
  );
}

/**
 * The revision a Skill update replaces, read through `read` and used only
 * when it is exactly `revisionId` of `skillId`; "failed" otherwise, so a
 * review never compares against a substitute. A proposal is always made
 * against the live revision, and the server stops offering it for review
 * once a newer one exists, so this is the proposal's base.
 */
export async function readSkillBase<Revision extends { id: string; revisionId: string | null }>(
  read: (revisionId: string) => Promise<Revision>,
  skillId: string,
  revisionId: string | null | undefined,
): Promise<Revision | "failed"> {
  if (!revisionId) return "failed";
  try {
    const value = await read(revisionId);
    return value.id === skillId && value.revisionId === revisionId ? value : "failed";
  } catch {
    return "failed";
  }
}

/**
 * A file's text as a review reads it. SKILL.md's frontmatter `name` and
 * `description` are left out: the review shows them as their own rows (the
 * server keeps them equal to the frontmatter), so a changed description
 * doesn't read twice. Any other frontmatter key stays, and a frontmatter
 * left with nothing in it goes.
 */
export function skillReviewText(path: string, content: string): string {
  if (path !== "SKILL.md") return content;
  const lines = content.replace(/\r\n?/gu, "\n").split("\n");
  if (lines[0]?.trim() !== "---") return content;
  const close = lines.findIndex(
    (line, index) => index > 0 && (line.trim() === "---" || line.trim() === "..."),
  );
  if (close < 0) return content;
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines.slice(1, close)) {
    if (/^(?:name|description)\s*:/u.test(line)) {
      skipping = true;
      continue;
    }
    // A folded or multi-line value continues on indented (or blank) lines.
    if (skipping && (line.trim() === "" || /^\s/u.test(line))) continue;
    skipping = false;
    kept.push(line);
  }
  const body = lines.slice(close + 1);
  while (body.length > 0 && body[0]!.trim() === "") body.shift();
  if (kept.every((line) => line.trim() === "")) return body.join("\n");
  return [lines[0]!, ...kept, lines[close]!, ...body].join("\n");
}

function valueChange(
  key: string,
  label: string,
  before: string | null,
  after: string | null,
): SkillRevisionChange | null {
  const now = before?.trim() ? before : null;
  const next = after?.trim() ? after : null;
  if (now === next) return null;
  const long = [now, next].some(
    (text) => text !== null && (text.includes("\n") || text.length > SHORT_VALUE_LIMIT),
  );
  return { key, label, format: long ? "text" : "value", before: now, after: next };
}

/** The line endings a text uses, such as "LF" or "CRLF and LF"; null with no line break. */
function lineEndingsOf(text: string): string | null {
  const kinds = [
    /\r\n/u.test(text) && "CRLF",
    /\r(?!\n)/u.test(text) && "CR",
    /(?<!\r)\n/u.test(text) && "LF",
  ].filter((kind): kind is string => Boolean(kind));
  return kinds.length > 0 ? kinds.join(" and ") : null;
}

/** Each line's ending, in the order the line diff reads the lines ("" for the last one without). */
function endingsByLine(text: string): string[] {
  return (text.match(/[^\r\n]*(?:\r\n|\r|\n|$)/gu) ?? []).map((line) =>
    line.endsWith("\r\n") ? "\r\n" : line.endsWith("\r") ? "\r" : line.endsWith("\n") ? "\n" : "",
  );
}

/**
 * Whether a line keeps its text but not its ending, or a changed line's
 * ending differs from the line it replaces: walks the line diff once,
 * comparing endings on unchanged lines and on removed and added lines
 * paired in order within each change.
 */
function endingMoved(old: string, next: string): boolean {
  const was = endingsByLine(old);
  const now = endingsByLine(next);
  let at = 0;
  let to = 0;
  let removed: string[] = [];
  let added: string[] = [];
  // A last line without an ending isn't one that changed: the diff already
  // shows an added or dropped final newline as a blank line.
  const moved = (before: string, after: string) =>
    before !== "" && after !== "" && before !== after;
  const pairedDiffer = () => {
    const differ = removed.some(
      (ending, index) => index < added.length && moved(ending, added[index]!),
    );
    removed = [];
    added = [];
    return differ;
  };
  for (const line of diffLines(old, next)) {
    if (line.kind === "removed") removed.push(was[at++] ?? "");
    else if (line.kind === "added") added.push(now[to++] ?? "");
    else {
      if (pairedDiffer()) return true;
      if (moved(was[at++] ?? "", now[to++] ?? "")) return true;
    }
  }
  return pairedDiffer();
}

/** What a file's line endings become, when that's a change the line diff can't show. */
function lineEndingsChange(old: string, next: string): string | undefined {
  if (old === next) return undefined;
  const was = lineEndingsOf(old);
  const now = lineEndingsOf(next);
  if (was !== null && now !== null && was !== now) return now;
  if (was === null || now === null || !old.includes("\r") || !next.includes("\r")) {
    return undefined;
  }
  // The same kinds in both, moved between lines (a shebang turned to CRLF
  // in a mixed file), which the line diff reads past.
  return endingMoved(old, next) ? now : undefined;
}

/**
 * The rows of what `after` changes against `before`, in reading order:
 * Name, Description, then one row per added, removed or changed file.
 * Unchanged files are left out.
 */
export function skillRevisionChanges(
  before: SkillRevisionContent,
  after: SkillRevisionContent,
): SkillRevisionChange[] {
  const changes: SkillRevisionChange[] = [];
  const name = valueChange("name", "Name", before.title, after.title);
  if (name) changes.push(name);
  const description = valueChange(
    "description",
    "Description",
    before.description,
    after.description,
  );
  if (description) changes.push(description);
  const was = new Map(before.files.map((file) => [file.path, file.content]));
  const now = new Map(after.files.map((file) => [file.path, file.content]));
  const paths = skillFilesInReviewOrder(
    [...new Set([...was.keys(), ...now.keys()])].map((path) => ({ path })),
  );
  for (const { path } of paths) {
    const old = was.get(path);
    const next = now.get(path);
    if (old === next) continue;
    const shownOld = old === undefined ? null : skillReviewText(path, old);
    const shownNext = next === undefined ? null : skillReviewText(path, next);
    const lineEndings =
      old === undefined || next === undefined ? undefined : lineEndingsChange(old, next);
    // Only the name or description changed in it: their own rows say so.
    if (shownOld === shownNext && lineEndings === undefined) continue;
    changes.push({
      key: `file:${path}`,
      label: path,
      format: "text",
      before: shownOld,
      after: shownNext,
      file: old === undefined ? "added" : next === undefined ? "removed" : "changed",
      code: !MARKDOWN_PATH.test(path),
      ...(lineEndings ? { lineEndings } : {}),
    });
  }
  return changes;
}
