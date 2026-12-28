import type {
  GitDiffHunk,
  GitFileStatus,
  GitFileStatusCode,
  GitStatusResponse,
} from "@opengeni/contracts";
import { GIT_UNTRACKED_CAPTURE_FRAME } from "../git-capture-reads";
import { ChannelAUnavailableError } from "./errors";
import { safeInt } from "./file-kinds";
import { NUL } from "./framing";

/** Git's -z metadata is byte-oriented. JavaScript's ordinary UTF-8 decode
 * replaces malformed bytes with U+FFFD; reissuing that replacement as a Git
 * pathspec would read a different path while claiming authority. Preserve only
 * byte-round-trippable UTF-8 and make every other path set unavailable. */
export function decodeGitMetadataUtf8(bytes: Buffer): string {
  const decoded = bytes.toString("utf8");
  if (!Buffer.from(decoded, "utf8").equals(bytes)) {
    throw new ChannelAUnavailableError(
      "Workspace Git paths are not valid UTF-8 and cannot be captured authoritatively.",
    );
  }
  return decoded;
}

export function addedLines(bytes: Buffer): GitDiffHunk["lines"] {
  if (bytes.length === 0) return [];
  const lines = bytes.toString("utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((text, index) => ({
    type: "add",
    oldNo: null,
    newNo: index + 1,
    text,
  }));
}

// ── git status --porcelain=v2 --branch -z parser ────────────────────────────
export function parsePorcelainV2(z: string): Omit<GitStatusResponse, "revision"> {
  const records = z.split(NUL);
  let head: string | null = null;
  let headOid: string | null = null;
  let upstream: string | null = null;
  let detached = false;
  let ahead = 0;
  let behind = 0;
  const files: GitFileStatus[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    if (rec === "") continue;
    if (rec.startsWith("# branch.oid ")) {
      const v = rec.slice("# branch.oid ".length);
      headOid = v === "(initial)" ? null : v;
    } else if (rec.startsWith("# branch.head ")) {
      const v = rec.slice("# branch.head ".length);
      if (v === "(detached)") {
        detached = true;
        head = null;
      } else head = v;
    } else if (rec.startsWith("# branch.upstream ")) {
      upstream = rec.slice("# branch.upstream ".length);
    } else if (rec.startsWith("# branch.ab ")) {
      const m = rec.slice("# branch.ab ".length).match(/\+(\d+)\s+-(\d+)/);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (rec.startsWith("1 ")) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const fields = rec.split(" ");
      const xy = fields[1] ?? "..";
      const path = fields.slice(8).join(" ");
      files.push(statusFromXY(xy, path, null));
    } else if (rec.startsWith("2 ")) {
      // 2 <XY> ... <Xscore> <path>\0<origPath>  — the origPath is the NEXT NUL rec
      const fields = rec.split(" ");
      const xy = fields[1] ?? "..";
      const path = fields.slice(9).join(" ");
      const oldPath = records[i + 1] ?? null;
      i++; // consume the origPath record
      files.push(statusFromXY(xy, path, oldPath));
    } else if (rec.startsWith("u ")) {
      const fields = rec.split(" ");
      const path = fields.slice(10).join(" ");
      files.push({
        path,
        oldPath: null,
        index: "conflicted",
        worktree: "conflicted",
        isConflicted: true,
      });
    } else if (rec.startsWith("? ")) {
      files.push({
        path: rec.slice(2),
        oldPath: null,
        index: null,
        worktree: "untracked",
        isConflicted: false,
      });
    } else if (rec.startsWith("! ")) {
      files.push({
        path: rec.slice(2),
        oldPath: null,
        index: null,
        worktree: "ignored",
        isConflicted: false,
      });
    }
  }
  return { isRepo: true, head, headOid, detached, upstream, ahead, behind, files };
}

function xyCode(c: string): GitFileStatusCode | null {
  switch (c) {
    case "A":
      return "added";
    case "M":
      return "modified";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "T":
      return "typechange";
    case "U":
      return "conflicted";
    case ".":
      return null;
    default:
      return null;
  }
}

function statusFromXY(xy: string, path: string, oldPath: string | null): GitFileStatus {
  const x = xy[0] ?? ".";
  const y = xy[1] ?? ".";
  return {
    path,
    oldPath,
    index: xyCode(x),
    worktree: xyCode(y),
    isConflicted: x === "U" || y === "U",
  };
}

// ── numstat -z parser (additions/deletions/binary + rename old\0new) ─────────
export type NumstatEntry = {
  additions: number;
  deletions: number;
  binary: boolean;
  oldPath: string | null;
  newPath: string;
};

export function parseNumstatZ(z: string): NumstatEntry[] {
  const fields = z.split(NUL);
  const out: NumstatEntry[] = [];
  let i = 0;
  while (i < fields.length) {
    const head = fields[i]!;
    if (head === "") {
      i++;
      continue;
    }
    // "<add>\t<del>\t<path>" OR for a rename "<add>\t<del>\t" then old\0new follow.
    const m = head.match(/^(\d+|-)\t(\d+|-)\t(.*)$/s);
    if (!m) {
      i++;
      continue;
    }
    const addStr = m[1]!;
    const delStr = m[2]!;
    const pathPart = m[3]!;
    const binary = addStr === "-" && delStr === "-";
    if (pathPart === "") {
      // rename: the next two NUL fields are old, new
      const oldPath = fields[i + 1] ?? null;
      const newPath = fields[i + 2] ?? "";
      out.push({
        additions: binary ? 0 : Number(addStr),
        deletions: binary ? 0 : Number(delStr),
        binary,
        oldPath,
        newPath,
      });
      i += 3;
    } else {
      out.push({
        additions: binary ? 0 : Number(addStr),
        deletions: binary ? 0 : Number(delStr),
        binary,
        oldPath: null,
        newPath: pathPart,
      });
      i++;
    }
  }
  return out;
}

