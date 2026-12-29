// Workspace-capture unit tests. The pure logic:
// GC key-math, manifest serialization, guard constants, path/key helpers, the
// pre-service skip gates (flag off / storage null), and the B7 static safety
// grep (no close/terminate/kill; sandbox access only via the un-agent-loop
// leaf). The full B1–B7 capture scenarios run against a REAL docker box + DB in
// test/integration/workspace-capture.integration.ts (doctrine: verify real
// behavior, not a mock proxy).
import { describe, expect, jest, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { computeWorkspaceCaptureGcPlan, type Database } from "@opengeni/db";
import {
  WorkspaceCaptureManifest,
  WorkspaceRevisionCapturedPayload,
  WorkspaceRevisionDegradedPayload,
  type WorkspaceCaptureFile,
  type WorkspaceCaptureRepo,
} from "@opengeni/contracts";
import type { ObjectStorage } from "@opengeni/storage";
import {
  ChannelAUnavailableError,
  SandboxChannelAService,
  type ChannelASession,
} from "@opengeni/runtime/sandbox";
import {
  blobKey,
  BoxExitingError,
  CaptureDiagnostics,
  CAPTURE_PHASES,
  CAPTURE_TIMEOUT_MS,
  CapturePhaseTimings,
  captureWorkspaceRevision,
  captureWhileIdle,
  changeFingerprint,
  isBoxExitingError,
  isUnderResidueDir,
  joinRepoPath,
  KEEP_LATEST_REVISIONS,
  openFreshWorkspaceCaptureSession,
  PER_FILE_CONTENT_GUARD_BYTES,
  PER_FILE_DIFF_GUARD_BYTES,
  readCaptureRepository,
  retainedCaptureBlobRefs,
  RESIDUE_DIRS,
  serializeCaptureManifest,
  WHOLE_CAPTURE_GUARD_BYTES,
} from "../src/activities/workspace-capture";

const here = dirname(fileURLToPath(import.meta.url));
const observability = createObservability(testSettings(), { component: "worker-test" });

// A storage that FAILS LOUDLY if touched — proves the skip gates never write.
function forbiddenStorage(): ObjectStorage {
  const boom = (): never => {
    throw new Error("storage must not be touched on a skip");
  };
  return {
    bucket: "test",
    backend: "s3-compatible",
    maxSinglePutSizeBytes: 1,
    createPutUrl: boom as never,
    createGetUrl: boom as never,
    headFile: boom as never,
    fileExists: boom as never,
    getFileBytes: boom as never,
    getFileRange: boom as never,
    getObjectBytes: boom as never,
    putObject: boom as never,
    deleteObject: boom as never,
  };
}
// A DB that FAILS LOUDLY if touched.
const forbiddenDb = new Proxy(
  {},
  {
    get() {
      throw new Error("db must not be touched on a skip");
    },
  },
) as unknown as Database;
const dummySession = {} as ChannelASession;

function captureRepo(overrides: Partial<WorkspaceCaptureRepo> = {}): WorkspaceCaptureRepo {
  return {
    root: "",
    head: "feature",
    headOid: "0123456789abcdef0123456789abcdef01234567",
    detached: false,
    upstream: "origin/feature",
    ahead: 0,
    behind: 0,
    status: [],
    diff: [],
    branchDiff: [],
    ...overrides,
  };
}

function committedBranchDiff(
  text = "new",
): NonNullable<WorkspaceCaptureRepo["branchDiff"]>[number] {
  return {
    path: "src/app.ts",
    oldPath: null,
    status: "modified",
    isBinary: false,
    isImage: false,
    additions: 1,
    deletions: 1,
    hunks: [
      {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        header: "@@ -1 +1 @@",
        lines: [
          { type: "del", oldNo: 1, newNo: null, text: "old" },
          { type: "add", oldNo: null, newNo: 1, text },
        ],
      },
    ],
    truncated: false,
  };
}

function baseInput() {
  return {
    db: forbiddenDb,
    settings: testSettings(),
    publish: null,
    session: dummySession,
    leaseEpoch: 1,
    sandboxGroupId: "grp-1",
    accountId: "00000000-0000-0000-0000-0000000000a1",
    workspaceId: "00000000-0000-0000-0000-0000000000b1",
    sessionId: "00000000-0000-0000-0000-0000000000c1",
    turnId: "00000000-0000-0000-0000-0000000000d1",
    attemptId: "00000000-0000-4000-8000-0000000000e1",
    observability,
  };
}

describe("workspace-capture — guard constants", () => {
  test("thresholds are ordered and the keep-N default is 10", () => {
    expect(PER_FILE_CONTENT_GUARD_BYTES).toBe(5 * 1024 * 1024);
    expect(PER_FILE_DIFF_GUARD_BYTES).toBe(10 * 1024 * 1024);
    expect(WHOLE_CAPTURE_GUARD_BYTES).toBe(200 * 1024 * 1024);
    expect(PER_FILE_CONTENT_GUARD_BYTES).toBeLessThan(PER_FILE_DIFF_GUARD_BYTES);
    expect(PER_FILE_DIFF_GUARD_BYTES).toBeLessThan(WHOLE_CAPTURE_GUARD_BYTES);
    expect(KEEP_LATEST_REVISIONS).toBe(10);
    expect(RESIDUE_DIRS).toContain("node_modules");
    expect(RESIDUE_DIRS).toContain(".git");
    expect(RESIDUE_DIRS).toContain(".opengeni");
  });

  test("RESIDUE_DIRS excludes the desktop/system dotfile dirs the Modal desktop box churns", () => {
    // The Modal desktop box's workspace root IS $HOME, and XFCE/dbus/etc.
    // continuously rewrite these — capturing them raced files that vanished
    // mid-walk and aborted the whole capture (0/3 on staging). They are never
    // review content, so the tree walk collapses them and the after-image loop
    // skips them. (Regression guard for the S2 fix.)
    for (const dir of [
      ".config",
      ".cache",
      ".local",
      ".dbus",
      ".gnupg",
      ".ssh",
      ".mozilla",
      ".xfce4",
    ]) {
      expect(RESIDUE_DIRS).toContain(dir);
    }
    // But legit hidden entries a user authors stay VISIBLE (never residue).
    for (const keep of [".github", ".gitignore", ".env", ".vscode", ".devcontainer"]) {
      expect(RESIDUE_DIRS).not.toContain(keep);
    }
  });
});

describe("workspace-capture — residue-path classification (S2 desktop-box fix)", () => {
  test("paths inside a residue dir are excluded; authored hidden files are kept", () => {
    // The exact staging churn path that aborted capture.
    expect(isUnderResidueDir(".config/xfce4/xfconf/xfce-perchannel-xml/xfce4-desktop.xml")).toBe(
      true,
    );
    expect(isUnderResidueDir(".config/mimeapps.list")).toBe(true); // a file directly inside a residue dir
    expect(isUnderResidueDir(".config")).toBe(false); // a root FILE named .config is legit user content
    expect(isUnderResidueDir(".cache/pip/http/abc")).toBe(true);
    expect(isUnderResidueDir("web/node_modules/react/index.js")).toBe(true); // residue at any depth
    expect(isUnderResidueDir(".ssh/id_ed25519")).toBe(true);
    expect(isUnderResidueDir(".opengeni/git-token")).toBe(true);
    expect(isUnderResidueDir("repo/.opengeni/git-credentials/github-token")).toBe(true);
    // Kept — real workspace content with leading dots.
    expect(isUnderResidueDir(".github/workflows/ci.yml")).toBe(false);
    expect(isUnderResidueDir(".gitignore")).toBe(false);
    expect(isUnderResidueDir("src/.env.local")).toBe(false);
    expect(isUnderResidueDir("data.txt")).toBe(false);
  });
});

describe("workspace-capture — box-exit vs vanished-file classification (S2)", () => {
  test("box-death errors abort; a plain vanished-file error does not", () => {
    // The exact production error: a fsRead whose inner cause is the box tearing
    // down. MUST classify as box-exiting so the capture aborts (no bogus row)
    // rather than skip-and-continue.
    expect(
      isBoxExitingError(
        new Error("file not found: .config (request cancelled due to container exiting)"),
      ),
    ).toBe(true);
    expect(isBoxExitingError(new Error("request cancelled due to container exiting"))).toBe(true);
    expect(isBoxExitingError(new Error("sandbox is not running"))).toBe(true);
    expect(isBoxExitingError("the sandbox has been terminated")).toBe(true);
    // A genuine single-file vanish (no box death) → NOT box-exiting → skip + continue.
    expect(isBoxExitingError(new Error("file not found: notes.txt"))).toBe(false);
    expect(isBoxExitingError(new Error("ENOENT: no such file or directory"))).toBe(false);
    expect(isBoxExitingError(new Error("failed to write foo: exit 1"))).toBe(false);
  });

  test("BoxExitingError is a distinct, named error type", () => {
    const e = new BoxExitingError("container exiting");
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe("BoxExitingError");
  });
});

describe("workspace-capture — repository read authority", () => {
  const status = {
    isRepo: true as const,
    head: "main",
    headOid: "0123456789abcdef0123456789abcdef01234567",
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    files: [],
    revision: 0,
  };

  test("a diff transport failure degrades instead of becoming an authoritative empty diff", async () => {
    const result = await readCaptureRepository(
      {
        gitStatus: async () => status,
        gitDiff: async () => {
          throw new Error("provider retained-output prefix was truncated");
        },
      },
      "api",
    );

    expect(result).toEqual({
      complete: false,
      degradedReason: "repository_read_unavailable",
    });
    expect(result).not.toHaveProperty("diff");
  });

  test("a partial Git frame remains typed and non-authoritative", async () => {
    const result = await readCaptureRepository(
      {
        gitStatus: async () => status,
        gitDiff: async () => {
          throw new ChannelAUnavailableError("partial untracked-file frame");
        },
      },
      "api",
    );

    expect(result).toEqual({
      complete: false,
      degradedReason: "repository_read_unavailable",
    });
    expect(result).not.toHaveProperty("status");
    expect(result).not.toHaveProperty("diff");
  });

  test("a successful repository read keeps the exact structured diff", async () => {
    const diff = {
      files: [
        {
          path: "server.ts",
          oldPath: null,
          status: "modified" as const,
          isBinary: false,
          isImage: false,
          additions: 1,
          deletions: 1,
          hunks: [],
          truncated: false,
        },
      ],
      revision: 0,
    };
    const result = await readCaptureRepository(
      { gitStatus: async () => status, gitDiff: async () => diff },
      "api",
    );

    expect(result).toEqual({ complete: true, status, diff, branchDiff: diff });
  });

  test("working-tree failure joins a started branch capture before returning", async () => {
    let failWorking!: (error: Error) => void;
    let finishBranch!: (value: { files: never[]; revision: number }) => void;
    let branchStarted!: () => void;
    const working = new Promise<never>((_, reject) => {
      failWorking = reject;
    });
    const branch = new Promise<{ files: never[]; revision: number }>((resolve) => {
      finishBranch = resolve;
    });
    const started = new Promise<void>((resolve) => {
      branchStarted = resolve;
    });
    let returned = false;
    const capture = readCaptureRepository(
      {
        gitStatus: async () => status,
        gitDiff: (request) => {
          if (request.fromRef === "origin/HEAD") {
            branchStarted();
            return branch;
          }
          return working;
        },
      },
      "api",
    ).then((value) => {
      returned = true;
      return value;
    });
    await started;
    failWorking(new Error("working-tree transport failed"));
    await Bun.sleep(0);
    const returnedBeforeBranchSettled = returned;
    finishBranch({ files: [], revision: 4 });
    const result = await capture;
    expect(result).toEqual({ complete: false, degradedReason: "repository_read_unavailable" });
    expect(returnedBeforeBranchSettled).toBe(false);
  });

  test("branch comparison failure remains additive to an authoritative working-tree capture", async () => {
    const diff = { files: [], revision: 4 };
    const fromRefs: Array<string | undefined> = [];
    const result = await readCaptureRepository(
      {
        gitStatus: async () => status,
        gitDiff: (_request) => {
          fromRefs.push(_request.fromRef);
          if (_request.fromRef === "origin/HEAD") {
            // A host adapter can throw before returning a promise. This must not
            // turn a valid working-tree capture into a degraded revision.
            throw new Error("origin/HEAD is not configured");
          }
          return Promise.resolve(diff);
        },
      },
      "api",
    );

    expect(result).toEqual({ complete: true, status, diff });
    expect(fromRefs).toEqual(["HEAD", "origin/HEAD"]);
  });
});

describe("workspace-capture — branch view reuses the working-tree untracked read", () => {
  const roots: string[] = [];
  const cleanup = () => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  };

  function git(root: string, script: string): void {
    execFileSync("/bin/bash", ["-c", script], { cwd: root, stdio: "pipe" });
  }

  // A real repository behind the real Channel-A service. Only the transport is
  // local; Git, the diff framing and the untracked snapshot are the shipped code.
  function realService(root: string) {
    const commands: string[] = [];
    const svc = new SandboxChannelAService({
      workspaceRoot: root,
      session: {
        exec: async (args: { cmd: string }) => {
          commands.push(args.cmd);
          const child = Bun.spawn(["/bin/bash", "-c", args.cmd], {
            cwd: root,
            stdout: "pipe",
            stderr: "pipe",
          });
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
          ]);
          return { stdout, stderr, exitCode };
        },
      } as unknown as ChannelASession,
    });
    const untrackedReads = () =>
      commands.filter((cmd) => cmd.includes("opengeni-untracked-list")).length;
    return { svc, untrackedReads };
  }

  const setup = [
    "git init -q -b main",
    "git config user.email test@opengeni.local",
    "git config user.name Opengeni",
    "git config commit.gpgsign false",
    "printf 'base\\n' > shared.txt",
    "printf 'move me\\nline two\\nline three\\n' > old-name.txt",
    "printf '\\000\\001\\002binary' > image.png",
    "git add -A",
    "git commit -q -m base",
    "git update-ref refs/remotes/origin/main main",
    "git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main",
    "git switch -q -c feature",
  ];

  // The request the branch read made before this change: untracked included.
  async function previousBranchView(svc: SandboxChannelAService) {
    return await svc.gitDiff({
      path: "",
      staged: false,
      includeUntracked: true,
      fromRef: "origin/HEAD",
      mergeBase: true,
      pathspec: [],
      contextLines: 3,
      maxBytesPerFile: PER_FILE_DIFF_GUARD_BYTES,
    });
  }

  test("renames, binary files and untracked text and binary files match the previous branch view", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-capture-branch-view-"));
    roots.push(root);
    try {
      git(
        root,
        [
          ...setup,
          "git mv old-name.txt new-name.txt",
          "printf 'branch work\\n' > feature.txt",
          "git add -A",
          "git commit -q -m feature",
          // Uncommitted tracked edits, a binary edit and untracked files.
          "printf 'base\\nworking edit\\n' > shared.txt",
          "printf '\\000\\003\\004changed' > image.png",
          "printf 'note one\\nnote two\\n' > notes.txt",
          "mkdir -p docs && printf 'nested\\n' > docs/readme.md",
          "printf '\\000\\377\\376untracked-binary' > blob.bin",
        ].join(" && "),
      );
      const { svc, untrackedReads } = realService(root);
      const expected = await previousBranchView(svc);
      const before = untrackedReads();
      const result = await readCaptureRepository(svc, "");
      expect(result.complete).toBe(true);
      if (!result.complete) return;
      expect(result.branchDiff).toEqual(expected);
      // The fixture really exercises each case.
      const byPath = new Map(expected.files.map((file) => [file.path, file]));
      expect(byPath.get("new-name.txt")?.status).toBe("renamed");
      expect(byPath.get("new-name.txt")?.oldPath).toBe("old-name.txt");
      expect(byPath.get("image.png")?.isBinary).toBe(true);
      expect(byPath.get("notes.txt")?.status).toBe("untracked");
      expect(byPath.get("docs/readme.md")?.status).toBe("untracked");
      expect(byPath.get("blob.bin")?.status).toBe("untracked");
      expect(byPath.get("blob.bin")?.isBinary).toBe(true);
      // Untracked files are read once per repository, not once per diff.
      expect(untrackedReads() - before).toBe(1);
    } finally {
      cleanup();
    }
  }, 60_000);

  test("untracked-only changes match the previous branch view", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-capture-untracked-only-"));
    roots.push(root);
    try {
      git(
        root,
        [...setup, "printf 'fresh\\n' > fresh.txt", "printf '\\000bin' > fresh.bin"].join(" && "),
      );
      const { svc, untrackedReads } = realService(root);
      const expected = await previousBranchView(svc);
      const before = untrackedReads();
      const result = await readCaptureRepository(svc, "");
      expect(result.complete).toBe(true);
      if (!result.complete) return;
      expect(result.branchDiff).toEqual(expected);
      expect(expected.files.map((file) => file.path).sort()).toEqual(["fresh.bin", "fresh.txt"]);
      expect(result.diff.files.map((file) => file.path).sort()).toEqual(["fresh.bin", "fresh.txt"]);
      expect(untrackedReads() - before).toBe(1);
    } finally {
      cleanup();
    }
  }, 60_000);

  test("a repository without origin/HEAD still has no branch view", async () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-capture-no-origin-"));
    roots.push(root);
    try {
      git(
        root,
        [
          "git init -q -b main",
          "git config user.email test@opengeni.local",
          "git config user.name Opengeni",
          "git config commit.gpgsign false",
          "printf 'base\\n' > a.txt",
          "git add -A",
          "git commit -q -m base",
          "printf 'new\\n' > b.txt",
        ].join(" && "),
      );
      const { svc } = realService(root);
      const result = await readCaptureRepository(svc, "");
      expect(result.complete).toBe(true);
      if (!result.complete) return;
      expect(result).not.toHaveProperty("branchDiff");
      expect(result.diff.files.map((file) => file.path)).toEqual(["b.txt"]);
    } finally {
      cleanup();
    }
  }, 60_000);

  test("the branch request asks for tracked changes only", async () => {
    const requests: Array<{ fromRef?: string; includeUntracked: boolean }> = [];
    const status = {
      isRepo: true as const,
      head: "main",
      headOid: null,
      detached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      files: [],
      revision: 0,
    };
    await readCaptureRepository(
      {
        gitStatus: async () => status,
        gitDiff: async (request) => {
          requests.push({ fromRef: request.fromRef, includeUntracked: request.includeUntracked });
          return { files: [], revision: 0 };
        },
      },
      "api",
    );
    expect(requests).toEqual([
      { fromRef: "HEAD", includeUntracked: true },
      { fromRef: "origin/HEAD", includeUntracked: false },
    ]);
  });
});

