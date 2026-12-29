import type { GitDiffHunk, GitFileDiff, GitFileStatusCode } from "@opengeni/contracts";
import { GIT_SECTION_OVERSIZED } from "../git-command-capture";
import { isImagePath } from "./file-kinds";
import { NUL } from "./framing";
import { type NumstatEntry, parseUnifiedPatch } from "./git-parsing";

/** One changed file from its line counts and its patch. A null patch means the
 * file is over a limit: it is listed as truncated, without its lines. */
export function trackedFileDiff(
  stat: NumstatEntry,
  patch: string | null,
  status: GitFileStatusCode = "modified",
): GitFileDiff {
  const parsed =
    patch === null || stat.binary
      ? { hunks: [] as GitDiffHunk[], status }
      : parseUnifiedPatch(patch);
  return {
    path: stat.newPath,
    oldPath: stat.oldPath,
    status: parsed.status,
    isBinary: stat.binary,
    isImage: isImagePath(stat.newPath),
    additions: stat.binary ? 0 : stat.additions,
    deletions: stat.binary ? 0 : stat.deletions,
    hunks: parsed.hunks,
    truncated: patch === null && !stat.binary,
  };
}

/** A file's section of the whole patch, or null when it is over the limit. */
export function sectionWithinLimit(section: string, maxBytes: number): string | null {
  if (section.endsWith(`\n${GIT_SECTION_OVERSIZED}\n`)) return null;
  return Buffer.byteLength(section, "utf8") > maxBytes ? null : section;
}

/** The first line of a file's section, with Git's standard prefixes. */
function sectionHeader(stat: NumstatEntry): string {
  return `diff --git ${gitQuotedPath(`a/${stat.oldPath ?? stat.newPath}`)} ${gitQuotedPath(`b/${stat.newPath}`)}`;
}

/** Whether each file has exactly one section, in the same order. A custom diff
 * command may name files in its headers that the commit doesn't list. */
export function sectionsAreInFileOrder(
  stats: readonly NumstatEntry[],
  sections: readonly string[],
): boolean {
  if (sections.length !== stats.length) return false;
  const headers = stats.map(sectionHeader);
  const listed = new Set(headers);
  return sections.every((section, index) => {
    const header = section.slice(0, section.indexOf("\n"));
    return header === headers[index] || !listed.has(header);
  });
}

/** The files of a patch that may lack some of the listed files, found by their
 * header. Expects Git's standard `a/` and `b/` prefixes. With one section per
 * file, a section headed by an unlisted name is found by its place. Null means
 * the file must be read alone: the patch is complete, but has no lines for the
 * file or other lines than Git counted. */
export function matchSectionsToFiles(input: {
  stats: readonly NumstatEntry[];
  sections: readonly string[];
  /** The patch was cut, so a file without a section is over the limit. */
  patchCut: boolean;
  statuses: ReadonlyMap<string, GitFileStatusCode>;
  maxBytesPerFile: number;
}): (GitFileDiff | null)[] {
  // A file that became a symlink, or the reverse, has two sections.
  const byHeader = new Map<string, string[]>();
  for (const section of input.sections) {
    const header = section.slice(0, section.indexOf("\n"));
    const same = byHeader.get(header);
    if (same) same.push(section);
    else byHeader.set(header, [section]);
  }
  const headers = input.stats.map(sectionHeader);
  const ownSections = headers.map((header) => byHeader.get(header));
  if (!input.patchCut && input.sections.length === input.stats.length) {
    const listed = new Set(headers);
    for (const [index, section] of input.sections.entries()) {
      if (!listed.has(section.slice(0, section.indexOf("\n")))) ownSections[index] ??= [section];
    }
  }
  return input.stats.map((stat, index) => {
    const own = ownSections[index];
    const status = input.statuses.get(stat.newPath) ?? "modified";
    if (!own) {
      if (input.patchCut) return trackedFileDiff(stat, null, status);
      const hasLines = !stat.binary && stat.additions + stat.deletions > 0;
      return hasLines ? null : trackedFileDiff(stat, "", status);
    }
    if (own.length > 1 && !isTypeChange(own)) {
      // A custom diff command showed another file under this one's name.
      return input.patchCut ? trackedFileDiff(stat, null, status) : null;
    }
    const whole = own.every((section) => sectionWithinLimit(section, Infinity) !== null)
      ? own.join("")
      : null;
    const file = trackedFileDiff(
      stat,
      whole === null ? null : sectionWithinLimit(whole, input.maxBytesPerFile),
      status,
    );
    if (file.isBinary) return file;
    if (file.truncated) {
      // It may be over the limit only because the next file came without a header.
      const nextIsMissing = index + 1 < input.stats.length && !ownSections[index + 1];
      return nextIsMissing && !input.patchCut ? null : file;
    }
    // Sections are counted one at a time: joined, the second header would count
    // as changed lines.
    const hunks =
      own.length === 1 ? file.hunks : own.flatMap((section) => parseUnifiedPatch(section).hunks);
    if (hasCountedLines(stat, hunks)) return file;
    return input.patchCut ? trackedFileDiff(stat, null, status) : null;
  });
}

