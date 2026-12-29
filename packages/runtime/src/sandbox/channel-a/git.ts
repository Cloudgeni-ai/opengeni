import type {
  GitChangedPayload,
  GitCommit,
  GitDiffRequest,
  GitDiffResponse,
  GitFileDiff,
  GitFileStatusCode,
  GitLogRequest,
  GitLogResponse,
  GitShowRequest,
  GitShowResponse,
  GitStatusRequest,
  GitStatusResponse,
} from "@opengeni/contracts";
import {
  CAPTURE_STATUS_EXTRA_MAX_BYTES,
  captureStatusCommand,
  newPrivateGitIndexName,
  parseCaptureStatus,
  parsePrivateGitIndexClose,
  privateGitIndexCloseCommand,
  privateGitIndexEnvironment,
} from "../git-capture-reads";
import { TurnSandboxCommandCancelledError } from "../turn-tool-cancellation/types";
import { internalBashCommand, settleConcurrentReads } from "./commands";
import {
  ChannelANotFoundError,
  ChannelAUnavailableError,
  ChannelAUnsupportedError,
  ChannelAValidationError,
} from "./errors";
import { isImagePath, safeInt, sniffBinary } from "./file-kinds";
import {
  GIT_COMBINED_DIFF_MAX_BYTES,
  GIT_METADATA_MAX_BYTES,
  GIT_STATUS_REPO_FRAME,
  NUL,
  REPOSITORY_DISCOVERY_STATUS_PREFIX,
} from "./framing";
import {
  HOST_PRESSURE_PREFIX,
  HOST_PRESSURE_READ,
  parseHostPressure,
  untrackedSnapshotCommand,
} from "./git-captures";
import {
  type CombinedUntrackedSnapshot,
  type NumstatEntry,
  addedLines,
  decodeGitMetadataUtf8,
  parseCombinedUntrackedSnapshots,
  parseNumstatZ,
  parsePorcelainV2,
  splitUnifiedPatchFiles,
} from "./git-parsing";
import {
  type GitCaptureReadOptions,
  type GitCaptureStatusResult,
  type PrivateGitIndex,
  REPOSITORY_DISCOVERY_LIMIT,
  REPOSITORY_DISCOVERY_TRUNCATED_SENTINEL,
  type RepositoryDiscoveryResult,
} from "./git-types";
import { startGitReadLimits } from "./git-limits";
import {
  matchSectionsToFiles,
  parseNameStatusZ,
  sectionWithinLimit,
  sectionsAreInFileOrder,
  trackedFileDiff,
  wholeNulRecords,
} from "./git-tracked-files";
import { MAC_HOME_GUARD_DETECT } from "./mac-home";
import {
  GIT_STATUS_COMMAND,
  PORTABLE_DESCRIPTOR_FUNCTIONS,
  PORTABLE_REALPATH_EXISTING_FUNCTION,
  RS,
  US,
  shellQuote,
} from "./shell-functions";
import { ChannelATransfers } from "./transfers";
import { assertSafeRelPathOrRoot, dirnameAbs, stripDotSlash } from "./workspace-paths";

/** With limits, only a commit up to this size may still read each file alone. */
const LIMITED_PER_FILE_READS = 100;

/** Large Git captures fall back to individual files. Admit those reads lazily:
 * eager Promise construction dispatches one physical command per file before
 * any cancellation or failure can be observed. Preserve every file and its
 * ordering, but join dispatched reads and stop admitting work after failure. */
