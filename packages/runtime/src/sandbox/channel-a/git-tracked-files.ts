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

/** The files of a patch that may lack some of the listed files, found by their
 * header. Expects Git's standard `a/` and `b/` prefixes. A file with changed
 * lines but no section in a complete patch is null: it must be read alone. */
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
  return input.stats.map((stat) => {
    const header = `diff --git ${gitQuotedPath(`a/${stat.oldPath ?? stat.newPath}`)} ${gitQuotedPath(`b/${stat.newPath}`)}`;
    const own = byHeader.get(header);
    const status = input.statuses.get(stat.newPath) ?? "modified";
    if (!own) {
      if (input.patchCut) return trackedFileDiff(stat, null, status);
      const hasLines = !stat.binary && stat.additions + stat.deletions > 0;
      return hasLines ? null : trackedFileDiff(stat, "", status);
    }
    const cut = input.patchCut && own.length === 1 && isHalfOfTypeChange(own[0]!, stat);
    const whole =
      !cut && own.every((section) => sectionWithinLimit(section, Infinity) !== null)
        ? own.join("")
        : null;
    return trackedFileDiff(
      stat,
      whole === null ? null : sectionWithinLimit(whole, input.maxBytesPerFile),
      status,
    );
  });
}

/** A type change is a deletion followed by an addition. The deletion alone
 * looks like a whole file, except that lines were also added. */
function isHalfOfTypeChange(section: string, stat: NumstatEntry): boolean {
  return stat.additions > 0 && parseUnifiedPatch(section).status === "deleted";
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
