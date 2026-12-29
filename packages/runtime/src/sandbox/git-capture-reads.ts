// Helpers for the review capture's Git reads that run inside the sandbox.
//
// Two jobs, both done by one runtime interpreter process instead of a shell
// loop that starts programs per file:
//   • reading every untracked file into the length-delimited untracked frame,
//   • the capture's status of one repository: when another Git process holds
//     the index lock, a private copy of the index that status refreshes once
//     and every diff reuses, without touching the user's index or its lock,
//     and content-free Git timings for the status.
//
// Interpreter lookup matches gitCommandCapture: a fixed system PATH, never a
// task-owned PATH entry, and `-I -S` so no startup hooks or task modules load.
// When the interpreter is missing or too old the callers keep the portable
// shell path, which produces the same output.

export const GIT_UNTRACKED_CAPTURE_FRAME = "__OPENGENI_GIT_UNTRACKED_V1__";

/** The reader exits with this before writing anything when it cannot run
 * here, so the caller can fall back to the portable shell reader. */
export const CAPTURE_READER_UNSUPPORTED_EXIT = 75;

export const CAPTURE_PYTHON_LOOKUP =
  "PATH=/usr/bin:/bin:/usr/local/bin:/run/current-system/sw/bin command -v python3 2>/dev/null";

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Reads the NUL-terminated `git ls-files --others` listing in argv[1] and
 * writes the untracked frame to stdout, byte for byte what the shell loop
 * writes for the same tree:
 *   FRAME\0 then per entry  kind\0 path\0 size\0 lines\0 bodyBytes\0 body
 *   and finally E\0.
 * Symlinks report only their link text. Regular files are opened without
 * following links, through directory descriptors walked from the repository
 * root (no component may be a symlink), and the open descriptor must be the
 * inode that was checked, so a swap cannot disclose a file outside the
 * repository. Exit codes match the shell loop: 66 unreadable or not a regular
 * file or symlink, 67 a path that would leave the repository.
 */
export function untrackedSnapshotReaderScript(): string {
  return [
    "import os, stat, sys",
    "class Refused(Exception):",
    "    def __init__(self, code):",
    "        Exception.__init__(self)",
    "        self.code = code",
    "def supported():",
    "    try:",
    "        return (sys.version_info >= (3, 4) and hasattr(os, 'O_NOFOLLOW') and hasattr(os, 'O_DIRECTORY')",
    "            and hasattr(os, 'O_NONBLOCK') and hasattr(os, 'pread') and os.open in os.supports_dir_fd",
    "            and os.stat in os.supports_dir_fd and os.stat in os.supports_follow_symlinks",
    "            and os.readlink in os.supports_dir_fd)",
    "    except Exception:",
    "        return False",
    "def same(a, b):",
    "    return a.st_dev == b.st_dev and a.st_ino == b.st_ino",
    "def entry(root, target, limit):",
    "    parts = target.split(b'/')",
    // `git ls-files --others` lists an embedded repository as `dir/`. The
    // shell loop finds neither a symlink nor a regular file there.
    "    if not target or parts[-1] == b'': raise Refused(66)",
    "    if any(part in (b'', b'.', b'..') for part in parts): raise Refused(67)",
    "    opened = []",
    "    try:",
    "        directory = root",
    "        for part in parts[:-1]:",
    "            expected = os.stat(part, dir_fd=directory, follow_symlinks=False)",
    "            if stat.S_ISLNK(expected.st_mode): raise Refused(67)",
    "            if not stat.S_ISDIR(expected.st_mode): raise Refused(66)",
    "            directory = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)",
    "            opened.append(directory)",
    "            if not same(os.fstat(directory), expected): raise Refused(67)",
    "        leaf = parts[-1]",
    "        expected = os.stat(leaf, dir_fd=directory, follow_symlinks=False)",
    "        if stat.S_ISLNK(expected.st_mode):",
    "            body = os.readlink(leaf, dir_fd=directory)",
    "            return b'L', len(body), 0, body",
    "        if not stat.S_ISREG(expected.st_mode): raise Refused(66)",
    "        fd = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)",
    "        opened.append(fd)",
    "        actual = os.fstat(fd)",
    "        if not stat.S_ISREG(actual.st_mode) or not same(actual, expected): raise Refused(66)",
    "        size = actual.st_size",
    // `wc -l` counts every newline to the end of the file; a final line
    // without a newline counts as one more line.
    "        lines = 0",
    "        while True:",
    "            block = os.read(fd, 1048576)",
    "            if not block: break",
    "            lines += block.count(b'\\n')",
    "        if size > 0 and os.pread(fd, 1, size - 1) != b'\\n': lines += 1",
    "        wanted = size if size <= limit else min(size, 8192)",
    "        chunks = []",
    "        offset = 0",
    "        while offset < wanted:",
    "            block = os.pread(fd, wanted - offset, offset)",
    "            if not block: break",
    "            chunks.append(block)",
    "            offset += len(block)",
    "        return b'F', size, lines, b''.join(chunks)",
    "    finally:",
    "        for fd in reversed(opened): os.close(fd)",
    "def main():",
    `    if not supported(): return ${CAPTURE_READER_UNSUPPORTED_EXIT}`,
    "    limit = int(sys.argv[2])",
    "    with open(sys.argv[1], 'rb') as listing: targets = listing.read().split(b'\\0')[:-1]",
    "    out = sys.stdout.buffer",
    "    root = os.open('.', os.O_RDONLY | os.O_DIRECTORY)",
    "    try:",
    `        out.write(b'${GIT_UNTRACKED_CAPTURE_FRAME}\\0')`,
    "        for target in targets:",
    "            kind, size, lines, body = entry(root, target, limit)",
    "            out.write(b'\\0'.join([kind, target, str(size).encode(), str(lines).encode(), str(len(body)).encode(), b'']))",
    "            out.write(body)",
    "        out.write(b'E\\0')",
    "        out.flush()",
    "    finally:",
    "        os.close(root)",
    "    return 0",
    "try:",
    "    code = main()",
    "except Refused as refused:",
    "    code = refused.code",
    "except Exception:",
    "    code = 66",
    "os._exit(code)",
  ].join("\n");
}