/** Whether the sections are the two Git prints when a file's type changes. */
function isTypeChange(sections: readonly string[]): boolean {
  return (
    sections.length === 2 &&
    /^.*\ndeleted file mode /.test(sections[0]!) &&
    /^.*\nnew file mode /.test(sections[1]!)
  );
}

/** Whether the hunks hold exactly the lines Git counted for the file. They hold
 * fewer when half of a type change was cut, and more when a custom diff command
 * printed the next file without a header. */
function hasCountedLines(stat: NumstatEntry, hunks: readonly GitDiffHunk[]): boolean {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    let added = 0;
    let deleted = 0;
    for (const { type } of hunk.lines) {
      if (type === "add") added += 1;
      else if (type === "del") deleted += 1;
    }
    const context = hunk.lines.length - added - deleted;
    if (context + added > hunk.newLines || context + deleted > hunk.oldLines) return false;
    additions += added;
    deletions += deleted;
  }
  return additions === stat.additions && deletions === stat.deletions;
}

const QUOTED_CHARACTERS: Record<string, string> = {
  "\x07": "\\a",
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\v": "\\v",
  "\f": "\\f",
  "\r": "\\r",
  '"': '\\"',
  "\\": "\\\\",
};

/** A path as Git prints it with core.quotePath=false. */
function gitQuotedPath(path: string): string {
  // eslint-disable-next-line no-control-regex
  const quoted = path.replace(
    /[\x00-\x1f\x7f"\\]/g,
    (character) =>
      QUOTED_CHARACTERS[character] ?? `\\${character.charCodeAt(0).toString(8).padStart(3, "0")}`,
  );
  return quoted === path ? path : `"${quoted}"`;
}

/** The complete entries of NUL-terminated output that was cut at some byte. */
export function wholeNulRecords(bytes: Buffer): Buffer {
  return bytes.subarray(0, bytes.lastIndexOf(0) + 1);
}

/** `git diff -z --name-status`, by new path. */
export function parseNameStatusZ(z: string): Map<string, GitFileStatusCode> {
  const fields = z.split(NUL);
  const statuses = new Map<string, GitFileStatusCode>();
  for (let index = 0; index + 1 < fields.length;) {
    const code = fields[index]![0];
    const moved = code === "R" || code === "C";
    const path = fields[index + (moved ? 2 : 1)];
    if (path) statuses.set(path, STATUS_CODES[code ?? ""] ?? "modified");
    index += moved ? 3 : 2;
  }
  return statuses;
}

const STATUS_CODES: Record<string, GitFileStatusCode> = {
  A: "added",
  D: "deleted",
  R: "renamed",
};
