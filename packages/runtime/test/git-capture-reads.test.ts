// The review capture's untracked reader and private index, run for real.
//
// The single-process reader must write exactly what the portable shell loop
// writes for the same tree (the shell loop stays as the fallback, and old and
// new workers must produce interchangeable rows), keep its confinement, and
// start a fixed number of programs however many files are untracked.

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { SandboxChannelAService } from "../src/sandbox/channel-a";
import { untrackedSnapshotCommand } from "../src/sandbox/channel-a/git-captures";
import {
  CAPTURE_READER_UNSUPPORTED_EXIT,
  captureStatusCommand,
  newPrivateGitIndexName,
  parseCaptureStatus,
  parsePrivateGitIndexClose,
  parseStatusTraceReport,
  parsePrivateGitIndexOpen,
  privateGitIndexCloseCommand,
  privateGitIndexOpenCommand,
  untrackedSnapshotReaderInvocation,
  untrackedSnapshotReaderScript,
} from "../src/sandbox/git-capture-reads";
import { parseHostPressure } from "../src/sandbox/channel-a/git-captures";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporary(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

// Host tools by absolute path, so a task-level wrapper on PATH is never used.
const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin";
function hostTool(name: string): string {
  const path = Bun.which(name, { PATH: SYSTEM_PATH });
  if (!path) throw new Error(`test requires ${name}`);
  return path;
}
const PYTHON = hostTool("python3");

function sh(cwd: string, script: string, env: Record<string, string> = {}) {
  const result = spawnSync("/bin/bash", ["-c", script], {
    cwd,
    env: { ...process.env, PATH: `${SYSTEM_PATH}:${process.env.PATH ?? ""}`, ...env },
    maxBuffer: 256 * 1024 * 1024,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr.toString() };
}

function initRepo(root: string): void {
  const result = sh(
    root,
    [
      "git init -q -b main",
      "git config user.email test@opengeni.local",
      "git config user.name Opengeni",
      "git config commit.gpgsign false",
      "printf 'tracked\\n' > tracked.txt",
      "printf 'ignored/\\n*.log\\n' > .gitignore",
      "git add -A",
      "git commit -q -m base",
    ].join(" && "),
  );
  if (result.status !== 0) throw new Error(result.stderr);
}

/** Every awkward untracked entry the reader must reproduce byte for byte. */
function trickyTree(root: string, outside: string): void {
  initRepo(root);
  writeFileSync(join(outside, "secret.txt"), "outside secret\n");
  writeFileSync(join(root, "plain.txt"), "one\ntwo\n");
  writeFileSync(join(root, "no-newline.txt"), "last line without newline");
  writeFileSync(join(root, "crlf.txt"), "a\r\nb\r\n");
  writeFileSync(join(root, "empty.txt"), "");
  writeFileSync(join(root, "only-newlines.txt"), "\n\n\n");
  writeFileSync(join(root, "with space.txt"), "space\n");
  writeFileSync(join(root, "new\nline.txt"), "newline in name\n");
  writeFileSync(join(root, "tab\tname.txt"), "tab\n");
  writeFileSync(join(root, "ünïcødé-日本.txt"), "unicode ✓\n");
  writeFileSync(
    Buffer.concat([
      Buffer.from(`${root}/`),
      Buffer.from([0x62, 0x61, 0x64, 0xff, 0xfe, 0x2e, 0x74]),
    ]),
    "invalid utf-8 name\n",
  );
  writeFileSync(join(root, "-leading-dash.txt"), "dash\n");
  const random = Buffer.alloc(20_000);
  for (let i = 0; i < random.length; i++) random[i] = (i * 7919 + 13) % 256;
  writeFileSync(join(root, "binary.bin"), random);
  writeFileSync(join(root, "medium.txt"), "medium line\n".repeat(200));
  mkdirSync(join(root, "deep/er/still"), { recursive: true });
  writeFileSync(join(root, "deep/er/still/file.txt"), "deep\n");
  mkdirSync(join(root, "ignored"));
  writeFileSync(join(root, "ignored/hidden.txt"), "ignored\n");
  writeFileSync(join(root, "debug.log"), "ignored\n");
  symlinkSync("plain.txt", join(root, "link-inside"));
  symlinkSync(join(outside, "secret.txt"), join(root, "link-outside"));
  symlinkSync("does-not-exist", join(root, "link-broken"));
  symlinkSync("deep", join(root, "link-to-dir"));
  // A registered submodule is a tracked gitlink, never untracked content.
  const sub = join(outside, "sub");
  mkdirSync(sub);
  initRepo(sub);
  const added = sh(
    root,
    `git -c protocol.file.allow=always submodule add -q ${JSON.stringify(sub)} vendored && git commit -q -m sub`,
  );
  if (added.status !== 0) throw new Error(added.stderr);
}

function runSnapshot(
  root: string,
  reader: "auto" | "shell",
  maxBytesPerFile: number,
  pathspec = "",
  env: Record<string, string> = {},
) {
  return sh(root, untrackedSnapshotCommand(pathspec, maxBytesPerFile, reader), env);
}

describe("untracked snapshot — single-process reader matches the shell loop", () => {
  for (const max of [8, 1024, 10 * 1024 * 1024]) {
    test(`byte-identical frame for a tricky tree at maxBytesPerFile=${max}`, () => {
      const root = temporary("opengeni-untracked-diff-");
      const outside = temporary("opengeni-untracked-outside-");
      trickyTree(root, outside);
      const shell = runSnapshot(root, "shell", max);
      const auto = runSnapshot(root, "auto", max);
      expect(shell.status).toBe(0);
      expect(auto.status).toBe(0);
      expect(Buffer.compare(auto.stdout, shell.stdout)).toBe(0);
      const text = auto.stdout.toString("latin1");
      expect(text).not.toContain("outside secret");
      expect(text).not.toContain("ignored/hidden.txt");
      expect(text).not.toContain("vendored");
      expect(text).toContain("new\nline.txt");
      expect(auto.stdout.includes(Buffer.from([0x62, 0x61, 0x64, 0xff, 0xfe, 0x2e, 0x74, 0]))).toBe(
        true,
      );
    }, 60_000);
  }

  test("a file over the limit keeps its first 8 KiB, sizes and line counts", () => {
    const root = temporary("opengeni-untracked-large-");
    initRepo(root);
    writeFileSync(join(root, "large.txt"), "0123456789abcdef\n".repeat(70_000));
    writeFileSync(join(root, "large-binary.bin"), Buffer.alloc(1_200_000, 0));
    const shell = runSnapshot(root, "shell", 1024 * 1024);
    const auto = runSnapshot(root, "auto", 1024 * 1024);
    expect(shell.status).toBe(0);
    expect(Buffer.compare(auto.stdout, shell.stdout)).toBe(0);
    expect(auto.stdout.toString("latin1")).toContain(
      ["large.txt", "1190000", "70000", "8192", ""].join("\u0000"),
    );
  }, 60_000);

  test("pathspecs select the same entries", () => {
    const root = temporary("opengeni-untracked-pathspec-");
    const outside = temporary("opengeni-untracked-outside-");
    trickyTree(root, outside);
    const pathspec = " -- 'deep' 'plain.txt' 'link-outside'";
    const shell = runSnapshot(root, "shell", 1024, pathspec);
    const auto = runSnapshot(root, "auto", 1024, pathspec);
    expect(shell.status).toBe(0);
    expect(Buffer.compare(auto.stdout, shell.stdout)).toBe(0);
  }, 60_000);

  test("an embedded repository fails the same way in both readers", () => {
    const root = temporary("opengeni-untracked-nested-");
    initRepo(root);
    mkdirSync(join(root, "nested"));
    initRepo(join(root, "nested"));
    writeFileSync(join(root, "plain.txt"), "plain\n");
    const shell = runSnapshot(root, "shell", 1024);
    const auto = runSnapshot(root, "auto", 1024);
    expect(shell.status).toBe(66);
    expect(auto.status).toBe(66);
  }, 60_000);

  test("falls back to the shell loop when the interpreter cannot run the reader", () => {
    const root = temporary("opengeni-untracked-fallback-");
    const outside = temporary("opengeni-untracked-outside-");
    trickyTree(root, outside);
    const expected = runSnapshot(root, "shell", 1024);
    // The reader's own capability check rejects this interpreter.
    const command = untrackedSnapshotCommand("", 1024, "auto").replace(
      "def supported():\n    try:\n",
      "def supported():\n    return False\n    try:\n",
    );
    expect(command).toContain("return False");
    const fallback = sh(root, command);
    expect(fallback.status).toBe(0);
    expect(Buffer.compare(fallback.stdout, expected.stdout)).toBe(0);
    expect(CAPTURE_READER_UNSUPPORTED_EXIT).toBe(75);
  }, 60_000);
});

describe("untracked snapshot — reader confinement", () => {
  function readList(root: string, entries: Buffer[], max = 1024) {
    const list = join(root, "..", `${root.split("/").pop()}.list`);
    roots.push(list);
    writeFileSync(list, Buffer.concat(entries.flatMap((entry) => [entry, Buffer.from([0])])));
    const result = spawnSync(
      PYTHON,
      ["-I", "-S", "-c", untrackedSnapshotReaderScript(), list, String(max)],
      {
        cwd: root,
        timeout: 10_000,
      },
    );
    return { status: result.status, stdout: result.stdout };
  }

  test("a symlinked directory component is refused before reading", () => {
    const root = temporary("opengeni-reader-dirlink-");
    const outside = temporary("opengeni-reader-outside-");
    writeFileSync(join(outside, "secret.txt"), "outside secret\n");
    symlinkSync(outside, join(root, "escape"));
    const result = readList(root, [Buffer.from("escape/secret.txt")]);
    expect(result.status).toBe(67);
    expect(result.stdout.toString()).not.toContain("outside secret");
  });

  test("dot segments are refused", () => {
    const root = temporary("opengeni-reader-dots-");
    mkdirSync(join(root, "a"));
    writeFileSync(join(root, "a/file"), "x");
    for (const entry of ["../etc/passwd", "a/../a/file", "./a/file", "a//file", "/etc/passwd"]) {
      expect(readList(root, [Buffer.from(entry)]).status).toBe(67);
    }
  });

  test("a leaf symlink reports only its link text", () => {
    const root = temporary("opengeni-reader-leaflink-");
    const outside = temporary("opengeni-reader-outside-");
    writeFileSync(join(outside, "secret.txt"), "outside secret\n");
    symlinkSync(join(outside, "secret.txt"), join(root, "link"));
    const result = readList(root, [Buffer.from("link")]);
    expect(result.status).toBe(0);
    expect(result.stdout.toString()).toContain(join(outside, "secret.txt"));
    expect(result.stdout.toString()).not.toContain("outside secret");
  });

  test("a FIFO, a directory and a missing file fail without hanging", () => {
    const root = temporary("opengeni-reader-special-");
    expect(spawnSync("mkfifo", [join(root, "pipe")]).status).toBe(0);
    mkdirSync(join(root, "dir"));
    expect(readList(root, [Buffer.from("pipe")]).status).toBe(66);
    expect(readList(root, [Buffer.from("dir")]).status).toBe(66);
    expect(readList(root, [Buffer.from("dir/")]).status).toBe(66);
    expect(readList(root, [Buffer.from("missing")]).status).toBe(66);
  });
});

describe("untracked snapshot — programs started per untracked file", () => {
  // Every external program the readers could start is wrapped and logged. The
  // runtime interpreter is looked up on a fixed system PATH and is not counted.
  const TOOLS = [
    "git",
    "mktemp",
    "readlink",
    "wc",
    "tr",
    "od",
    "tail",
    "head",
    "cat",
    "rm",
    "stat",
    "sed",
    "awk",
    "dirname",
    "basename",
    "realpath",
    "ls",
  ];

  function countingService(root: string) {
    const bin = temporary("opengeni-counting-bin-");
    const log = join(bin, "log");
    writeFileSync(log, "");
    for (const tool of TOOLS) {
      const real = Bun.which(tool, { PATH: SYSTEM_PATH });
      if (!real) continue;
      writeFileSync(
        join(bin, tool),
        `#!/bin/bash\nprintf '${tool}\\n' >> ${JSON.stringify(log)}\nexec ${JSON.stringify(real)} "$@"\n`,
      );
      chmodSync(join(bin, tool), 0o755);
    }
    const svc = new SandboxChannelAService({
      workspaceRoot: root,
      session: {
        exec: async (args: { cmd: string }) => {
          const child = Bun.spawn(["/bin/bash", "-c", args.cmd], {
            cwd: root,
            env: { ...process.env, PATH: `${bin}:${SYSTEM_PATH}` },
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
      },
    });
    const started = () => readFileSync(log, "utf8").split("\n").filter(Boolean).length;
    return { svc, started };
  }

  async function programsFor(untracked: number): Promise<number> {
    const root = temporary("opengeni-untracked-count-");
    initRepo(root);
    for (let i = 0; i < untracked; i++) writeFileSync(join(root, `new-${i}.txt`), `file ${i}\n`);
    const { svc, started } = countingService(root);
    const before = started();
    const diff = await svc.gitDiff({
      path: "",
      staged: false,
      includeUntracked: true,
      fromRef: "HEAD",
      pathspec: [],
      contextLines: 3,
      maxBytesPerFile: 1024 * 1024,
    });
    expect(diff.files.filter((file) => file.status === "untracked")).toHaveLength(untracked);
    return started() - before;
  }

  test("the number of programs does not grow with the number of untracked files", async () => {
    const few = await programsFor(5);
    const many = await programsFor(60);
    expect(many).toBe(few);
  }, 120_000);
});

describe("capture diagnostics parsing", () => {
  function spoolSession(
    root: string,
    spool: string,
    fault?: (cmd: string, result: { stdout: string; exitCode: number }) => void,
  ) {
    return {
      exec: async (args: { cmd: string }) => {
        const child = Bun.spawn(["/bin/bash", "-c", args.cmd], {
          cwd: root,
          env: { ...process.env, TMPDIR: spool, PATH: SYSTEM_PATH },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        const result = { stdout, stderr, exitCode };
        fault?.(args.cmd, result);
        return result;
      },
    };
  }

  const DIFF = {
    path: "",
    staged: false,
    includeUntracked: true,
    fromRef: "HEAD",
    pathspec: [],
    contextLines: 3,
    maxBytesPerFile: 1024 * 1024,
  };
  /** Another Git process holds the repository's index lock. */
  const lock = (repo: string) => writeFileSync(join(repo, ".git", "index.lock"), "");

  test("any temporary directory gets a private index that is removed afterwards", async () => {
    const root = temporary("opengeni-private-index-tmp-");
    initRepo(root);
    lock(root);
    const parent = temporary("opengeni-private-index-parent-");
    for (const name of ["my tmp", "tmp-ø-é", "plain"]) {
      const spool = join(parent, name);
      mkdirSync(spool);
      const svc = new SandboxChannelAService({
        workspaceRoot: root,
        session: spoolSession(root, spool),
      });
      const opened = await svc.gitCaptureStatus("");
      expect(opened.index).toBe("private");
      expect(opened.status.isRepo).toBe(true);
      expect(opened.report?.trackedFiles).toBeGreaterThan(0);
      expect(Object.isFrozen(opened.privateIndex?.location)).toBe(true);
      expect(await svc.closePrivateGitIndex(opened.privateIndex!)).toBe(true);
      expect(readdirSync(spool)).toEqual([]);
    }
  }, 60_000);

  test("a temporary directory with a tab never points Git at another index", async () => {
    const root = temporary("opengeni-private-index-tab-");
    initRepo(root);
    const parent = temporary("opengeni-private-index-tab-parent-");
    // An index planted where a receipt cut at its first tab would point.
    mkdirSync(join(parent, "a"));
    const planted = join(parent, "a", "index");
    sh(
      root,
      `cp .git/index '${planted}' && GIT_INDEX_FILE='${planted}' git update-index --add --cacheinfo 100644,$(git hash-object -w tracked.txt),ghost`,
    );
    const before = statSync(planted).mtimeMs;
    lock(root);
    const spool = join(parent, "a\tb");
    mkdirSync(spool);
    const svc = new SandboxChannelAService({
      workspaceRoot: root,
      session: spoolSession(root, spool),
    });
    const opened = await svc.gitCaptureStatus("");
    expect(opened.status.files.map((file) => file.path)).not.toContain("ghost");
    expect(statSync(planted).mtimeMs).toBe(before);
    expect(opened.privateIndex).toBeNull();
    expect(opened.index).toBe("open_failed");
    expect(statSync(planted).mtimeMs).toBe(before);
    expect(readdirSync(spool)).toEqual([]);
  }, 60_000);

  test("an open whose result is lost leaves no copy behind", async () => {
    const root = temporary("opengeni-private-index-retry-");
    initRepo(root);
    lock(root);
    const parent = temporary("opengeni-private-index-retry-parent-");
    const isOpen = (cmd: string) => cmd.includes("--shared-index-path");
    // A transport fault after the open ran (retried once), a garbled receipt,
    // and an open that keeps failing after it ran.
    const faults: Array<(cmd: string, result: { stdout: string; exitCode: number }) => void> = [
      (() => {
        let thrown = false;
        return (cmd: string) => {
          if (isOpen(cmd) && !thrown) {
            thrown = true;
            throw new Error("connection reset");
          }
        };
      })(),
      (cmd, result) => {
        if (isOpen(cmd)) result.stdout = "garbled";
      },
      (cmd) => {
        if (isOpen(cmd)) throw new Error("connection reset");
      },
    ];
    for (const [position, fault] of faults.entries()) {
      const spool = join(parent, String(position));
      mkdirSync(spool);
      const svc = new SandboxChannelAService({
        workspaceRoot: root,
        session: spoolSession(root, spool, fault),
      });
      const opened = await svc.gitCaptureStatus("").catch(() => null);
      if (opened?.privateIndex) await svc.closePrivateGitIndex(opened.privateIndex);
      expect(readdirSync(spool)).toEqual([]);
    }
  }, 60_000);

  test("two opens of one name at once never remove each other's index", async () => {
    const root = temporary("opengeni-private-index-race-");
    initRepo(root);
    sh(root, "mkdir many && for i in $(seq 1 3000); do : > many/$i; done && git add many");
    const spool = temporary("opengeni-private-index-race-spool-");
    const run = (cmd: string) =>
      Bun.spawn(["/bin/bash", "-c", cmd], {
        cwd: root,
        env: { ...process.env, TMPDIR: spool, PATH: SYSTEM_PATH },
        stdout: "pipe",
        stderr: "ignore",
      });
    for (let round = 0; round < 60; round++) {
      const name = newPrivateGitIndexName();
      const cmd = privateGitIndexOpenCommand(name);
      const runs = [run(cmd), run(cmd)];
      const results = await Promise.all(
        runs.map(async (child) => ({
          stdout: await new Response(child.stdout).text(),
          exitCode: await child.exited,
        })),
      );
      for (const result of results) {
        if (result.exitCode !== 0) continue;
        const location = parsePrivateGitIndexOpen(result.stdout, name);
        expect(location).not.toBeNull();
        expect(existsSync(join(location!.directory, "index"))).toBe(true);
      }
      rmSync(join(spool, name), { recursive: true, force: true });
    }
  }, 120_000);

  test("a read fails when its copied private index is gone", async () => {
    const root = temporary("opengeni-private-index-gone-");
    initRepo(root);
    lock(root);
    const spool = temporary("opengeni-private-index-gone-spool-");
    const svc = new SandboxChannelAService({
      workspaceRoot: root,
      session: spoolSession(root, spool),
    });
    const opened = await svc.gitCaptureStatus("");
    expect(opened.privateIndex?.location.copied).toBe(true);
    rmSync(join(opened.privateIndex!.location.directory, "index"));
    await expect(svc.gitDiff(DIFF, { privateIndex: opened.privateIndex })).rejects.toThrow();
    await svc.closePrivateGitIndex(opened.privateIndex!);
    expect(readdirSync(spool)).toEqual([]);
  }, 60_000);

  test("a relative temporary directory is cleaned up where it was opened", async () => {
    const root = temporary("opengeni-private-index-relative-");
    mkdirSync(join(root, "proj"));
    initRepo(join(root, "proj"));
    mkdirSync(join(root, "proj", "tmp"));
    sh(join(root, "proj"), "echo tmp/ >> .git/info/exclude");
    lock(join(root, "proj"));
    const svc = new SandboxChannelAService({
      workspaceRoot: root,
      session: {
        exec: async (args: { cmd: string; cwd?: string }) => {
          const child = Bun.spawn(["/bin/bash", "-c", args.cmd], {
            cwd: args.cwd ?? root,
            env: { ...process.env, TMPDIR: "tmp", PATH: SYSTEM_PATH },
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
      },
    });
    const opened = await svc.gitCaptureStatus("proj");
    expect(opened.index).toBe("private");
    expect(await svc.closePrivateGitIndex(opened.privateIndex!)).toBe(true);
    expect(readdirSync(join(root, "proj", "tmp"))).toEqual([]);
  }, 60_000);

  test("the status trace sends back only the status process's own known events", () => {
    const sub = temporary("opengeni-trace-sub-");
    initRepo(sub);
    const root = temporary("opengeni-trace-super-");
    initRepo(root);
    const added = sh(
      root,
      [
        "for i in 1 2 3 4 5 6; do git -c protocol.file.allow=always submodule add -q " +
          `${JSON.stringify(sub)} sub$i || exit 1; done`,
        "git commit -q -m subs",
        "for i in 1 2 3 4 5 6; do echo change >> sub$i/tracked.txt; done",
      ].join(" && "),
    );
    expect(added.status).toBe(0);
    const run = sh(root, captureStatusCommand(newPrivateGitIndexName(), "git status -z"));
    expect(run.status).toBe(0);
    const bytes = run.stdout as Buffer;
    const trailer = bytes
      .subarray(bytes.lastIndexOf(0, bytes.byteLength - 2) + 1, bytes.byteLength - 1)
      .toString("utf8");
    const events = trailer.split("\n").slice(1).filter(Boolean);
    expect(events.length).toBeGreaterThan(0);
    expect(events.length).toBeLessThan(20);
    for (const event of events) expect(JSON.parse(event).sid).not.toContain("/");
    expect(
      parseCaptureStatus(bytes, "opengeni-capture-index.0123456789abcdef01234567")?.report,
    ).toMatchObject({ trackedFiles: 9, changedFiles: 6 });
  }, 60_000);

  test("host pressure keeps only known numbers", () => {
    expect(
      parseHostPressure(
        " cpu.some avg10=1.50 avg60=0.75 avg300=0.10 total=123; io.some avg10=40.00 avg60=12.25 avg300=1 total=9; io.full avg10=20.00 avg60=1 avg300=1 total=1; memory.some avg10=0.00 avg60=0 avg300=0 total=0; memory.full avg10=0.00 avg60=0 avg300=0 total=0; memavailable_kb=2097152; load1=7.25 load5=3.10; cpus=8; name=/secret/path;",
      ),
    ).toEqual({
      cpuSome10: 1.5,
      cpuSome60: 0.75,
      ioSome10: 40,
      ioSome60: 12.25,
      ioFull10: 20,
      memorySome10: 0,
      memoryFull10: 0,
      memAvailableMiB: 2048,
      load1: 7.25,
      load5: 3.1,
      cpus: 8,
    });
    expect(parseHostPressure("")).toBeNull();
    expect(parseHostPressure(" load1=/etc load5=-1;")).toBeNull();
  });

  test("every case pattern has a leading parenthesis (bash 3.2 on macOS)", () => {
    // Bash 3.2, /bin/bash on stock macOS, cannot parse `case … in pattern)`
    // inside `$(…)`, and it parses a whole `if` block before running it, so
    // one such pattern fails every status read there.
    const name = newPrivateGitIndexName();
    const scripts = [
      captureStatusCommand(name, "git status --porcelain=v2 -z"),
      privateGitIndexOpenCommand(name),
      privateGitIndexCloseCommand(name, null),
      untrackedSnapshotReaderInvocation(1024).join("\n"),
    ];
    for (const script of scripts) {
      // Single-quoted text (the interpreter scripts) is not shell syntax.
      const shell = script.replace(/'[^']*'/g, "''");
      const bare: string[] = [];
      for (const match of shell.matchAll(/\bcase\s+(?:"[^"]*"|\S+)\s+in\s+(\S)/g)) {
        if (match[1] !== "(") bare.push(match[0]);
      }
      for (const match of shell.matchAll(/;;\s*(\S+)/g)) {
        if (!match[1]!.startsWith("(") && !match[1]!.startsWith("esac")) bare.push(match[0]);
      }
      expect(bare).toEqual([]);
    }
  });

  test("private index receipts are strict", () => {
    const frame = "__OPENGENI_GIT_PRIVATE_INDEX_V1__";
    const name = "opengeni-capture-index.0123456789abcdef01234567";
    const good = `${frame}/var/my tmp/${name}\t2049:12345\t1\n`;
    expect(parsePrivateGitIndexOpen(good, name)).toEqual({
      name,
      directory: `/var/my tmp/${name}`,
      identity: "2049:12345",
      copied: true,
    });
    for (const bad of [
      `${frame}/tmp/../etc/${name}\t1:2\t1`,
      `${frame}/tmp/opengeni-capture-index.0123456789abcdef01234568\t1:2\t1`,
      `${frame}relative/${name}\t1:2\t1`,
      `${frame}/tmp/${name}\tx:2\t1`,
      `${frame}/tmp/${name}\t1:2`,
      `${frame}/tmp/${name}\t1:2\t2`,
      `${frame}/tmp/${name}\t1:2\t1\textra`,
      "",
    ]) {
      expect(parsePrivateGitIndexOpen(bad, name)).toBeNull();
    }
    expect(
      parseStatusTraceReport(
        [
          "",
          `{"event":"data","sid":"a","category":"index","key":"read/cache_nr","value":"80000"}`,
          `{"event":"data","sid":"a/b","category":"status","key":"count/untracked","value":"9"}`,
          `{"event":"data","sid":"a","category":"status","key":"count/changed","value":"/secret"}`,
          `{"event":"region_leave","sid":"a","category":"index","label":"refresh","t_rel":1.2346}`,
          `{"event":"region_leave","sid":"a","category":"index","label":"refresh","t_rel":"1"}`,
          `{"event":"region_leave","sid":"a/b","category":"index","label":"do_write_index","t_rel":0.001}`,
          `{"event":"def_repo","sid":"a","worktree":"/secret"}`,
          `{"event":"region_leave"`,
          "",
        ].join("\n"),
      ),
    ).toEqual({
      trackedFiles: 80000,
      untrackedFiles: null,
      changedFiles: null,
      statusReadMs: null,
      statusRefreshMs: 1235,
      statusWorktreesMs: null,
      statusIndexMs: null,
      statusUntrackedMs: null,
      statusIndexWritten: false,
    });
    expect(
      parseStatusTraceReport(
        `\n{"event":"region_leave","sid":"a","category":"index","label":"do_write_index","t_rel":0.001}`,
      )?.statusIndexWritten,
    ).toBe(true);
    expect(parseStatusTraceReport("\n")?.statusIndexWritten).toBeNull();
    expect(parseStatusTraceReport("")).toBeNull();
    expect(parseStatusTraceReport("{")).toBeNull();
    expect(parsePrivateGitIndexClose("__OPENGENI_GIT_PRIVATE_INDEX_GONE_V1__\n")).toBe(true);
    expect(parsePrivateGitIndexClose("__OPENGENI_GIT_PRIVATE_INDEX_REMOVED_V1__\n")).toBe(true);
    expect(parsePrivateGitIndexClose("")).toBe(false);
  });

  test("capture status records are split strictly", () => {
    const name = "opengeni-capture-index.0123456789abcdef01234567";
    const skip = "__OPENGENI_GIT_PRIVATE_INDEX_SKIP_V1__";
    const report = "__OPENGENI_GIT_PRIVATE_INDEX_REPORT_V1__";
    const status = "__OPENGENI_GIT_STATUS_REPO_V1__\0# branch.oid abc\0? a\0";
    const ok = parseCaptureStatus(Buffer.from(`${skip}user\0${status}${report}\n\0`), name);
    expect(ok?.index).toBe("user");
    expect(ok?.unnamed).toBe(false);
    expect(ok?.status.toString()).toBe(status);
    expect(ok?.report?.statusIndexWritten).toBeNull();
    const unnamed = parseCaptureStatus(
      Buffer.from(`__OPENGENI_GIT_PRIVATE_INDEX_V1__relative\t1:2\t1\0${status}${report}\0`),
      name,
    );
    expect(unnamed).toMatchObject({ index: "open_failed", unnamed: true, report: null });
    for (const bad of [
      `${skip}user\0${status}`,
      `${skip}other\0${status}${report}\0`,
      `${skip}user\0${status}? ${report}{}`,
      "",
    ]) {
      expect(parseCaptureStatus(Buffer.from(bad), name)).toBeNull();
    }
  });
});