/** Shell lines that run the single-process reader over "$list" and exit with
 * its status, or continue (to the portable loop that follows) when the
 * interpreter is missing or reports it cannot run here. Nothing is written
 * before that decision. */
export function untrackedSnapshotReaderInvocation(maxBytesPerFile: number): string[] {
  return [
    `opengeni_capture_python=$(${CAPTURE_PYTHON_LOOKUP}) || opengeni_capture_python=""`,
    'if [ -n "$opengeni_capture_python" ]; then',
    `  "$opengeni_capture_python" -I -S -c ${quote(untrackedSnapshotReaderScript())} "$list" ${maxBytesPerFile}`,
    "  opengeni_capture_status=$?",
    `  case "$opengeni_capture_status" in (${CAPTURE_READER_UNSUPPORTED_EXIT}|126|127) ;; (*) exit "$opengeni_capture_status" ;; esac`,
    "fi",
  ];
}

// ── private index ────────────────────────────────────────────────────────────

const PRIVATE_INDEX_FRAME = "__OPENGENI_GIT_PRIVATE_INDEX_V1__";
const PRIVATE_INDEX_REPORT_FRAME = "__OPENGENI_GIT_PRIVATE_INDEX_REPORT_V1__";
const PRIVATE_INDEX_GONE_FRAME = "__OPENGENI_GIT_PRIVATE_INDEX_GONE_V1__";
const PRIVATE_INDEX_REMOVED_FRAME = "__OPENGENI_GIT_PRIVATE_INDEX_REMOVED_V1__";
const PRIVATE_INDEX_NAME_PATTERN = /^opengeni-capture-index\.[0-9a-f]{24}$/;
const PRIVATE_INDEX_IDENTITY_PATTERN = /^\d{1,20}:\d{1,20}$/;

/** `name` is chosen by the caller and is a directory directly inside the
 * runtime temporary directory; `directory` is its resolved path, which Git is
 * pointed at; `identity` is its device and inode; `copied` is whether the
 * repository had an index to copy (an unborn repository has none). */