describe("workspace-capture — each repository's index is refreshed once per read", () => {
  const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin";
  // 2001-01-01T00:00:00Z: every tracked file's on-disk time after the fixture
  // touches it, so an index entry carrying it was refreshed after the commit.
  const REFRESHED_MTIME = 978_307_200;
  const roots: string[] = [];
  const temporary = (prefix: string) => {
    const root = mkdtempSync(join(tmpdir(), prefix));
    roots.push(root);
    return root;
  };
  const cleanup = () => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  };

  /** A repository whose index is stale for every tracked file (as after a
   * checkout, build or file sync), while another Git process holds its lock
   * unless `locked` is false. */
  function staleLockedRepository(locked = true) {
    const root = temporary("opengeni-capture-private-index-");
    const script = [
      "git init -q -b main",
      "git config user.email test@opengeni.local",
      "git config user.name Opengeni",
      "git config commit.gpgsign false",
      "mkdir -p src",
      'for i in $(seq 1 400); do printf \'line %s\\n\' "$i" > "src/file-$i.txt"; done',
      "git add -A",
      "git commit -q -m base",
      "git update-ref refs/remotes/origin/main HEAD",
      "git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main",
      "printf 'changed\\n' >> src/file-7.txt",
      "printf 'new\\n' > untracked-1.txt",
      "printf 'new\\n' > untracked-2.txt",
      "find src -type f -exec touch -m -d '2001-01-01 00:00:00 UTC' {} +",
      // The concurrent Git process: its lock stays for the whole capture.
      locked ? ": > .git/index.lock" : ":",
    ].join(" && ");
    execFileSync("/bin/bash", ["-c", script], {
      cwd: root,
      stdio: "pipe",
      env: { ...process.env, PATH: `${SYSTEM_PATH}:${process.env.PATH ?? ""}` },
    });
    return root;
  }

  /** The real Channel-A service over a local shell. A Git wrapper records,
   * for every `git diff`, whether the index it reads already holds the
   * refreshed stat data (a stale entry makes Git hash the file again). */
  function realService(root: string, signal?: AbortSignal) {
    const spool = temporary("opengeni-capture-private-tmp-");
    const bin = temporary("opengeni-capture-private-bin-");
    const log = join(bin, "diff-index-mtimes");
    const realGit = Bun.which("git", { PATH: SYSTEM_PATH });
    if (!realGit) throw new Error("test requires git");
    writeFileSync(
      join(bin, "git"),
      [
        "#!/bin/bash",
        'for arg in "$@"; do',
        '  if [ "$arg" = diff ]; then',
        `    ${JSON.stringify(realGit)} ls-files --debug -- src/file-1.txt | sed -n 's/^  mtime: \\([0-9]*\\):.*/\\1/p' >> ${JSON.stringify(log)}`,
        "    break",
        "  fi",
        "done",
        `exec ${JSON.stringify(realGit)} "$@"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "git"), 0o755);
    const commands: string[] = [];
    const svc = new SandboxChannelAService({
      workspaceRoot: root,
      ...(signal ? { signal } : {}),
      session: {
        exec: async (args: { cmd: string }) => {
          commands.push(args.cmd);
          const child = Bun.spawn(["/bin/bash", "-c", args.cmd], {
            cwd: root,
            env: { ...process.env, TMPDIR: spool, PATH: `${bin}:${SYSTEM_PATH}` },
            stdout: "pipe",
            stderr: "pipe",
          });
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
          ]);
          return { stdout, stderr, exitCode };
        },
      } as unknown as ChannelASession,
    });
    const diffIndexMtimes = () =>
      existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(Number) : [];
    const privateIndexes = () =>
      readdirSync(spool).filter((name) => name.startsWith("opengeni-capture-index."));
    return { svc, commands, diffIndexMtimes, privateIndexes };
  }

  const indexState = (root: string) => ({
    index: readFileSync(join(root, ".git/index")).toString("base64"),
    indexMtimeMs: statSync(join(root, ".git/index")).mtimeMs,
    lockSize: statSync(join(root, ".git/index.lock")).size,
  });

  test("status refreshes once and every diff reuses it while the user's index is locked", async () => {
    try {
      const root = staleLockedRepository();
      const before = indexState(root);
      const { svc, diffIndexMtimes, privateIndexes } = realService(root);
      const diagnostics = new CaptureDiagnostics();
      const result = await readCaptureRepository(svc, "", new CapturePhaseTimings(), diagnostics);

      expect(result.complete).toBe(true);
      if (!result.complete) return;
      expect(result.diff.files.map((file) => file.path).sort()).toEqual([
        "src/file-7.txt",
        "untracked-1.txt",
        "untracked-2.txt",
      ]);
      expect(result.branchDiff?.files.map((file) => file.path).sort()).toEqual([
        "src/file-7.txt",
        "untracked-1.txt",
        "untracked-2.txt",
      ]);
      // Every diff read an index that already held the refresh: no diff
      // rehashed the repository.
      const mtimes = diffIndexMtimes();
      expect(mtimes.length).toBeGreaterThanOrEqual(3);
      expect(mtimes.every((mtime) => mtime === REFRESHED_MTIME)).toBe(true);
      // The user's index and the other process's lock were not touched, and
      // the private copy is gone.
      expect(indexState(root)).toEqual(before);
      expect(privateIndexes()).toEqual([]);
      expect(diagnostics.summary()).toContain("repo1[index=private,tracked=400,");
      expect(diagnostics.summary()).toContain("statusIndexWritten=1");
      expect(diagnostics.summary()).toContain("cleanup=ok]");
      expect(diagnostics.summary()).not.toContain("src/");
    } finally {
      cleanup();
    }
  }, 60_000);

  test("the private index is removed when a diff fails", async () => {
    try {
      const root = staleLockedRepository();
      const before = indexState(root);
      const { svc, privateIndexes } = realService(root);
      const diagnostics = new CaptureDiagnostics();
      let opened = 0;
      const result = await readCaptureRepository(
        {
          gitStatus: (request) => svc.gitStatus(request),
          gitDiff: async () => {
            opened = privateIndexes().length;
            throw new ChannelAUnavailableError("diff transport failed");
          },
          gitCaptureStatus: (path) => svc.gitCaptureStatus(path),
          closePrivateGitIndex: (index) => svc.closePrivateGitIndex(index),
        },
        "",
        new CapturePhaseTimings(),
        diagnostics,
      );
      expect(result).toEqual({ complete: false, degradedReason: "repository_read_unavailable" });
      expect(opened).toBe(1);
      expect(privateIndexes()).toEqual([]);
      expect(indexState(root)).toEqual(before);
      expect(diagnostics.summary()).toContain("cleanup=ok]");
    } finally {
      cleanup();
    }
  }, 60_000);

  test("the private index is removed after the capture is cancelled mid-read", async () => {
    try {
      const root = staleLockedRepository();
      const before = indexState(root);
      const owner = new AbortController();
      const { svc, commands, privateIndexes } = realService(root, owner.signal);
      let opened = 0;
      const outcome = await readCaptureRepository(
        {
          gitStatus: (request) => svc.gitStatus(request),
          gitCaptureStatus: async (path) => {
            const status = await svc.gitCaptureStatus(path);
            // The capture deadline fires between status and the diffs.
            opened = privateIndexes().length;
            owner.abort("capture deadline");
            return status;
          },
          gitDiff: (request, options) => svc.gitDiff(request, options),
          closePrivateGitIndex: (index) => svc.closePrivateGitIndex(index),
        },
        "",
      ).then(
        (value) => value,
        (error: unknown) => error,
      );
      expect(outcome).toEqual({ complete: false, degradedReason: "repository_read_unavailable" });
      expect(opened).toBe(1);
      expect(commands.some((cmd) => cmd.includes("opengeni-untracked-list"))).toBe(false);
      expect(privateIndexes()).toEqual([]);
      expect(indexState(root)).toEqual(before);
    } finally {
      cleanup();
    }
  }, 60_000);

  test("without a lock, status saves its refresh into the user's index and adds no operations", async () => {
    try {
      const root = staleLockedRepository(false);
      const { svc, commands, diffIndexMtimes, privateIndexes } = realService(root);
      const diagnostics = new CaptureDiagnostics();
      const result = await readCaptureRepository(svc, "", new CapturePhaseTimings(), diagnostics);
      expect(result.complete).toBe(true);
      // Status refreshed and saved the user's index, so no diff rehashed and
      // the next capture starts from a fresh index.
      const mtimes = diffIndexMtimes();
      expect(mtimes.length).toBeGreaterThanOrEqual(3);
      expect(mtimes.every((mtime) => mtime === REFRESHED_MTIME)).toBe(true);
      expect(privateIndexes()).toEqual([]);
      expect(diagnostics.summary()).toContain("repo1[index=user,tracked=400,");
      expect(diagnostics.summary()).toContain("statusIndexWritten=1");
      expect(diagnostics.summary()).not.toContain("cleanup=");
      // The same provider operations as a plain status read.
      const plainRoot = staleLockedRepository(false);
      const plain = realService(plainRoot);
      await readCaptureRepository(
        {
          gitStatus: (request) => plain.svc.gitStatus(request),
          gitDiff: (r) => plain.svc.gitDiff(r),
        },
        "",
      );
      expect(commands.length).toBe(plain.commands.length);
    } finally {
      cleanup();
    }
  }, 60_000);

  test("a service without private indexes reads the user's index as before", async () => {
    try {
      const root = staleLockedRepository();
      const { svc } = realService(root);
      const diagnostics = new CaptureDiagnostics();
      const result = await readCaptureRepository(
        {
          gitStatus: (request) => svc.gitStatus(request),
          gitDiff: (request) => svc.gitDiff(request),
        },
        "",
        new CapturePhaseTimings(),
        diagnostics,
      );
      expect(result.complete).toBe(true);
      expect(diagnostics.summary()).toContain("repo1[index=user]");
    } finally {
      cleanup();
    }
  }, 60_000);
});

describe("workspace-capture — content-free phase timing", () => {
  test("diagnostics carry only numbers and fixed labels", () => {
    const diagnostics = new CaptureDiagnostics();
    expect(diagnostics.suffix()).toBe("");
    diagnostics.hostPressure = { cpuSome10: 1.234, memAvailableMiB: 2048, load1: 7 };
    diagnostics.discovery = "command_timed_out";
    const first = diagnostics.repository();
    first.index = "private";
    first.cleanup = "ok";
    first.report = {
      trackedFiles: 80_000,
      untrackedFiles: 300,
      changedFiles: 2,
      statusReadMs: 40,
      statusRefreshMs: 61_000,
      statusWorktreesMs: 61_100,
      statusIndexMs: 5,
      statusUntrackedMs: 900,
      statusIndexWritten: true,
    };
    diagnostics.repository().index = "split_index";
    expect(diagnostics.suffix()).toBe(
      " host[cpuSome10=1.23,memAvailableMiB=2048,load1=7] discovery=command_timed_out" +
        " repo1[index=private,tracked=80000,changed=2,untracked=300,statusRead=40ms," +
        "statusRefresh=61000ms,statusWorktrees=61100ms,statusIndex=5ms,statusUntracked=900ms," +
        "statusIndexWritten=1,cleanup=ok] repo2[index=split_index]",
    );
  });

  test("many repositories list the first and the slowest only", () => {
    const diagnostics = new CaptureDiagnostics();
    diagnostics.discovery = "ok";
    for (let position = 0; position < 256; position++) {
      const repository = diagnostics.repository();
      repository.index = "private";
      repository.report = {
        trackedFiles: 10,
        untrackedFiles: 0,
        changedFiles: 0,
        statusReadMs: 1,
        statusRefreshMs: position === 200 ? 50_000 : 1,
        statusWorktreesMs: 1,
        statusIndexMs: 1,
        statusUntrackedMs: 1,
        statusIndexWritten: false,
      };
    }
    const summary = diagnostics.summary();
    expect(summary.match(/repo\d+\[/g)).toHaveLength(16);
    expect(summary).toContain("repo1[");
    expect(summary).toContain("repo8[");
    expect(summary).toContain("repo201[");
    expect(summary).toContain("repos+240more");
    expect(summary.length).toBeLessThan(4_096);
  });

  test("reports completed and running phases with durations and counts only", async () => {
    let now = 1_000;
    const timings = new CapturePhaseTimings(() => now);
    await timings.time("git_status", async () => {
      now += 812;
    });
    for (const ms of [50, 200, 50]) {
      await timings.time("file_read", async () => {
        now += ms;
      });
    }
    let finish!: () => void;
    const running = timings.time(
      "working_diff",
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    now += 5_000;
    expect(timings.summary()).toBe(
      "git_status=812ms,working_diff=5000ms(running),file_read=300ms/3max200ms",
    );
    finish();
    await running;
    expect(timings.summary()).toBe(
      "git_status=812ms,working_diff=5000ms,file_read=300ms/3max200ms",
    );
  });

  test("the longest call includes one still running", async () => {
    let now = 0;
    const timings = new CapturePhaseTimings(() => now);
    await timings.time("file_read", async () => {
      now += 10;
    });
    void timings.time("file_read", () => new Promise<void>(() => undefined));
    now += 7_000;
    expect(timings.summary()).toBe("file_read=7010ms/2max7000ms(running)");
  });

  test("a failed phase still records its time", async () => {
    let now = 0;
    const timings = new CapturePhaseTimings(() => now);
    await expect(
      timings.time("branch_diff", async () => {
        now += 40;
        throw new Error("no origin/HEAD");
      }),
    ).rejects.toThrow("no origin/HEAD");
    expect(timings.summary()).toBe("branch_diff=40ms");
    expect(new CapturePhaseTimings().summary()).toBe("none");
  });

  test("phase names are fixed identifiers", () => {
    for (const phase of CAPTURE_PHASES) expect(phase).toMatch(/^[a-z_]+$/);
    expect(new Set(CAPTURE_PHASES).size).toBe(CAPTURE_PHASES.length);
  });

  test("a repository read times status and both diffs, and shows the one still running", async () => {
    let now = 0;
    const timings = new CapturePhaseTimings(() => now);
    let release!: () => void;
    const hung = new Promise<void>((resolve) => (release = resolve));
    const read = readCaptureRepository(
      {
        gitStatus: async () => {
          now += 10;
          return {
            isRepo: true as const,
            head: "main",
            headOid: null,
            detached: false,
            upstream: null,
            ahead: 0,
            behind: 0,
            files: [],
            revision: 0,
          };
        },
        gitDiff: async (request) => {
          if (request.fromRef === "HEAD") {
            await hung;
          }
          return { files: [], revision: 0 };
        },
      },
      "api",
      timings,
    );
    await Bun.sleep(0);
    await Bun.sleep(0);
    now += 90_000;
    expect(timings.summary()).toBe("git_status=10ms,working_diff=90000ms(running),branch_diff=0ms");
    release();
    await read;
  });
});

describe("workspace-capture — path & key helpers", () => {
  test("joinRepoPath prefixes only non-root repos", () => {
    expect(joinRepoPath("", "src/main.js")).toBe("src/main.js");
    expect(joinRepoPath(".", "src/main.js")).toBe("src/main.js");
    expect(joinRepoPath("web", "src/main.js")).toBe("web/src/main.js");
    expect(joinRepoPath("web/", "src/main.js")).toBe("web/src/main.js");
  });
  test("blobKey is content-addressed under the session prefix", () => {
    expect(blobKey("ws", "sess", "abc123")).toBe("workspace-captures/ws/sess/blobs/abc123");
  });
});

describe("workspace-capture — durable change fingerprint", () => {
  const noFiles: WorkspaceCaptureFile[] = [];

  test("exact HEAD identity distinguishes same-tree commits and stays stable", () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-workspace-capture-head-"));
    const git = (...args: string[]): string =>
      execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

    try {
      git("init", "-q");
      git("config", "user.email", "test@opengeni.dev");
      git("config", "user.name", "Opengeni Test");
      git("config", "commit.gpgsign", "false");
      writeFileSync(join(root, "same.txt"), "same tree\n");
      git("add", "same.txt");
      git("commit", "-q", "-m", "first");
      const firstOid = git("rev-parse", "HEAD");
      const firstTree = git("rev-parse", "HEAD^{tree}");

      git("commit", "-q", "--allow-empty", "-m", "second");
      const secondOid = git("rev-parse", "HEAD");
      const secondTree = git("rev-parse", "HEAD^{tree}");

      expect(secondTree).toBe(firstTree);
      expect(secondOid).not.toBe(firstOid);
      const firstFingerprint = changeFingerprint([captureRepo({ headOid: firstOid })], noFiles);
      expect(changeFingerprint([captureRepo({ headOid: firstOid })], noFiles)).toBe(
        firstFingerprint,
      );
      expect(changeFingerprint([captureRepo({ headOid: secondOid })], noFiles)).not.toBe(
        firstFingerprint,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("legacy and unborn null identity agree without assuming an object-id width", () => {
    const legacy = changeFingerprint([captureRepo({ head: null, headOid: undefined })], noFiles);
    const unborn = changeFingerprint([captureRepo({ head: null, headOid: null })], noFiles);
    const sha1 = changeFingerprint([captureRepo({ headOid: "a".repeat(40) })], noFiles);
    const sha256 = changeFingerprint([captureRepo({ headOid: "a".repeat(64) })], noFiles);

    expect(legacy).toBe(unborn);
    expect(sha1).not.toBe(sha256);
    expect(sha1).not.toBe(unborn);
    expect(sha256).not.toBe(unborn);
  });

  test("binary or truncated diff surfaces remain stable unless HEAD identity changes", () => {
    const branchDiff = [
      {
        ...committedBranchDiff(),
        isBinary: true,
        additions: 0,
        deletions: 0,
        hunks: [],
        truncated: true,
      },
    ];
    const first = captureRepo({ headOid: "b".repeat(40), branchDiff });
    const same = captureRepo({ headOid: "b".repeat(40), branchDiff });
    const next = captureRepo({ headOid: "c".repeat(40), branchDiff });

    expect(changeFingerprint([first], noFiles)).toBe(changeFingerprint([same], noFiles));
    expect(changeFingerprint([first], noFiles)).not.toBe(changeFingerprint([next], noFiles));
  });

  test("a committed-only branch diff cannot deduplicate against the prior clean revision", () => {
    const cleanFingerprint = changeFingerprint([captureRepo()], noFiles);
    const committedFingerprint = changeFingerprint(
      [captureRepo({ ahead: 1, branchDiff: [committedBranchDiff()] })],
      noFiles,
    );

    expect(committedFingerprint).not.toBe(cleanFingerprint);
    expect(
      changeFingerprint(
        [captureRepo({ ahead: 1, branchDiff: [committedBranchDiff("newer")] })],
        noFiles,
      ),
    ).not.toBe(committedFingerprint);
    expect(
      changeFingerprint([captureRepo({ ahead: 2, branchDiff: [committedBranchDiff()] })], noFiles),
    ).not.toBe(committedFingerprint);
  });

  test("identical clean and committed states remain order-independent and empty-turn stable", () => {
    expect(changeFingerprint([captureRepo()], noFiles)).toBe(
      changeFingerprint([captureRepo()], noFiles),
    );

    const first = captureRepo({ ahead: 1, branchDiff: [committedBranchDiff()] });
    const second = captureRepo({
      root: "packages/web",
      ahead: 1,
      branchDiff: [{ ...committedBranchDiff(), path: "src/web.ts" }],
    });

    expect(changeFingerprint([first, second], noFiles)).toBe(
      changeFingerprint([second, first], noFiles),
    );
  });
});

describe("workspace-capture — GC key-math", () => {
  const row = (id: string, blobKeys: string[]) => ({
    id,
    manifestKey: `m/${id}`,
    treeIndexKey: `t/${id}`,
    blobKeys,
  });

  test("latest retained refs survive both delayed predecessor GC and successor GC", () => {
    const unchangedHash = "a".repeat(64);
    const staleHash = "b".repeat(64);
    const latestKey = blobKey("ws", "sess", `${crypto.randomUUID()}/${unchangedHash}`);
    const staleKey = blobKey("ws", "sess", `${crypto.randomUUID()}/${staleHash}`);
    const latest = row("latest", [latestKey]);
    const stale = row("stale", [staleKey]);
    // This delete plan can remain in flight while a new turn begins.
    const predecessorGc = computeWorkspaceCaptureGcPlan([latest, stale], 1);
    const refs = retainedCaptureBlobRefs("ws", "sess", latest.blobKeys);
    expect(refs.get(unchangedHash)).toBe(latestKey);
    expect(refs.has(staleHash)).toBe(false);
    expect(predecessorGc.deleteBlobKeys).toEqual([staleKey]);
    // Reusing the latest key also keeps it alive when its original row expires.
    const successor = row("successor", [...refs.values()]);
    expect(computeWorkspaceCaptureGcPlan([successor, latest], 1).deleteBlobKeys).toEqual([]);
  });

  test("reuse recognizes legacy and namespaced hashes without adopting other sessions' keys", () => {
    const legacyHash = "a".repeat(64);
    const modernHash = "b".repeat(64);
    const legacy = blobKey("ws", "sess", legacyHash);
    const modern = blobKey("ws", "sess", `${crypto.randomUUID()}/${modernHash}`);
    const refs = retainedCaptureBlobRefs("ws", "sess", [
      legacy,
      modern,
      blobKey("ws", "other-session", "c".repeat(64)),
      blobKey("ws", "sess", "not-a-content-hash"),
    ]);
    expect([...refs.entries()]).toEqual([
      [legacyHash, legacy],
      [modernHash, modern],
    ]);
  });

  test("evicts revisions beyond keep-N and deletes their per-revision keys", () => {
    // newest-first: 12 rows, keep 10 → 2 evicted (the two oldest = last two).
    const rows = Array.from({ length: 12 }, (_, i) => row(`r${11 - i}`, [`blob-${11 - i}`]));
    const plan = computeWorkspaceCaptureGcPlan(rows, 10);
    expect(plan.evictedRowIds.sort()).toEqual(["r0", "r1"]);
    expect(plan.deletePerRevisionKeys.sort()).toEqual(["m/r0", "m/r1", "t/r0", "t/r1"]);
    // each evicted revision owns a unique blob → both deleted.
    expect(plan.deleteBlobKeys.sort()).toEqual(["blob-0", "blob-1"]);
  });

  test("a content-addressed blob shared with a SURVIVING revision is NOT deleted", () => {
    // r2,r1 survive (keep 2); r0 evicted. r0 shares "shared" with r2, owns "only0".
    const rows = [row("r2", ["shared", "s2"]), row("r1", ["s1"]), row("r0", ["shared", "only0"])];
    const plan = computeWorkspaceCaptureGcPlan(rows, 2);
    expect(plan.evictedRowIds).toEqual(["r0"]);
    expect(plan.deleteBlobKeys).toEqual(["only0"]); // "shared" preserved
    expect(plan.deleteBlobKeys).not.toContain("shared");
  });

  test("nothing evicted when rows <= keep-N", () => {
    const rows = [row("r1", ["a"]), row("r0", ["b"])];
    expect(computeWorkspaceCaptureGcPlan(rows, 10)).toEqual({
      evictedRowIds: [],
      deleteBlobKeys: [],
      deletePerRevisionKeys: [],
    });
  });

  test("de-dupes a blob owned by two evicted revisions into one delete", () => {
    const rows = [row("r2", ["keep"]), row("r1", ["dup"]), row("r0", ["dup"])];
    const plan = computeWorkspaceCaptureGcPlan(rows, 1);
    expect(plan.evictedRowIds.sort()).toEqual(["r0", "r1"]);
    expect(plan.deleteBlobKeys).toEqual(["dup"]);
  });
});

describe("workspace-capture — manifest & event serialization", () => {
  function diffEntry(path: string, lineCount: number): WorkspaceCaptureRepo["diff"][number] {
    return {
      path,
      oldPath: null,
      status: "modified",
      isBinary: false,
      isImage: false,
      additions: lineCount,
      deletions: 0,
      hunks: [
        {
          oldStart: 1,
          oldLines: 0,
          newStart: 1,
          newLines: lineCount,
          header: "@@ -1,0 +1 @@",
          lines: Array.from({ length: lineCount }, (_, index) => ({
            type: "add" as const,
            oldNo: null,
            newNo: index + 1,
            text: `line ${index} ${"x".repeat(60)}`,
          })),
        },
      ],
      truncated: false,
    };
  }

  function manyRepoManifest(): WorkspaceCaptureManifest {
    // A workspace of many checkouts whose branch comparison spans thousands of
    // changed lines each: the shape that produced ~900 MB manifests.
    const repos: WorkspaceCaptureRepo[] = Array.from({ length: 6 }, (_, index) => ({
      root: `repo-${index}`,
      head: "feature",
      headOid: null,
      detached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      status: [],
      diff: [diffEntry("small.ts", 3)],
      branchDiff: [diffEntry("big.ts", 2_000), diffEntry("other.ts", 500)],
    }));
    return WorkspaceCaptureManifest.parse({
      version: 1,
      revision: 1,
      capturedAt: "2026-07-08T00:00:00.000Z",
      turnId: "turn-1",
      leaseEpoch: 1,
      treeIndex: {
        name: "",
        path: "",
        type: "dir",
        sizeBytes: null,
        mtimeMs: null,
        mode: null,
        truncated: false,
      },
      treeTruncated: false,
      repos,
      files: [],
      stats: {
        repoCount: repos.length,
        fileCount: 0,
        additions: 18,
        deletions: 0,
        totalBytes: 0,
        tooLargeCount: 0,
        binaryCount: 0,
        treeEntryCount: 1,
        treeTruncated: false,
        durationMs: 1,
        fingerprint: "fp",
      },
    });
  }

  test("a manifest that fits is serialized unchanged", () => {
    const manifest = manyRepoManifest();
    const bytes = serializeCaptureManifest(manifest, 10 * 1024 * 1024);
    expect(bytes).not.toBeNull();
    expect(new TextDecoder().decode(bytes!)).toBe(JSON.stringify(manifest));
  });

  test("an oversized manifest sheds the largest branch hunks first and stays within the bound", () => {
    const manifest = manyRepoManifest();
    const full = new TextEncoder().encode(JSON.stringify(manifest)).byteLength;
    const maxBytes = Math.floor(full / 3);
    const bytes = serializeCaptureManifest(manifest, maxBytes);
    expect(bytes).not.toBeNull();
    expect(bytes!.byteLength).toBeLessThanOrEqual(maxBytes);
    const bounded = WorkspaceCaptureManifest.parse(JSON.parse(new TextDecoder().decode(bytes!)));
    // Identity, stats and every entry survive; only hunks were dropped.
    expect(bounded.revision).toBe(manifest.revision);
    expect(bounded.stats).toEqual(manifest.stats);
    for (const repo of bounded.repos) {
      expect(repo.diff[0]!.hunks).toHaveLength(1);
      expect(repo.diff[0]!.truncated).toBe(false);
      expect(repo.branchDiff!.map((entry) => entry.path)).toEqual(["big.ts", "other.ts"]);
      expect(repo.branchDiff![0]!.additions).toBe(2_000);
    }
    const shed = bounded.repos.flatMap((repo) => repo.branchDiff!).filter((e) => e.truncated);
    expect(shed.length).toBeGreaterThan(0);
    for (const entry of shed) expect(entry.hunks).toEqual([]);
    // Largest first: no smaller branch entry is shed while a larger one keeps hunks.
    expect(
      bounded.repos.some(
        (repo) => repo.branchDiff![0]!.hunks.length > 0 && repo.branchDiff![1]!.truncated,
      ),
    ).toBe(false);
    // The input manifest is not mutated.
    expect(manifest.repos[0]!.branchDiff![0]!.hunks).toHaveLength(1);
  });

  test("working-tree hunks are shed only after every branch hunk", () => {
    const manifest = manyRepoManifest();
    const withoutBranchHunks = {
      ...manifest,
      repos: manifest.repos.map((repo) => ({
        ...repo,
        branchDiff: repo.branchDiff!.map((entry) => ({ ...entry, hunks: [], truncated: true })),
      })),
    };
    const maxBytes = new TextEncoder().encode(JSON.stringify(withoutBranchHunks)).byteLength - 1;
    const bounded = JSON.parse(
      new TextDecoder().decode(serializeCaptureManifest(manifest, maxBytes)!),
    ) as WorkspaceCaptureManifest;
    expect(bounded.repos.every((repo) => repo.branchDiff!.every((entry) => entry.truncated))).toBe(
      true,
    );
    expect(bounded.repos.some((repo) => repo.diff[0]!.truncated)).toBe(true);
  });

  test("a manifest that cannot fit even without hunks is refused", () => {
    expect(serializeCaptureManifest(manyRepoManifest(), 512)).toBeNull();
  });

  test("a manifest round-trips through JSON and parses under the contract", () => {
    const manifest = {
      version: 1 as const,
      revision: 3,
      capturedAt: new Date().toISOString(),
      turnId: "turn-1",
      leaseEpoch: 7,
      treeIndex: {
        name: "",
        path: "",
        type: "dir",
        sizeBytes: null,
        mtimeMs: null,
        mode: null,
        children: [
          {
            name: "src",
            path: "src",
            type: "dir",
            sizeBytes: null,
            mtimeMs: 1,
            mode: 493,
            truncated: false,
            children: [],
          },
          {
            name: "node_modules",
            path: "node_modules",
            type: "dir",
            sizeBytes: null,
            mtimeMs: 1,
            mode: 493,
            truncated: true,
            children: [],
          },
        ],
        truncated: false,
      },
      treeTruncated: false,
      repos: [
        {
          root: "",
          head: "main",
          headOid: "0123456789abcdef0123456789abcdef01234567",
          detached: false,
          upstream: null,
          ahead: 0,
          behind: 0,
          status: [
            {
              path: "a.txt",
              oldPath: null,
              index: null,
              worktree: "modified" as const,
              isConflicted: false,
            },
          ],
          diff: [
            {
              path: "a.txt",
              oldPath: null,
              status: "modified" as const,
              isBinary: false,
              isImage: false,
              additions: 1,
              deletions: 0,
              hunks: [],
              truncated: false,
            },
          ],
        },
      ],
      files: [
        {
          path: "a.txt",
          status: "modified" as const,
          hash: "h1",
          baseHash: null,
          contentRef: "workspace-captures/ws/s/blobs/h1",
          sizeBytes: 4,
          isBinary: false,
          tooLarge: false,
          deleted: false,
        },
        {
          path: "big.bin",
          status: "modified" as const,
          hash: null,
          baseHash: null,
          contentRef: null,
          sizeBytes: 5 * 1024 * 1024,
          isBinary: false,
          tooLarge: true,
          deleted: false,
        },
        {
          path: "gone.txt",
          status: "deleted" as const,
          hash: null,
          baseHash: null,
          contentRef: null,
          sizeBytes: 0,
          isBinary: false,
          tooLarge: false,
          deleted: true,
        },
      ],
      stats: {
        repoCount: 1,
        fileCount: 3,
        additions: 1,
        deletions: 0,
        totalBytes: 4,
        tooLargeCount: 1,
        binaryCount: 0,
        treeEntryCount: 2,
        treeTruncated: false,
        durationMs: 12,
      },
    };
    const parsed = WorkspaceCaptureManifest.parse(JSON.parse(JSON.stringify(manifest)));
    expect(parsed.revision).toBe(3);
    expect(parsed.repos[0]?.headOid).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(parsed.files.find((f) => f.tooLarge)?.contentRef).toBeNull();
    expect(parsed.files.find((f) => f.deleted)?.status).toBe("deleted");
  });

  test("the announce payload parses under the contract (metadata only)", () => {
    const payload = {
      revision: 3,
      turnId: "t1",
      capturedAt: new Date().toISOString(),
      leaseEpoch: 7,
      stats: {
        repoCount: 1,
        fileCount: 1,
        additions: 1,
        deletions: 0,
        totalBytes: 4,
        tooLargeCount: 0,
        binaryCount: 0,
        treeEntryCount: 1,
        treeTruncated: false,
        durationMs: 5,
      },
    };
    expect(() => WorkspaceRevisionCapturedPayload.parse(payload)).not.toThrow();
  });

  test("the degraded announce payload parses under the contract (metadata only)", () => {
    expect(() =>
      WorkspaceRevisionDegradedPayload.parse({
        revision: 4,
        turnId: "t2",
        capturedAt: new Date().toISOString(),
        leaseEpoch: 8,
        reason: "repository_discovery_result_limit_exceeded",
      }),
    ).not.toThrow();
    expect(() =>
      WorkspaceRevisionDegradedPayload.parse({
        revision: 5,
        turnId: "t3",
        capturedAt: new Date().toISOString(),
        leaseEpoch: 8,
        reason: "repository_read_unavailable",
      }),
    ).not.toThrow();
  });
});

describe("workspace-capture — pre-service skip gates", () => {
  test("queued work skips capture entirely", async () => {
    let started = false;
    await captureWhileIdle({
      hasPendingWork: async () => true,
      capture: async () => {
        started = true;
      },
    });
    expect(started).toBe(false);
  });

  test("a hung queue lookup cannot hold up finalization", async () => {
    const started = performance.now();
    let captured = false;
    await captureWhileIdle({
      hasPendingWork: () => new Promise(() => {}),
      capture: async () => {
        captured = true;
      },
    });
    expect(captured).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("owner cancellation interrupts a hung queue lookup", async () => {
    const owner = new AbortController();
    let captured = false;
    await captureWhileIdle({
      signal: owner.signal,
      hasPendingWork: () => {
        queueMicrotask(() => owner.abort());
        return new Promise(() => {});
      },
      capture: async () => {
        captured = true;
      },
    });
    expect(captured).toBe(false);
  });

  test("new work interrupts a stalled provider read, including a lost wake event", async () => {
    let pending = false;
    let reads = 0;
    let releaseRead!: (session: ChannelASession) => void;
    const startedAt = performance.now();
    await captureWhileIdle({
      hasPendingWork: async () => pending,
      capture: (signal) =>
        captureWorkspaceRevision({
          ...baseInput(),
          settings: testSettings({ workspaceCaptureEnabled: true }),
          signal,
          objectStorage: forbiddenStorage(),
          openReadSession: async () => {
            reads += 1;
            pending = true;
            return await new Promise<ChannelASession>((resolve) => {
              releaseRead = resolve;
            });
          },
        }),
    });
    expect(reads).toBe(1);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    // The uncancellable provider response arrives after the turn can proceed.
    // Its aborted continuation must not access the database or publish a cache.
    releaseRead(dummySession);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  test("an idle capture finishes and releases its queue poller", async () => {
    let checks = 0;
    await captureWhileIdle({
      hasPendingWork: async () => {
        checks += 1;
        return false;
      },
      capture: async (signal) => {
        expect(signal.aborted).toBe(false);
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(checks).toBe(1);
  });

  test("an already-cancelled Steer/Pause owner returns before touching storage or db", async () => {
    const controller = new AbortController();
    controller.abort(new Error("STEER"));
    await expect(
      captureWorkspaceRevision({
        ...baseInput(),
        objectStorage: forbiddenStorage(),
        signal: controller.signal,
      }),
    ).resolves.toBeUndefined();
  });

  test("flag off → returns without touching storage or db", async () => {
    let opened = false;
    await expect(
      captureWorkspaceRevision({
        ...baseInput(),
        settings: testSettings({ workspaceCaptureEnabled: false }),
        objectStorage: forbiddenStorage(),
        openReadSession: async () => {
          opened = true;
          return await new Promise<ChannelASession>(() => {});
        },
      }),
    ).resolves.toBeUndefined();
    expect(opened).toBe(false);
  });

  test("capture failure keeps its stage visible without exposing provider errors", async () => {
    const warnings: string[] = [];
    await captureWorkspaceRevision({
      ...baseInput(),
      settings: testSettings({ workspaceCaptureEnabled: true }),
      objectStorage: forbiddenStorage(),
      openReadSession: async () => {
        throw new Error("provider unavailable: secret-token-and-private-path");
      },
      observability: {
        warn: (message: string) => warnings.push(message),
        incrementCounter: () => {},
        incrementGauge: () => {},
      } as unknown as typeof observability,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("stage=open_read_session reason=operation_failed");
    expect(warnings[0]).toMatch(/ phases=open_read_session=\d+ms; review cache not updated$/);
    expect(warnings[0]).not.toContain("secret-token");
  });

  test("a capture failed at its deadline reports its reads again once they settle", async () => {
    jest.useFakeTimers();
    try {
      const warnings: string[] = [];
      const infos: string[] = [];
      let release!: (session: ChannelASession) => void;
      const capture = captureWorkspaceRevision({
        ...baseInput(),
        settings: testSettings({ workspaceCaptureEnabled: true }),
        objectStorage: forbiddenStorage(),
        openReadSession: () => new Promise<ChannelASession>((resolve) => (release = resolve)),
        observability: {
          warn: (message: string) => warnings.push(message),
          info: (message: string) => infos.push(message),
          incrementCounter: () => {},
          incrementGauge: () => {},
        } as unknown as typeof observability,
      });
      await Promise.resolve();
      jest.advanceTimersByTime(CAPTURE_TIMEOUT_MS + 1);
      await capture;
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("reason=deadline_exceeded");
      expect(warnings[0]).toContain("open_read_session=");
      expect(infos).toEqual([]);
      release(dummySession);
      for (let i = 0; i < 20 && infos.length === 0; i++) await Promise.resolve();
      expect(infos).toHaveLength(1);
      expect(infos[0]).toMatch(
        /^workspace capture reads settled after its deadline — durationMs=\d+ phases=open_read_session=\d+ms$/,
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test("storage null → returns without touching db", async () => {
    await expect(
      captureWorkspaceRevision({
        ...baseInput(),
        objectStorage: null,
      }),
    ).resolves.toBeUndefined();
  });

  test("B6: a box-exec failure is swallowed — never throws past the boundary", async () => {
    // A session whose exec rejects makes detectRepos() throw at the very first
    // step. captureWorkspaceRevision must resolve (the turn already completed) and
    // touch neither the db nor storage — proving "turn outcome unaffected".
    const throwingSession = {
      exec: async () => {
        throw new Error("box exec failed");
      },
    } as unknown as ChannelASession;
    await expect(
      captureWorkspaceRevision({
        ...baseInput(),
        objectStorage: forbiddenStorage(),
        session: throwingSession,
      }),
    ).resolves.toBeUndefined();
  });
});

describe("workspace-capture — fresh provider read handle", () => {
  test("resumes the same instance with the current exact provider state", async () => {
    const state = { sandboxId: "sb-exact" };
    const original = { state } as unknown as ChannelASession;
    const reopened = { state: { sandboxId: "sb-exact" } } as unknown as ChannelASession;
    let receivedState: unknown;
    const selected = await openFreshWorkspaceCaptureSession({
      backendId: "modal",
      client: {
        resume: async (value: unknown) => {
          receivedState = value;
          return reopened;
        },
      },
      session: original,
      expectedInstanceId: "sb-exact",
    });
    expect(receivedState).toEqual({ sandboxId: "sb-exact", ownsSandbox: false });
    expect(receivedState).not.toBe(state);
    expect(selected).toBe(reopened);
  });

  test("fails closed when resume returns a different provider instance", async () => {
    const original = {
      state: { sandboxId: "sb-expected" },
    } as unknown as ChannelASession;
    await expect(
      openFreshWorkspaceCaptureSession({
        backendId: "modal",
        client: {
          resume: async () => ({ state: { sandboxId: "sb-rival" } }),
        },
        session: original,
        expectedInstanceId: "sb-expected",
      }),
    ).rejects.toThrow(
      "workspace capture reopened provider instance sb-rival, expected sb-expected",
    );
  });

  test("uses the existing handle when its provider cannot resume", async () => {
    const original = {} as ChannelASession;
    await expect(
      openFreshWorkspaceCaptureSession({
        backendId: "modal",
        client: {},
        session: original,
        expectedInstanceId: "selfhosted-agent",
      }),
    ).resolves.toBe(original);
  });

  test("never invokes a non-Modal provider's potentially mutating resume contract", async () => {
    const original = { state: { containerId: "container-exact" } } as unknown as ChannelASession;
    let resumeCalled = false;
    const selected = await openFreshWorkspaceCaptureSession({
      backendId: "docker",
      client: {
        resume: async () => {
          resumeCalled = true;
          return { state: { containerId: "container-replacement" } };
        },
      },
      session: original,
      expectedInstanceId: "container-exact",
    });
    expect(selected).toBe(original);
    expect(resumeCalled).toBe(false);
  });
});

describe("workspace-capture — B7 static safety guard", () => {
  const source = readFileSync(
    join(here, "..", "src", "activities", "workspace-capture.ts"),
    "utf8",
  );
  // Strip line comments + block comments so the doctrine words in the header
  // (which explain WHY we never close) don't trip the code grep.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((l) => l.replace(/\/\/.*$/, ""))
    .join("\n");

  test("never calls close()/terminate()/kill() on any session handle", () => {
    expect(code).not.toMatch(/\.close\s*\(/);
    expect(code).not.toMatch(/\bterminate\b/);
    expect(code).not.toMatch(/\bkill\b/);
  });

  test("constructs the Channel-A service only via the un-agent-loop leaf", () => {
    expect(source).toMatch(/from ["']@opengeni\/runtime\/sandbox["']/);
    // never the bare barrel (would pull the agent loop into the capture path).
    expect(source).not.toMatch(/from ["']@opengeni\/runtime["']/);
  });
});