export type CombinedUntrackedSnapshot = {
  target: string;
  kind: "F" | "L";
  sizeBytes: number;
  lineCount: number;
  sampled: Buffer;
};

function readNulFrameField(bytes: Buffer, cursor: number): { value: Buffer; cursor: number } {
  const end = bytes.indexOf(0, cursor);
  if (end < 0) {
    throw new ChannelAUnavailableError(
      "Workspace Git data is temporarily unavailable. Retry the operation.",
    );
  }
  return { value: bytes.subarray(cursor, end), cursor: end + 1 };
}

export function parseCombinedUntrackedSnapshots(bytes: Buffer): CombinedUntrackedSnapshot[] {
  const prefix = Buffer.from(`${GIT_UNTRACKED_CAPTURE_FRAME}${NUL}`);
  if (!bytes.subarray(0, prefix.byteLength).equals(prefix)) {
    throw new ChannelAUnavailableError(
      "Workspace Git data is temporarily unavailable. Retry the operation.",
    );
  }
  const snapshots: CombinedUntrackedSnapshot[] = [];
  let cursor = prefix.byteLength;
  while (cursor < bytes.byteLength) {
    const kindField = readNulFrameField(bytes, cursor);
    cursor = kindField.cursor;
    const kind = kindField.value.toString("ascii");
    if (kind === "E") {
      if (cursor !== bytes.byteLength) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      return snapshots;
    }
    if (kind !== "F" && kind !== "L") {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }
    const targetField = readNulFrameField(bytes, cursor);
    const sizeField = readNulFrameField(bytes, targetField.cursor);
    const lineCountField = readNulFrameField(bytes, sizeField.cursor);
    const bodyBytesField = readNulFrameField(bytes, lineCountField.cursor);
    cursor = bodyBytesField.cursor;
    const target = decodeGitMetadataUtf8(targetField.value);
    const sizeBytes = safeInt(sizeField.value.toString("ascii"));
    const lineCount = safeInt(lineCountField.value.toString("ascii"));
    const bodyBytes = safeInt(bodyBytesField.value.toString("ascii"));
    if (
      !target ||
      sizeBytes === null ||
      lineCount === null ||
      bodyBytes === null ||
      cursor + bodyBytes > bytes.byteLength
    ) {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }
    const sampled = bytes.subarray(cursor, cursor + bodyBytes);
    cursor += bodyBytes;
    snapshots.push({ target, kind, sizeBytes, lineCount, sampled });
  }
  throw new ChannelAUnavailableError(
    "Workspace Git data is temporarily unavailable. Retry the operation.",
  );
}

/** Split Git's ordinary multi-file patch at structural file headers. A hunk
 * payload cannot collide: content lines always begin with ` `, `+`, or `-`,
 * and only a line feed ends a line (a file may contain other separators).
 * With diff.submodule set, a submodule's text is not part of the file before
 * it, and is left out. */
export function splitUnifiedPatchFiles(patch: string): string[] {
  const starts: number[] = [];
  const pattern = /(?:^|\n)(?=diff --git |Submodule )/g;
  for (let match = pattern.exec(patch); match; match = pattern.exec(patch)) {
    starts.push(match.index + match[0].length);
    if (match[0] === "") pattern.lastIndex += 1;
  }
  return starts
    .map((start, index) => patch.slice(start, starts[index + 1] ?? patch.length))
    .filter((section) => section.startsWith("diff --git "));
}

// ── unified-diff parser -> GitDiffHunk[] (the Pierre-diff shape) ─────────────
export function parseUnifiedPatch(patch: string): {
  hunks: GitDiffHunk[];
  status: GitFileStatusCode;
} {
  const lines = patch.split("\n");
  const hunks: GitDiffHunk[] = [];
  let status: GitFileStatusCode = "modified";
  let current: GitDiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  for (const line of lines) {
    if (line.startsWith("new file mode")) status = "added";
    else if (line.startsWith("deleted file mode")) status = "deleted";
    else if (line.startsWith("rename from") || line.startsWith("rename to")) status = "renamed";
    if (line.startsWith("@@")) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
      if (m) {
        const oldStart = Number(m[1]);
        const oldLines = m[2] !== undefined ? Number(m[2]) : 1;
        const newStart = Number(m[3]);
        const newLines = m[4] !== undefined ? Number(m[4]) : 1;
        current = {
          oldStart,
          oldLines,
          newStart,
          newLines,
          header: (m[5] ?? "").trim(),
          lines: [],
        };
        hunks.push(current);
        oldNo = oldStart;
        newNo = newStart;
      }
      continue;
    }
    if (!current) continue;
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    const marker = line[0];
    const text = line.slice(1);
    if (marker === "+") {
      current.lines.push({ type: "add", oldNo: null, newNo, text });
      newNo++;
    } else if (marker === "-") {
      current.lines.push({ type: "del", oldNo, newNo: null, text });
      oldNo++;
    } else if (marker === " ") {
      current.lines.push({ type: "context", oldNo, newNo, text });
      oldNo++;
      newNo++;
    }
  }
  return { hunks, status };
}