export type PrivateGitIndexLocation = {
  name: string;
  directory: string;
  identity: string;
  copied: boolean;
};

/** Why a repository read ran without a private index (bounded labels). */
export type PrivateGitIndexSkipReason =
  | "split_index"
  | "not_repository"
  | "interpreter_unavailable"
  | "open_failed";

/** A fresh, unguessable private directory name for one repository read. */
export function newPrivateGitIndexName(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `opengeni-capture-index.${Buffer.from(bytes).toString("hex")}`;
}

function assertPrivateGitIndexName(name: string): void {
  if (!PRIVATE_INDEX_NAME_PATTERN.test(name)) throw new Error("invalid private Git index name");
}

// Python that opens the runtime temporary directory as `parent` and the named
// private directory inside it as `directory`, accepting an existing one only
// when it is a real directory of this user with mode 0700. Raises otherwise.
const PRIVATE_DIRECTORY_CHECK = [
  "def ours(info):",
  "    return stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700",
];

/**
 * Copy the repository's index into the named private directory (mode 0700)
 * under the runtime temporary directory, keeping its modification time so
 * Git's racy-entry checks behave exactly as on the original. The user's index
 * is only read. Running it again for the same name (a transport retry after a
 * lost receipt) reuses that directory, so a retry never leaves a second copy.
 * A split index refers to shared files inside the repository's Git directory,
 * which a refresh may rewrite, so those repositories keep reading the user's
 * index (exit 73).
 */
export function privateGitIndexOpenCommand(name: string): string {
  assertPrivateGitIndexName(name);
  const script = [
    "import os, stat, sys",
    ...PRIVATE_DIRECTORY_CHECK,
    "try:",
    "    ok = (sys.version_info >= (3, 5) and hasattr(os, 'O_NOFOLLOW') and hasattr(os, 'O_DIRECTORY')",
    "        and os.open in os.supports_dir_fd and os.utime in os.supports_fd and os.mkdir in os.supports_dir_fd",
    "        and os.rename in os.supports_dir_fd)",
    "except Exception:",
    "    ok = False",
    `if not ok: os._exit(${CAPTURE_READER_UNSUPPORTED_EXIT})`,
    "source, name = os.fsencode(sys.argv[1]), sys.argv[2]",
    "root = os.path.realpath(os.environ.get('TMPDIR') or '/tmp')",
    // The receipt is tab- and newline-separated, so a temporary directory
    // whose path contains either gets no private index (nothing is created).
    "if '\\t' in root or '\\n' in root: os._exit(70)",
    "parent = os.open(root, os.O_RDONLY | os.O_DIRECTORY)",
    "directory = None",
    // Only a run that made the directory removes it, and each run copies into
    // a file of its own that it renames into place, so two runs for one name
    // (a transport retry while the first still runs) never remove each other's
    // index.
    "made = False",
    "own = 'index.' + os.urandom(8).hex() + '.tmp'",
    "wrote = False",
    "code = 0",
    "try:",
    "    try:",
    "        os.mkdir(name, 0o700, dir_fd=parent)",
    "        made = True",
    "    except FileExistsError:",
    "        pass",
    "    directory = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)",
    "    info = os.fstat(directory)",
    "    if not ours(info): made = False; raise ValueError()",
    "    try:",
    "        src = os.open(source, os.O_RDONLY | os.O_NONBLOCK)",
    "    except FileNotFoundError:",
    "        src = None",
    "    if src is None:",
    "        try: os.unlink('index', dir_fd=directory)",
    "        except FileNotFoundError: pass",
    "    else:",
    "        try:",
    "            original = os.fstat(src)",
    "            if not stat.S_ISREG(original.st_mode): raise ValueError()",
    "            out = os.open(own, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)",
    "            wrote = True",
    "            try:",
    "                while True:",
    "                    block = os.read(src, 1048576)",
    "                    if not block: break",
    "                    while block:",
    "                        block = block[os.write(out, block):]",
    "                os.utime(out, ns=(original.st_atime_ns, original.st_mtime_ns))",
    "            finally:",
    "                os.close(out)",
    "            os.rename(own, 'index', src_dir_fd=directory, dst_dir_fd=directory)",
    "            wrote = False",
    "        finally:",
    "            os.close(src)",
    `    sys.stdout.write('${PRIVATE_INDEX_FRAME}' + os.path.join(root, name) + '\\t' + str(info.st_dev) + ':' + str(info.st_ino) + ('\\t0' if src is None else '\\t1') + '\\n')`,
    "    sys.stdout.flush()",
    "    made = False",
    "except Exception:",
    "    code = 70",
    "finally:",
    "    if wrote and directory is not None:",
    "        try: os.unlink(own, dir_fd=directory)",
    "        except Exception: pass",
    "    if directory is not None: os.close(directory)",
    "    if made:",
    "        try: os.rmdir(name, dir_fd=parent)",
    "        except Exception: pass",
    "    os.close(parent)",
    "os._exit(code)",
  ].join("\n");
  return [
    "opengeni_index_paths=$(git rev-parse --git-path index --shared-index-path 2>/dev/null) || exit 71",
    // A blank second line means no split index. Embedded newlines in the
    // index path are not supported here; such repositories keep the old path.
    'opengeni_index_source=$(printf "%s\\n" "$opengeni_index_paths" | sed -n 1p)',
    'opengeni_shared_index=$(printf "%s\\n" "$opengeni_index_paths" | sed -n 2p)',
    '[ -n "$opengeni_index_source" ] || exit 71',
    '[ -z "$opengeni_shared_index" ] || exit 73',
    'case "$(git config --type=bool --get core.splitIndex 2>/dev/null)" in (true) exit 73 ;; esac',
    `opengeni_capture_python=$(${CAPTURE_PYTHON_LOOKUP}) || exit ${CAPTURE_READER_UNSUPPORTED_EXIT}`,
    `exec "$opengeni_capture_python" -I -S -c ${quote(script)} "$opengeni_index_source" ${name}`,
  ].join("\n");
}