async function readGitFiles<T, R>(
  files: readonly T[],
  read: (file: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(files.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < files.length) {
      const index = next++;
      try {
        results[index] = await read(files[index]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await settleConcurrentReads(Array.from({ length: Math.min(4, files.length) }, worker));
  return results;
}

/**
 * Quoting keeps a ref out of the shell, but Git still reads a value that starts
 * with `-` as an option. No Git ref or revision starts that way.
 */
function assertGitRevision(ref: string): void {
  if (ref.startsWith("-")) throw new ChannelAValidationError("a Git ref cannot start with '-'");
}

/** Git's built-in empty tree, in each object format. */
const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const EMPTY_TREE_SHA256 = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";

/** Reads the state of the workspace's repositories. @internal */
export class ChannelAGit extends ChannelATransfers {
  /** Bind untracked regular-file descriptors to their repository root and lstat
   * identity before producing bytes. The final producer reads an already-open
   * descriptor rather than reopening the path, so a check→read symlink swap
   * cannot disclose a target outside the repository (or substitute another
   * in-repository inode). */
  private confinedUntrackedRegularFileCommand(target: string, body: string): string {
    const fileArg = target.startsWith("./") ? target : `./${target}`;
    return [
      PORTABLE_REALPATH_EXISTING_FUNCTION,
      PORTABLE_DESCRIPTOR_FUNCTIONS,
      `file=${shellQuote(fileArg)}`,
      'exec 3<"$file" || exit 66',
      'exec 4<"$file" || exit 66',
      'exec 5<"$file" || exit 66',
      "root=$(pwd -P) || exit 66",
      'target=$(opengeni_realpath_existing "$file") || exit 66',
      'case "$target" in "$root"|"${root%/}/"*) ;; *) exit 67 ;; esac',
      'test ! -L "$file" && test -f "$file" || exit 66',
      "opened3_identity=$(opengeni_fd_identity 3) || exit 66",
      "opened4_identity=$(opengeni_fd_identity 4) || exit 66",
      "opened5_identity=$(opengeni_fd_identity 5) || exit 66",
      'path_identity=$(opengeni_path_identity "$target") || exit 66',
      'test "$opened3_identity" = "$opened4_identity" || exit 66',
      'test "$opened3_identity" = "$opened5_identity" || exit 66',
      'test "$opened3_identity" = "$path_identity" || exit 66',
      body,
    ].join("; ");
  }

  /** The capture read's private index steers the read's diffs. */
  private gitReadCommand(command: string, options: GitCaptureReadOptions | undefined): string {
    const index = options?.privateIndex;
    if (!index) return command;
    if (!this.privateIndexes.has(index)) {
      throw new ChannelAValidationError("unknown private Git index");
    }
    return `${privateGitIndexEnvironment(index.location)}; ${command}`;
  }

  /**
   * The capture's status of one repository, in one provider operation. When
   * another Git process holds the repository's index lock, status could not
   * save its refresh and every diff would refresh the whole repository again,
   * so status then refreshes a private copy of the index that the diffs reuse
   * (the user's index and lock are never written); the caller must
   * {@link closePrivateGitIndex} a returned `privateIndex` on every path.
   * Without a lock, status reads and refreshes the user's index as
   * {@link gitStatus} does. Also returns Git's content-free status timings.
   */
  async gitCaptureStatus(path: string): Promise<GitCaptureStatusResult> {
    const repo = assertSafeRelPathOrRoot(path, this.workspaceRoot);
    if (this.signal?.aborted) throw new TurnSandboxCommandCancelledError(this.signal.reason);
    // The name is chosen here, so a transport retry reuses the same directory
    // and anything the operation may have left can be removed by name.
    const name = newPrivateGitIndexName();
    let parsed: ReturnType<typeof parseCaptureStatus> = null;
    try {
      const read = await this.readConfinedCommandBytes(
        repo,
        captureStatusCommand(name, GIT_STATUS_COMMAND),
        GIT_METADATA_MAX_BYTES + CAPTURE_STATUS_EXTRA_MAX_BYTES,
      );
      parsed = read.truncated ? null : parseCaptureStatus(read.bytes, name);
      // Status itself keeps the same limit as gitStatus.
      if (read.truncated || (parsed && parsed.status.byteLength > GIT_METADATA_MAX_BYTES)) {
        throw new ChannelAUnavailableError(
          "Workspace Git metadata exceeded the safe capture limit. Retry with a narrower path.",
        );
      }
      if (!parsed) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      const status = this.parseGitStatusBytes(parsed.status);
      if (typeof parsed.index === "string") {
        // A copy Git used that cannot be named here is removed by name.
        if (parsed.unnamed) await this.discardPrivateGitIndex(repo, name);
        return { status, privateIndex: null, index: parsed.index, report: parsed.report };
      }
      const privateIndex: PrivateGitIndex = Object.freeze({
        location: Object.freeze({ ...parsed.index }),
      });
      this.privateIndexes.set(privateIndex, repo);
      return { status, privateIndex, index: "private", report: parsed.report };
    } catch (error) {
      await this.discardPrivateGitIndex(repo, name);
      throw error;
    }
  }

  /** Best-effort removal of whatever a failed read may have left under its
   * name. Never throws. */
  private async discardPrivateGitIndex(repo: string, name: string): Promise<void> {
    try {
      await this.runInConfinedDirectory(repo, {
        cmd: privateGitIndexCloseCommand(name, null),
        maxOutputTokens: 1_024,
      });
    } catch {
      // Nothing more can be done without a reachable sandbox.
    }
  }

  /** Remove a private index. Runs even after the read was cancelled: cleanup
   * is not new work. Returns whether removal was confirmed. */
  async closePrivateGitIndex(index: PrivateGitIndex): Promise<boolean> {
    const repo = this.privateIndexes.get(index);
    if (repo === undefined) {
      throw new ChannelAValidationError("unknown private Git index");
    }
    this.privateIndexes.delete(index);
    const result = await this.runInConfinedDirectory(repo, {
      cmd: privateGitIndexCloseCommand(index.location.name, index.location.identity),
      maxOutputTokens: 1_024,
    });
    return result.exitCode === 0 && parsePrivateGitIndexClose(result.stdout);
  }

  async gitStatus(req: GitStatusRequest): Promise<GitStatusResponse> {
    const repo = assertSafeRelPathOrRoot(req.path, this.workspaceRoot);
    const status = await this.readConfinedCommandBytes(
      repo,
      GIT_STATUS_COMMAND,
      GIT_METADATA_MAX_BYTES,
    );
    if (status.truncated) {
      throw new ChannelAUnavailableError(
        "Workspace Git metadata exceeded the safe capture limit. Retry with a narrower path.",
      );
    }
    return this.parseGitStatusBytes(status.bytes);
  }

  private parseGitStatusBytes(bytes: Buffer): GitStatusResponse {
    const repoFrame = Buffer.from(`${GIT_STATUS_REPO_FRAME}${NUL}`);
    const notRepoFrame = Buffer.from(`${GIT_STATUS_REPO_FRAME}not-repo${NUL}`);
    if (bytes.equals(notRepoFrame)) {
      return {
        isRepo: false,
        head: null,
        headOid: null,
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        files: [],
        revision: this.revision,
      };
    }
    if (!bytes.subarray(0, repoFrame.byteLength).equals(repoFrame)) {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }
    return {
      ...parsePorcelainV2(decodeGitMetadataUtf8(bytes.subarray(repoFrame.byteLength))),
      revision: this.revision,
    };
  }

  /** `filesTruncated` is only set for a read with limits. */
  async gitDiff(
    req: GitDiffRequest,
    options?: GitCaptureReadOptions,
  ): Promise<GitDiffResponse & { filesTruncated?: true }> {
    if (req.fromRef) assertGitRevision(req.fromRef);
    if (req.toRef) assertGitRevision(req.toRef);
    const repo = assertSafeRelPathOrRoot(req.path, this.workspaceRoot);
    // Validate a private index once before starting any provider operation.
    const scoped = (command: string) => this.gitReadCommand(command, options);
    scoped(":");
    const ctx = req.contextLines;
    // Selector precedence: refs > staged > worktree.
    let range = "";
    let rangeSetup = "";
    if (req.fromRef && req.mergeBase) {
      // Resolve the merge base in the same provider operation as the diff. A
      // missing ref or unrelated history fails the read, like any bad ref.
      const tip = req.toRef ? shellQuote(req.toRef) : "HEAD";
      rangeSetup = `opengeni_git_base="$(git merge-base ${shellQuote(req.fromRef)} ${tip})" || exit 128; `;
      range = req.toRef ? `"$opengeni_git_base" ${tip}` : '"$opengeni_git_base"';
    } else if (req.fromRef && req.toRef)
      range = `${shellQuote(req.fromRef)} ${shellQuote(req.toRef)}`;
    else if (req.fromRef) {
      if (req.fromRef === "HEAD") {
        // An unborn repository has no HEAD tree. `--cached` compares its index
        // to Git's empty tree and preserves staged additions. Resolve this in
        // the same provider operation as the diff instead of paying a dedicated
        // Modal round trip merely to probe HEAD.
        rangeSetup =
          "if git rev-parse --verify --quiet HEAD >/dev/null; then opengeni_git_range=HEAD; else opengeni_git_range=--cached; fi; ";
        range = '"$opengeni_git_range"';
      } else {
        range = shellQuote(req.fromRef);
      }
    } else if (req.staged) range = "--cached";
    const pathspec = req.pathspec.length ? ` -- ${req.pathspec.map(shellQuote).join(" ")}` : "";
    // The diffs below always end their revisions with "--", so a ref is never
    // read as a file path.
    const gitCommand = (command: string) => scoped(`${rangeSetup}${command}`);

    const limits = options?.limits;
    const bounded = limits && { limits };
    // Sections are found by their header, so its prefixes must not depend on
    // the repository's configuration.
    const prefixes = limits ? " --src-prefix=a/ --dst-prefix=b/" : "";

    // Capture tracked metadata, the complete ordinary patch, and all untracked
    // after-images concurrently. A normal review now completes in one provider
    // round; oversized captures retain the exact per-file fallback below.
    const [numstat, combinedPatch, combinedUntracked] = await settleConcurrentReads([
      this.readConfinedCommandBytes(
        repo,
        gitCommand(
          `git -c core.quotePath=false diff --no-color -z --numstat ${range}${pathspec || " --"}`,
        ),
        GIT_METADATA_MAX_BYTES,
        bounded,
      ),
      this.readConfinedCommandBytes(
        repo,
        gitCommand(
          `git -c core.quotePath=false diff --no-color${prefixes} -U${ctx} ${range}${pathspec || " --"}`,
        ),
        GIT_COMBINED_DIFF_MAX_BYTES,
        limits && { limits, sectionBytes: req.maxBytesPerFile },
      ),
      req.includeUntracked
        ? this.readConfinedCommandBytes(
            repo,
            scoped(
              untrackedSnapshotCommand(pathspec, req.maxBytesPerFile, this.untrackedSnapshotReader),
            ),
            GIT_COMBINED_DIFF_MAX_BYTES,
          )
        : Promise.resolve(null),
    ]);
    if (numstat.truncated && !limits) {
      throw new ChannelAUnavailableError(
        "Workspace Git metadata exceeded the safe capture limit. Retry with a narrower path.",
      );
    }
    const stats = parseNumstatZ(
      decodeGitMetadataUtf8(numstat.truncated ? wholeNulRecords(numstat.bytes) : numstat.bytes),
      // A rename cut between its two paths has no new path.
    ).filter((stat) => stat.newPath !== "");

    const readTrackedFile = async (stat: NumstatEntry): Promise<GitFileDiff> => {
      if (stat.binary) return trackedFileDiff(stat, "");
      const patch = await this.readConfinedCommandBytes(
        repo,
        gitCommand(
          `git -c core.quotePath=false diff --no-color -U${ctx} ${range} -- ${shellQuote(stat.newPath)}`.trim(),
        ),
        req.maxBytesPerFile,
        bounded,
      );
      return trackedFileDiff(stat, patch.truncated ? null : patch.bytes.toString("utf8"));
    };

    const readTrackedFiles = async (): Promise<GitFileDiff[]> => {
      const sections =
        combinedPatch.truncated && !limits
          ? null
          : splitUnifiedPatchFiles(combinedPatch.bytes.toString("utf8"));
      if (combinedPatch.partialEnd) sections?.pop();
      const cut = combinedPatch.truncated || numstat.truncated;
      const paired =
        sections &&
        !cut &&
        (limits ? sectionsAreInFileOrder(stats, sections) : sections.length === stats.length);
      if (paired) {
        return stats.map((stat, index) =>
          trackedFileDiff(stat, sectionWithinLimit(sections[index] ?? "", req.maxBytesPerFile)),
        );
      }
      const readEach =
        !cut && sections?.length !== stats.length && stats.length <= LIMITED_PER_FILE_READS;
      if (!limits || !sections || readEach) {
        return await readGitFiles(stats, readTrackedFile);
      }
      const matched = matchSectionsToFiles({
        stats,
        sections,
        patchCut: combinedPatch.truncated,
        statuses: combinedPatch.truncated ? await readStatuses() : new Map(),
        maxBytesPerFile: req.maxBytesPerFile,
      });
      const alone = stats.filter((_, index) => matched[index] === null);
      const read = (await readGitFiles(alone, readTrackedFile)).values();
      return matched.map((file) => file ?? read.next().value!);
    };

    /** How each file changed, for those whose patch was not read. */
    const readStatuses = async (): Promise<Map<string, GitFileStatusCode>> => {
      try {
        const listing = await this.readConfinedCommandBytes(
          repo,
          gitCommand(
            `git -c core.quotePath=false diff --no-color -z --name-status ${range}${pathspec || " --"}`,
          ),
          GIT_METADATA_MAX_BYTES,
          bounded && { ...bounded, step: "status" },
        );
        return parseNameStatusZ(decodeGitMetadataUtf8(wholeNulRecords(listing.bytes)));
      } catch (error) {
        // Without it the files are still listed, as modified.
        if (error instanceof ChannelAUnavailableError) return new Map();
        throw error;
      }
    };
    const trackedFilesPromise = readTrackedFiles();

    const shapeUntrackedSnapshot = (snapshot: CombinedUntrackedSnapshot): GitFileDiff => {
      let { sampled, sizeBytes, lineCount } = snapshot;
      if (snapshot.kind === "L") {
        if (sizeBytes !== sampled.length) {
          throw new ChannelAUnavailableError(
            "Workspace Git data changed during capture. Retry the operation.",
          );
        }
        lineCount = addedLines(sampled).length;
      } else {
        const expectedSampleSize =
          sizeBytes > req.maxBytesPerFile ? Math.min(sizeBytes, 8_192) : sizeBytes;
        if (sampled.length !== expectedSampleSize) {
          throw new ChannelAUnavailableError(
            "Workspace Git data changed during capture. Retry the operation.",
          );
        }
      }
      const truncated = sizeBytes > req.maxBytesPerFile || sampled.length > req.maxBytesPerFile;
      const bytes = truncated ? sampled.subarray(0, req.maxBytesPerFile) : sampled;
      const isBinary = sniffBinary(bytes);
      const hunkLines = !isBinary && !truncated ? addedLines(bytes) : [];
      return {
        path: snapshot.target,
        oldPath: null,
        status: "untracked",
        isBinary,
        isImage: isImagePath(snapshot.target),
        additions: isBinary ? 0 : lineCount,
        deletions: 0,
        hunks:
          hunkLines.length > 0
            ? [
                {
                  oldStart: 0,
                  oldLines: 0,
                  newStart: 1,
                  newLines: hunkLines.length,
                  header: `@@ -0,0 +1,${hunkLines.length} @@`,
                  lines: hunkLines,
                },
              ]
            : [],
        truncated,
      };
    };

    const readUntrackedFile = async (target: string): Promise<GitFileDiff> => {
      const fileArg = target.startsWith("./") ? target : `./${target}`;
      const regularBody = [
        "size=$(opengeni_fd_size 3) || exit 66",
        "line_count=$(wc -l <&3) || exit 66",
        'if [ "$size" -gt 0 ]; then last_byte=$(tail -c 1 <&4 | od -An -tu1 | tr -d " \\n") || exit 66; if [ "$last_byte" != "10" ]; then line_count=$((line_count + 1)); fi; fi',
        `capture_bytes="$size"; if [ "$size" -gt ${req.maxBytesPerFile} ]; then capture_bytes=8192; if [ "$size" -lt "$capture_bytes" ]; then capture_bytes="$size"; fi; fi`,
        'printf "F\\0%s\\0%s\\0" "$size" "$line_count"',
        'head -c "$capture_bytes" <&5',
      ].join("; ");
      const captured = await this.readConfinedCommandBytes(
        repo,
        [
          `file=${shellQuote(fileArg)}`,
          'if [ -L "$file" ]; then printf "L\\0"; readlink -n "$file" || exit 66',
          `elif [ -f "$file" ]; then ${this.confinedUntrackedRegularFileCommand(target, regularBody)}`,
          "else exit 66",
          "fi",
        ].join("; "),
        Math.max(req.maxBytesPerFile, 8_192) + 128,
      );
      if (captured.truncated || captured.bytes[1] !== 0) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      if (captured.bytes[0] === 0x4c) {
        const sampled = captured.bytes.subarray(2);
        return shapeUntrackedSnapshot({
          target,
          kind: "L",
          sizeBytes: sampled.length,
          lineCount: 0,
          sampled,
        });
      }
      if (captured.bytes[0] !== 0x46) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      const sizeEnd = captured.bytes.indexOf(0, 2);
      const lineCountEnd = captured.bytes.indexOf(0, sizeEnd + 1);
      const sizeBytes = safeInt(
        sizeEnd > 2 ? captured.bytes.toString("ascii", 2, sizeEnd) : undefined,
      );
      const lineCount = safeInt(
        lineCountEnd > sizeEnd + 1
          ? captured.bytes.toString("ascii", sizeEnd + 1, lineCountEnd)
          : undefined,
      );
      if (sizeBytes === null || lineCount === null) {
        throw new ChannelAUnavailableError(
          "Workspace Git data is temporarily unavailable. Retry the operation.",
        );
      }
      return shapeUntrackedSnapshot({
        target,
        kind: "F",
        sizeBytes,
        lineCount,
        sampled: captured.bytes.subarray(lineCountEnd + 1),
      });
    };

    let untrackedFilesPromise: Promise<GitFileDiff[]> = Promise.resolve([]);
    if (combinedUntracked) {
      if (!combinedUntracked.truncated) {
        untrackedFilesPromise = Promise.resolve(
          parseCombinedUntrackedSnapshots(combinedUntracked.bytes).map(shapeUntrackedSnapshot),
        );
      } else {
        untrackedFilesPromise = (async () => {
          const listing = await this.readConfinedCommandBytes(
            repo,
            scoped(
              `git -c core.quotePath=false ls-files --others --exclude-standard -z${pathspec}`,
            ),
            GIT_METADATA_MAX_BYTES,
          );
          if (listing.truncated) {
            throw new ChannelAUnavailableError(
              "Workspace Git metadata exceeded the safe capture limit. Retry with a narrower path.",
            );
          }
          return readGitFiles(
            decodeGitMetadataUtf8(listing.bytes).split(NUL).filter(Boolean),
            readUntrackedFile,
          );
        })();
      }
    }

    const [files, untrackedFiles] = await settleConcurrentReads([
      trackedFilesPromise,
      untrackedFilesPromise,
    ]);
    files.push(...untrackedFiles);
    return {
      files,
      revision: this.revision,
      ...(numstat.truncated ? { filesTruncated: true as const } : {}),
    };
  }

  async gitLog(req: GitLogRequest): Promise<GitLogResponse> {
    assertGitRevision(req.ref);
    const repo = assertSafeRelPathOrRoot(req.path, this.workspaceRoot);
    const fmt = `%H${US}%h${US}%P${US}%an${US}%ae${US}%at${US}%cn${US}%ce${US}%ct${US}%s${US}%b${RS}`;
    const pathspec = req.pathspec.length ? ` -- ${req.pathspec.map(shellQuote).join(" ")}` : "";
    const { stdout, exitCode } = await this.runInConfinedDirectory(repo, {
      cmd: `git log --format=${shellQuote(fmt)} -n${req.maxCount + 1} --skip=${req.skip} ${shellQuote(req.ref)}${pathspec || " --"}`,
    });
    if (exitCode !== null && exitCode !== 0) {
      return { commits: [], hasMore: false };
    }
    const records = stdout
      .split(RS)
      .map((r) => r.replace(/^\n/, ""))
      .filter((r) => r.trim().length > 0);
    const commits: GitCommit[] = [];
    for (const rec of records.slice(0, req.maxCount)) {
      const f = rec.split(US);
      if (f.length < 11) continue;
      commits.push({
        sha: f[0]!,
        shortSha: f[1]!,
        parents: (f[2] ?? "").trim() ? f[2]!.trim().split(" ") : [],
        author: { name: f[3]!, email: f[4]!, timestamp: safeInt(f[5]) ?? 0 },
        committer: { name: f[6]!, email: f[7]!, timestamp: safeInt(f[8]) ?? 0 },
        subject: f[9]!,
        body: f.slice(10).join(US),
        refs: [],
      });
    }
    return { commits, hasMore: records.length > req.maxCount };
  }

  async gitShow(req: GitShowRequest, options?: { timeLimitMs?: number }): Promise<GitShowResponse> {
    assertGitRevision(req.ref);
    const repo = assertSafeRelPathOrRoot(req.path, this.workspaceRoot);
    if (req.filePath) {
      // Raw blob mode: ref:filePath -> bytes.
      const { stdout, exitCode } = await this.runInConfinedDirectory(repo, {
        cmd: `git cat-file blob ${shellQuote(`${req.ref}:${req.filePath}`)} 2>/dev/null | base64`,
      });
      if (exitCode !== null && exitCode !== 0 && stdout.trim() === "") {
        throw new ChannelANotFoundError(`blob not found: ${req.ref}:${req.filePath}`);
      }
      const bytes = Buffer.from(stdout.replace(/\n/g, ""), "base64");
      const truncated = bytes.byteLength > req.maxBytesPerFile;
      const clamped = truncated ? bytes.subarray(0, req.maxBytesPerFile) : bytes;
      const isBinary = sniffBinary(clamped);
      const encoding = req.encoding === "base64" || isBinary ? "base64" : "utf8";
      return {
        commit: null,
        files: [],
        blob: {
          content: encoding === "base64" ? clamped.toString("base64") : clamped.toString("utf8"),
          encoding,
          sizeBytes: clamped.byteLength,
          truncated,
        },
        revision: this.revision,
      };
    }
    // Commit mode: metadata + diff vs first parent. A commit can touch any
    // number of files, so the whole read shares one time limit and shows what
    // fits; a caller that left stops it. Looking up the commit itself reads one
    // object, so it stays a plain command.
    const limits = startGitReadLimits(options?.timeLimitMs);
    const log = await this.gitLog({
      path: req.path,
      ref: req.ref,
      maxCount: 1,
      skip: 0,
      pathspec: [],
    });
    const commit = log.commits[0] ?? null;
    // Without a loaded commit the ref is bad, and the diff below reports it.
    // A first commit is pinned by its sha: if the ref moved meanwhile, the
    // diff from the empty tree would list a later commit's whole repository.
    const range =
      commit && commit.parents.length === 0
        ? { fromRef: await this.firstCommitBase(repo, commit.sha), toRef: commit.sha }
        : { fromRef: `${req.ref}^`, toRef: req.ref };
    const diff = await this.gitDiff(
      {
        path: req.path,
        staged: false,
        includeUntracked: false,
        ...range,
        mergeBase: false,
        pathspec: [],
        contextLines: 3,
        maxBytesPerFile: req.maxBytesPerFile,
      },
      { limits },
    );
    return {
      commit,
      files: diff.files,
      ...(diff.filesTruncated ? { filesTruncated: true } : {}),
      blob: null,
      revision: this.revision,
    };
  }

  /**
   * What a commit without a parent is compared with: Git's empty tree, so all
   * its files show as added. The oldest commit of a shallow clone also looks
   * parentless to `git log`, but its stored header still names the parent.
   * Showing the whole repository as added by that commit would be wrong.
   */
  private async firstCommitBase(repo: string, sha: string): Promise<string> {
    const { stdout, exitCode } = await this.runInConfinedDirectory(repo, {
      // LC_ALL=C: BSD sed refuses header bytes that are not valid UTF-8.
      cmd: `git cat-file commit ${shellQuote(sha)} | LC_ALL=C sed -n -e '/^$/q' -e '/^tree /p' -e '/^parent /p'`,
    });
    const header = stdout.split("\n");
    // The pipe hides a failed `git cat-file`; every commit has a tree line.
    if ((exitCode !== null && exitCode !== 0) || !header.some((line) => line.startsWith("tree "))) {
      throw new ChannelAUnavailableError(
        "Workspace Git data is temporarily unavailable. Retry the operation.",
      );
    }
    if (header.some((line) => line.startsWith("parent "))) {
      throw new ChannelAUnsupportedError(
        "This commit's changes can't be shown because the clone doesn't include its parent commit. Fetch more history, for example with git fetch --unshallow, and try again.",
      );
    }
    return sha.length === 64 ? EMPTY_TREE_SHA256 : EMPTY_TREE_SHA1;
  }

  /**
   * Detect repo roots within every supported workspace layout.
   *
   * The platform normally seeds repositories at
   * `repos/<encoded-host>/<owner>/<repo>`, while explicit mount paths and
   * connected-machine layouts can be deeper. Do not reintroduce a fixed
   * maxdepth here. Traversal is
   * bounded instead by pruning known machine/build residue, a wall-clock
   * timeout, and a result limit. `.git` may be either a directory (ordinary
   * clone/submodule) or a file (linked worktree).
   *
   * Callers that persist an authoritative snapshot must use this detailed
   * result and surface an incomplete discovery. The compact `detectRepos()`
   * wrapper remains for capability negotiation, where the best available list
   * is preferable to failing the whole capabilities document.
   */
  async detectReposDetailed(options?: {
    /** Also report box load when discovery starts (content-free numbers). */
    hostPressure?: boolean;
  }): Promise<RepositoryDiscoveryResult> {
    const withPressure = options?.hostPressure === true;
    try {
      const discovery = [
        "find . -xdev",
        "\\( -name .git \\( -type d -o -type f \\) -print -prune \\)",
        "-o \\( -type d \\( -name node_modules -o -name .cache -o -name .local",
        "-o -name dist -o -name build -o -name target -o -name .venv",
        "-o -name __pycache__ -o -name .next \\) -prune \\)",
        // From a Mac's home folder, never enter the privacy-guarded folders
        // (see MAC_HOME_PRIVACY_GUARDED_DIRS).
        '${mac_home_prune[@]+"${mac_home_prune[@]}"}',
        "2>/dev/null",
      ].join(" ");
      // The status trailer is necessary for providers whose only structural
      // surface is `execCommand`: that fallback has stdout but no numeric exit
      // code. Without the trailer a timed-out discovery could look like a
      // successful authoritative zero-repo result.
      //
      // Do not use GNU `timeout` here. Connected Machines include macOS, whose
      // stock userland does not provide it. The watchdog kills `find` directly
      // after the wall-clock budget and records whether that kill won the race.
      // Its stdio is detached so cancelling a fast discovery cannot leave the
      // watchdog's `sleep` holding the provider output pipe open.
      const command = [
        ...(withPressure ? [HOST_PRESSURE_READ] : []),
        'results_file=$(mktemp "${TMPDIR:-/tmp}/opengeni-repository-discovery.XXXXXX") || exit 70',
        'timeout_file="${results_file}.timed-out"',
        "discovery_pid=",
        "watchdog_pid=",
        'cleanup() { if [ -n "$discovery_pid" ]; then kill "$discovery_pid" 2>/dev/null || true; fi; if [ -n "$watchdog_pid" ]; then kill "$watchdog_pid" 2>/dev/null || true; fi; rm -f "$results_file" "$timeout_file"; }',
        "abort() { trap - EXIT; cleanup; exit 143; }",
        "trap cleanup EXIT",
        "trap abort HUP INT TERM",
        MAC_HOME_GUARD_DETECT,
        "mac_home_prune=()",
        // `find` primaries (from `.`) that prune each skipped folder.
        'for mac_home_dir in ${mac_home_skip[@]+"${mac_home_skip[@]}"}; do mac_home_prune+=(-o -path "./$mac_home_dir" -prune); done',
        `${discovery} > "$results_file" &`,
        "discovery_pid=$!",
        // The watchdog must not inherit this shell's traps: stopped before it
        // resets them, it would run `cleanup` and delete the results.
        "trap - EXIT HUP INT TERM",
        '(sleeper_pid=; stop_watchdog() { if [ -n "$sleeper_pid" ]; then kill "$sleeper_pid" 2>/dev/null || true; wait "$sleeper_pid" 2>/dev/null || true; fi; exit 0; }; trap stop_watchdog HUP INT TERM; sleep 15 & sleeper_pid=$!; wait "$sleeper_pid"; sleeper_pid=; if kill -TERM "$discovery_pid" 2>/dev/null; then : > "$timeout_file"; fi) </dev/null >/dev/null 2>&1 &',
        "watchdog_pid=$!",
        "trap cleanup EXIT",
        "trap abort HUP INT TERM",
        'wait "$discovery_pid"',
        "status=$?",
        "discovery_pid=",
        'kill "$watchdog_pid" 2>/dev/null || true',
        'wait "$watchdog_pid" 2>/dev/null || true',
        "watchdog_pid=",
        'if [ "$status" -ne 0 ] && [ -f "$timeout_file" ]; then status=124; fi',
        `if [ "$status" -eq 0 ]; then awk 'NR <= ${REPOSITORY_DISCOVERY_LIMIT} { print } NR == ${
          REPOSITORY_DISCOVERY_LIMIT + 1
        } { print "${REPOSITORY_DISCOVERY_TRUNCATED_SENTINEL}" }' "$results_file"; fi`,
        ...(withPressure ? [`printf '\\n${HOST_PRESSURE_PREFIX}%s\\n' "$host_pressure"`] : []),
        `printf '\\n${REPOSITORY_DISCOVERY_STATUS_PREFIX}%s\\n' "$status"`,
        'exit "$status"',
      ].join("\n");
      const { stdout, exitCode } = await this.runReadOnly({
        cmd: internalBashCommand(command),
        workdir: this.providerWorkspaceRoot(),
        yieldTimeMs: 20_000,
        // At most 256 Unix paths (PATH_MAX each) plus the status trailer. This
        // prevents a provider's ordinary output cap from dropping the trailer
        // and making a partial list look complete.
        maxOutputTokens: 300_000,
      });
      const statusLine = stdout
        .split("\n")
        .find((line) => line.startsWith(REPOSITORY_DISCOVERY_STATUS_PREFIX));
      const embeddedStatus = statusLine
        ? Number.parseInt(statusLine.slice(REPOSITORY_DISCOVERY_STATUS_PREFIX.length), 10)
        : null;
      // The command always prints this trailer after discovery settles. Missing
      // means provider-side output truncation or an outer-shell failure, neither
      // of which is authoritative discovery even if exec reports exit 0.
      const status =
        Number.isInteger(embeddedStatus) && embeddedStatus === exitCode ? embeddedStatus : null;
      const pressureLine = withPressure
        ? stdout.split("\n").find((line) => line.startsWith(HOST_PRESSURE_PREFIX))
        : undefined;
      const hostPressure = withPressure
        ? {
            hostPressure: pressureLine
              ? parseHostPressure(pressureLine.slice(HOST_PRESSURE_PREFIX.length))
              : null,
          }
        : {};
      if (status === 124) {
        return { repos: [], complete: false, degradedReason: "command_timed_out", ...hostPressure };
      }
      if (status !== 0) {
        return { repos: [], complete: false, degradedReason: "command_failed", ...hostPressure };
      }
      const lines = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(
          (line) =>
            Boolean(line) &&
            !line.startsWith(REPOSITORY_DISCOVERY_STATUS_PREFIX) &&
            !(withPressure && line.startsWith(HOST_PRESSURE_PREFIX)),
        );
      const truncated = lines.includes(REPOSITORY_DISCOVERY_TRUNCATED_SENTINEL);
      const repos = [
        ...new Set(
          lines
            .filter((line) => line !== REPOSITORY_DISCOVERY_TRUNCATED_SENTINEL)
            .map((gitMarker) => dirnameAbs(stripDotSlash(gitMarker, "")) || ""),
        ),
      ].sort();
      return {
        repos,
        complete: !truncated,
        degradedReason: truncated ? "result_limit_exceeded" : null,
        ...hostPressure,
      };
    } catch {
      return {
        repos: [],
        complete: false,
        degradedReason: "command_failed",
        ...(withPressure ? { hostPressure: null } : {}),
      };
    }
  }

  /** Detect repo roots within the workspace (for the Git.repos capability). */
  async detectRepos(): Promise<string[]> {
    return (await this.detectReposDetailed()).repos;
  }

  protected repoWorkdir(rel: string): string | undefined {
    const safe = assertSafeRelPathOrRoot(rel, this.workspaceRoot);
    const joined = this.joinRoot(safe);
    return joined === "." ? this.workspaceRoot || undefined : joined;
  }

  /** Re-probe git after a mutation and emit git.changed (best-effort, used by the
   *  worker agent-turn side after FS-mutating tools). */
  async emitGitChanged(repoPath: string, reason: GitChangedPayload["reason"]): Promise<void> {
    try {
      const status = await this.gitStatus({ path: repoPath });
      const payload: GitChangedPayload = {
        head: status.head,
        dirty: status.files.length > 0,
        ahead: status.ahead,
        behind: status.behind,
        changedFileCount: status.files.length,
        reason,
        revision: this.revision,
        leaseEpoch: this.leaseEpoch,
      };
      await this.emitEvents([{ type: "git.changed", payload }]);
    } catch {
      // non-repo / git absent — no notification.
    }
  }
}