export function parsePrivateGitIndexOpen(
  stdout: string,
  name: string,
): PrivateGitIndexLocation | null {
  const line = stdout.split("\n").find((candidate) => candidate.startsWith(PRIVATE_INDEX_FRAME));
  if (!line) return null;
  const [directory, identity, copied, ...rest] = line.slice(PRIVATE_INDEX_FRAME.length).split("\t");
  if (
    rest.length > 0 ||
    (copied !== "0" && copied !== "1") ||
    !directory ||
    !identity ||
    !directory.startsWith("/") ||
    !directory.endsWith(`/${name}`) ||
    directory.includes("\0") ||
    directory.split("/").some((part) => part === "." || part === "..") ||
    !PRIVATE_INDEX_IDENTITY_PATTERN.test(identity)
  ) {
    return null;
  }
  return { name, directory, identity, copied: copied === "1" };
}

/** Environment for the diffs of a read whose status used a private index. A
 * copied index that is gone fails the read rather than letting Git read an
 * empty index and report every tracked file as deleted. */
export function privateGitIndexEnvironment(location: PrivateGitIndexLocation): string {
  const index = `export GIT_INDEX_FILE=${quote(`${location.directory}/index`)}`;
  return location.copied ? `${index}; [ -f "$GIT_INDEX_FILE" ] || exit 70` : index;
}

/** Content-free Git timings for one repository's status. Every value is a
 * number Git reported about itself; no path, name or content is kept. */
export type PrivateGitIndexReport = {
  /** Tracked entries in the index Git read for status. */
  trackedFiles: number | null;
  /** Untracked and changed entries status counted. */
  untrackedFiles: number | null;
  changedFiles: number | null;
  statusReadMs: number | null;
  statusRefreshMs: number | null;
  statusWorktreesMs: number | null;
  statusIndexMs: number | null;
  statusUntrackedMs: number | null;
  /** Whether status saved its refresh into the index it read; null when
   * none of status's own trace events arrived. */
  statusIndexWritten: boolean | null;
};

/** Most bytes {@link captureStatusCommand} adds to status's own output: the
 * receipt, the trace events and the record framing. */
export const CAPTURE_STATUS_EXTRA_MAX_BYTES = 64 * 1024 + 4096;

// Only the status process's own (a child's sid contains "/") region and data
// events with the labels and keys parseStatusTraceReport reads are sent back,
// without NULs and at most 64 KiB.
const STATUS_TRACE_FILTER = [
  `grep -E '"event":"(region_leave|data)"' "$opengeni_trace" 2>/dev/null`,
  `grep -v '"sid":"[^"]*/'`,
  `grep -E '"(label|key)":"(do_read_index|refresh|worktrees|index|untracked|do_write_index|read/cache_nr|count/untracked|count/changed)"'`,
  "tr -d '\\000'",
  "head -c 65536",
].join(" | ");

const PRIVATE_INDEX_SKIP_FRAME = "__OPENGENI_GIT_PRIVATE_INDEX_SKIP_V1__";
const SKIP_LABELS = new Set<PrivateGitIndexSkipReason | "user">([
  "user",
  "split_index",
  "not_repository",
  "interpreter_unavailable",
  "open_failed",
]);

/**
 * The capture's status for one repository in one provider operation:
 *
 *   1. When another Git process holds the repository's `index.lock`, status
 *      could not save its refresh and every later diff would refresh the whole
 *      repository again. The index is then copied into the named private
 *      directory and status and the diffs use that copy, so the refresh
 *      happens once. Without a lock, status refreshes and saves the user's
 *      index exactly as before, so a stale index heals once.
 *   2. Status runs with Git's trace2 events written to a temporary file; its
 *      timing and count events are sent back and the file is removed. The
 *      worker keeps only known numbers from them.
 *
 * Output records, each NUL-terminated: the private index receipt or a skip
 * label, then `statusCommand`'s own output, then the trace report frame
 * (possibly empty). Exits with status's exit code.
 */
export function captureStatusCommand(name: string, statusCommand: string): string {
  assertPrivateGitIndexName(name);
  const skip = (label: PrivateGitIndexSkipReason | "user") =>
    `opengeni_index=${quote(`${PRIVATE_INDEX_SKIP_FRAME}${label}`)}`;
  return [
    'opengeni_index_check=""',
    'opengeni_trace=$(mktemp "${TMPDIR:-/tmp}/opengeni-status-trace.XXXXXX" 2>/dev/null) || opengeni_trace=""',
    `if [ -n "$opengeni_trace" ]; then trap 'rm -f "$opengeni_trace"' EXIT; fi`,
    skip("user"),
    'opengeni_lock=$(git rev-parse --git-path index.lock 2>/dev/null) || opengeni_lock=""',
    'if [ -n "$opengeni_lock" ] && [ -e "$opengeni_lock" ]; then',
    `  opengeni_index=$(${privateGitIndexOpenCommand(name)})`,
    "  case $? in",
    // The directory Git is pointed at must be exactly the receipt's path up to
    // its first tab, and end in this read's name.
    `    (0) opengeni_index_dir=\${opengeni_index#${quote(PRIVATE_INDEX_FRAME)}}`,
    `       opengeni_index_dir=\${opengeni_index_dir%%"$(printf '\\t')"*}`,
    `       case "$opengeni_index" in (${quote(PRIVATE_INDEX_FRAME)}/*) case "$opengeni_index_dir" in (/*/${name}) ;; (*) ${skip("open_failed")} ;; esac ;; (*) ${skip("open_failed")} ;; esac ;;`,
    `    (71) ${skip("not_repository")} ;;`,
    `    (73) ${skip("split_index")} ;;`,
    `    (75|126|127) ${skip("interpreter_unavailable")} ;;`,
    `    (*) ${skip("open_failed")} ;;`,
    "  esac",
    `  case "$opengeni_index" in`,
    `    (${quote(PRIVATE_INDEX_FRAME)}*)`,
    '      export GIT_INDEX_FILE="$opengeni_index_dir/index"',
    `      case "$opengeni_index" in (*"$(printf '\\t')"1) opengeni_index_check=1 ;; esac ;;`,
    // Whatever a failed open left under this name is removed here.
    `    (*open_failed) ( ${privateGitIndexCloseCommand(name, null)} ) >/dev/null 2>&1 ;;`,
    "  esac",
    "fi",
    `printf '%s\\0' "$opengeni_index"`,
    "(",
    '  if [ -n "$opengeni_index_check" ]; then [ -f "$GIT_INDEX_FILE" ] || exit 70; fi',
    '  if [ -n "$opengeni_trace" ]; then export GIT_TRACE2_EVENT="$opengeni_trace"; fi',
    `  ${statusCommand}`,
    ")",
    "opengeni_status=$?",
    `printf '%s' ${quote(PRIVATE_INDEX_REPORT_FRAME)}`,
    `if [ -n "$opengeni_trace" ] && [ -f "$opengeni_trace" ] && [ ! -h "$opengeni_trace" ]; then printf '\\n'; ${STATUS_TRACE_FILTER}; fi`,
    "printf '\\0'",
    'exit "$opengeni_status"',
  ].join("\n");
}

/** Split a {@link captureStatusCommand} output into its index receipt, the
 * status command's own output and Git's timings. `null` when malformed. */
export function parseCaptureStatus(
  bytes: Buffer,
  name: string,
): {
  index: PrivateGitIndexLocation | PrivateGitIndexSkipReason | "user";
  /** A private copy was made but its receipt could not be read here. */
  unnamed: boolean;
  status: Buffer;
  report: PrivateGitIndexReport | null;
} | null {
  const first = bytes.indexOf(0);
  if (first < 0 || bytes.byteLength === 0 || bytes[bytes.byteLength - 1] !== 0) return null;
  const last = bytes.lastIndexOf(0, bytes.byteLength - 2);
  if (last < first) return null;
  const receipt = bytes.subarray(0, first).toString("utf8");
  const trailer = bytes.subarray(last + 1, bytes.byteLength - 1).toString("utf8");
  if (!trailer.startsWith(PRIVATE_INDEX_REPORT_FRAME)) return null;
  let index: PrivateGitIndexLocation | PrivateGitIndexSkipReason | "user";
  let unnamed = false;
  if (receipt.startsWith(PRIVATE_INDEX_SKIP_FRAME)) {
    const label = receipt.slice(PRIVATE_INDEX_SKIP_FRAME.length);
    if (!SKIP_LABELS.has(label as PrivateGitIndexSkipReason | "user")) return null;
    index = label as PrivateGitIndexSkipReason | "user";
  } else {
    // An index Git already used that cannot be named here is still removed
    // by name; its diffs then read the user's index.
    const location = parsePrivateGitIndexOpen(receipt, name);
    unnamed = location === null;
    index = location ?? "open_failed";
  }
  return {
    index,
    unnamed,
    status: bytes.subarray(first + 1, last + 1),
    report: parseStatusTraceReport(trailer.slice(PRIVATE_INDEX_REPORT_FRAME.length)),
  };
}

/**
 * Remove the named private directory. The directory must be a real directory
 * of this user with mode 0700 and, when its identity is known, the same device
 * and inode that was opened. Only regular files and symlinks directly inside
 * it are removed, then the directory itself; never recursive. Without an
 * identity (an open whose receipt was lost) this discards whatever that open
 * may have left.
 */
export function privateGitIndexCloseCommand(name: string, identity: string | null): string {
  assertPrivateGitIndexName(name);
  if (identity !== null && !PRIVATE_INDEX_IDENTITY_PATTERN.test(identity)) {
    throw new Error("invalid private Git index identity");
  }
  const script = [
    "import os, stat, sys",
    ...PRIVATE_DIRECTORY_CHECK,
    "name, expected = sys.argv[1], sys.argv[2]",
    "parent_path = os.path.realpath(os.environ.get('TMPDIR') or '/tmp')",
    "code = 0",
    "try:",
    "    parent = os.open(parent_path, os.O_RDONLY | os.O_DIRECTORY)",
    "except Exception:",
    "    os._exit(70)",
    "try:",
    "    try:",
    "        directory = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)",
    "    except FileNotFoundError:",
    `        sys.stdout.write('${PRIVATE_INDEX_GONE_FRAME}\\n')`,
    "        directory = None",
    "    if directory is not None:",
    "        try:",
    "            info = os.fstat(directory)",
    "            if not ours(info) or (expected != '-' and str(info.st_dev) + ':' + str(info.st_ino) != expected): raise ValueError()",
    "            for entry in os.listdir(directory):",
    "                current = os.stat(entry, dir_fd=directory, follow_symlinks=False)",
    "                if not (stat.S_ISREG(current.st_mode) or stat.S_ISLNK(current.st_mode)): continue",
    "                os.unlink(entry, dir_fd=directory)",
    "        finally:",
    "            os.close(directory)",
    "        os.rmdir(name, dir_fd=parent)",
    `        sys.stdout.write('${PRIVATE_INDEX_REMOVED_FRAME}\\n')`,
    "except Exception:",
    "    code = 70",
    "finally:",
    "    os.close(parent)",
    "sys.stdout.flush()",
    "os._exit(code)",
  ].join("\n");
  const lookup = `opengeni_capture_python=$(${CAPTURE_PYTHON_LOOKUP}) || exit ${CAPTURE_READER_UNSUPPORTED_EXIT}`;
  return [
    lookup,
    `exec "$opengeni_capture_python" -I -S -c ${quote(script)} ${name} ${identity ?? "-"}`,
  ].join("\n");
}

const REPORT_NUMBER_FIELDS = [
  "trackedFiles",
  "untrackedFiles",
  "changedFiles",
  "statusReadMs",
  "statusRefreshMs",
  "statusWorktreesMs",
  "statusIndexMs",
  "statusUntrackedMs",
] as const;

/** Parse the close receipt: true when the directory is confirmed gone. */
export function parsePrivateGitIndexClose(stdout: string): boolean {
  return stdout
    .split("\n")
    .some((line) => line === PRIVATE_INDEX_GONE_FRAME || line === PRIVATE_INDEX_REMOVED_FRAME);
}

const TRACE_REGIONS: Record<string, (typeof REPORT_NUMBER_FIELDS)[number]> = {
  "index/do_read_index": "statusReadMs",
  "index/refresh": "statusRefreshMs",
  "status/worktrees": "statusWorktreesMs",
  "status/index": "statusIndexMs",
  "status/untracked": "statusUntrackedMs",
};
const TRACE_COUNTS: Record<string, (typeof REPORT_NUMBER_FIELDS)[number]> = {
  "index/read/cache_nr": "trackedFiles",
  "status/count/untracked": "untrackedFiles",
  "status/count/changed": "changedFiles",
};

/** Git's timings from the status trace events, kept only as bounded numbers
 * for known regions and counts; nothing else in an event is read. `null`
 * when status ran without a trace. */
export function parseStatusTraceReport(trace: string): PrivateGitIndexReport | null {
  if (!trace.startsWith("\n")) return null;
  const totals: Partial<Record<(typeof REPORT_NUMBER_FIELDS)[number], number>> = {};
  let written = false;
  let seen = false;
  for (const line of trace.split("\n")) {
    if (line === "") continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) continue;
    const record = event as Record<string, unknown>;
    // Child processes (hooks, submodules) have a sid with a "/"; only the
    // status process's own events count.
    if (typeof record.sid !== "string" || record.sid.includes("/")) continue;
    seen = true;
    if (record.event === "region_leave") {
      const key = `${String(record.category)}/${String(record.label)}`;
      const field = TRACE_REGIONS[key];
      const seconds = record.t_rel;
      if (field && typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0) {
        totals[field] = (totals[field] ?? 0) + seconds * 1000;
      }
      if (key === "index/do_write_index") written = true;
    } else if (record.event === "data") {
      const field = TRACE_COUNTS[`${String(record.category)}/${String(record.key)}`];
      const value = typeof record.value === "string" ? record.value : String(record.value);
      if (field && /^\d{1,12}$/.test(value)) {
        totals[field] = Math.max(totals[field] ?? 0, Number(value));
      }
    }
  }
  const report = Object.fromEntries(
    REPORT_NUMBER_FIELDS.map((field) => {
      const value = totals[field];
      return [field, value !== undefined && value < 1e12 ? Math.round(value) : null];
    }),
  ) as Omit<PrivateGitIndexReport, "statusIndexWritten">;
  // Without any of status's own events, whether it saved the index is unknown.
  return { ...report, statusIndexWritten: seen ? written : null };
}
