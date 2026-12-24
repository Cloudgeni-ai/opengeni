import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxChannelAService } from "../src/sandbox/channel-a";
import { gitCommandCapture } from "../src/sandbox/git-command-capture";
import { TurnSandboxCommandCancelledError } from "../src/sandbox/turn-tool-cancellation/types";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const temporary = (name: string) => {
  const root = mkdtempSync(join(tmpdir(), `opengeni-large-commit-${name}-`));
  roots.push(root);
  return root;
};

type Entry = { path: string; content?: string; mode?: string };

/** A repository with one commit per list. An entry without content is deleted. */
function repository(...commits: Entry[][]): string {
  const root = temporary("repo");
  const git = (args: string[], stdin?: Buffer) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: root,
      stderr: "pipe",
      ...(stdin ? { stdin } : {}),
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  git(["init", "-q", "-b", "main"]);
  const stream: Buffer[] = [];
  for (const entries of commits) {
    stream.push(
      Buffer.from("commit refs/heads/main\ncommitter T <t@example.com> 1700000000 +0000\n"),
      Buffer.from("data 6\ncommit\n"),
    );
    for (const { path, content, mode = "100644" } of entries) {
      const name = JSON.stringify(path);
      if (content === undefined) {
        stream.push(Buffer.from(`D ${name}\n`));
        continue;
      }
      const bytes = Buffer.from(content);
      stream.push(Buffer.from(`M ${mode} inline ${name}\ndata ${bytes.length}\n`), bytes);
      stream.push(Buffer.from("\n"));
    }
  }
  git(["fast-import", "--quiet"], Buffer.concat(stream));
  return root;
}

function viewer(repo: string, options: { bin?: string } = {}) {
  const spool = temporary("spool");
  const owner = new AbortController();
  const seen = { calls: 0 };
  const service = new SandboxChannelAService({
    workspaceRoot: repo,
    signal: owner.signal,
    session: {
      exec: async (args) => {
        seen.calls += 1;
        const child = Bun.spawn(["/bin/bash", "-c", args.cmd], {
          cwd: repo,
          env: {
            ...process.env,
            TMPDIR: spool,
            ...(options.bin ? { PATH: `${options.bin}:${process.env.PATH}` } : {}),
          },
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
  const show = (input: { maxBytesPerFile?: number; timeLimitMs?: number } = {}) =>
    service.gitShow(
      {
        path: "",
        ref: "HEAD",
        encoding: "utf8",
        maxBytesPerFile: input.maxBytesPerFile ?? 512 * 1024,
      },
      input.timeLimitMs === undefined ? undefined : { timeLimitMs: input.timeLimitMs },
    );
  return { owner, seen, show, spool };
}

/** A `git` whose full patch never ends: it prints it, then waits. */
function stallingGit() {
  const bin = temporary("bin");
  const pidFile = join(bin, "pid");
  const real = Bun.which("git")!;
  writeFileSync(
    join(bin, "git"),
    [
      "#!/bin/bash",
      // The real git may itself be a wrapper that looks up git on the PATH.
      `PATH='${process.env.PATH}'`,
      `if [[ " $* " != *" -U3 "* ]]; then exec '${real}' "$@"; fi`,
      `'${real}' "$@"`,
      `echo $$ > '${pidFile}.new'; mv '${pidFile}.new' '${pidFile}'`,
      "sleep 600",
    ].join("\n"),
  );
  chmodSync(join(bin, "git"), 0o755);
  const processes = () => {
    const pid = Number(readFileSync(pidFile, "utf8"));
    const listed = Bun.spawnSync(["ps", "-A", "-o", "pid=,pgid=,command="]).stdout.toString();
    const group = /^\s*\d+\s+(\d+)/.exec(
      listed.split("\n").find((line) => Number(line.trim().split(/\s+/)[0]) === pid) ?? "",
    )?.[1];
    return listed
      .split("\n")
      .filter((line) => line.includes(bin) || (group && line.trim().split(/\s+/)[1] === group));
  };
  const started = async () => {
    while (!existsSync(pidFile)) await Bun.sleep(10);
  };
  return { bin, processes, started };
}

const lines = (bytes: number, text = "line") =>
  `${text.padEnd(99, "x")}\n`.repeat(Math.ceil(bytes / 100));

test("a commit over the total size shows what fits in a few sandbox commands", async () => {
  const count = 1_500;
  const repo = repository(
    [{ path: "start", content: "start\n" }],
    Array.from({ length: count }, (_, index) => ({
      path: `src/file-${String(index).padStart(5, "0")}.txt`,
      content: lines(25_000, `file ${index}`),
    })),
  );
  const { seen, show, spool } = viewer(repo);
  const shown = await show();

  expect(shown.files).toHaveLength(count);
  expect(shown.filesTruncated).toBeUndefined();
  expect(shown.files.every((file) => file.status === "added" && file.additions === 250)).toBe(true);
  const complete = shown.files.filter((file) => !file.truncated);
  expect(complete.length).toBeGreaterThan(count / 2);
  expect(complete.length).toBeLessThan(count);
  expect(complete.every((file) => file.hunks[0]?.lines.length === 250)).toBe(true);
  expect(shown.files.slice(complete.length).every((file) => file.hunks.length === 0)).toBe(true);
  expect(seen.calls).toBeLessThan(100);
  expect(readdirSync(spool)).toEqual([]);
}, 60_000);

test("a commit whose file list is over the limit shows the files that fit", async () => {
  const count = 25_000;
  const directory = "a-long-directory-name/".repeat(5);
  const repo = repository(
    [{ path: "start", content: "start\n" }],
    Array.from({ length: count }, (_, index) => ({
      path: `${directory}${String(index).padStart(6, "0")}`,
      content: "x\n",
    })),
  );
  const { show, spool } = viewer(repo);
  const shown = await show();

  expect(shown.filesTruncated).toBe(true);
  expect(shown.files.length).toBeGreaterThan(10_000);
  expect(shown.files.length).toBeLessThan(count);
  expect(shown.files.every((file, index) => file.path.endsWith(String(index)))).toBe(true);
  expect(shown.files.every((file) => file.hunks.length === 1 && !file.truncated)).toBe(true);
  expect(readdirSync(spool)).toEqual([]);
}, 60_000);

test("one huge file does not cost the other files their lines", async () => {
  const repo = repository(
    [{ path: "start", content: "start\n" }],
    [
      { path: "a.txt", content: "a\n" },
      { path: "huge.txt", content: lines(40 * 1024 * 1024) },
      { path: "z.txt", content: "z\n" },
    ],
  );
  const { seen, show } = viewer(repo);
  const shown = await show();

  expect(
    shown.files.map((file) => [file.path, file.status, file.truncated, file.hunks.length]),
  ).toEqual([
    ["a.txt", "added", false, 1],
    ["huge.txt", "modified", true, 0],
    ["z.txt", "added", false, 1],
  ]);
  expect(seen.calls).toBe(3);
});

test("a cut patch keeps each file's own lines, name and kind of change", async () => {
  const big = Array.from({ length: 20 }, (_, index) => ({
    path: `m-big-${String(index).padStart(2, "0")}`,
    content: lines(1_900_000, `big ${index}`),
  }));
  const moved = `${Array.from({ length: 50 }, (_, index) => `moved ${index}`).join("\n")}\n`;
  const repo = repository(
    [
      { path: "a old name.txt", content: moved },
      { path: "b-link", content: "was a file\n" },
      { path: "c-gone.txt", content: "gone\n" },
      { path: "z-gone.txt", content: "gone\n" },
      { path: "z-kept.txt", content: "one\n" },
    ],
    [
      { path: "a old name.txt" },
      { path: "a new name.txt", content: `${moved}one more\n` },
      { path: "b-link", content: "a new name.txt", mode: "120000" },
      { path: "c-gone.txt" },
      { path: 'd "quoted"\tæ\\.txt', content: "text\u2028diff --git a/x b/x\r\n" },
      ...big,
      { path: "z-gone.txt" },
      { path: "z-kept.txt", content: "two\n" },
    ],
  );
  for (const config of ["diff.noprefix", "diff.mnemonicPrefix"])
    Bun.spawnSync(["git", "config", config, "true"], { cwd: repo });
  const { show } = viewer(repo);
  const shown = await show({ maxBytesPerFile: 2 * 1024 * 1024 });
  const summary = shown.files
    .filter((file) => !file.path.startsWith("m-big"))
    .map((file) => [file.path, file.oldPath, file.status, file.truncated, file.hunks.length]);

  expect(summary).toEqual([
    ["a new name.txt", "a old name.txt", "renamed", false, 1],
    ["b-link", null, expect.any(String), false, 2],
    ["c-gone.txt", null, "deleted", false, 1],
    ['d "quoted"\tæ\\.txt', null, "added", false, 1],
    ["z-gone.txt", null, "deleted", true, 0],
    ["z-kept.txt", null, "modified", true, 0],
  ]);
  const bigFiles = shown.files.filter((file) => file.path.startsWith("m-big"));
  expect(bigFiles).toHaveLength(20);
  expect(bigFiles[0]!.hunks[0]!.lines[0]!.text).toStartWith("big 0x");
  expect(bigFiles.at(-1)!.truncated).toBe(true);
}, 60_000);

const three = () =>
  repository(
    [{ path: "start", content: "start\n" }],
    ["a.txt", "b.txt", "c.txt"].map((path) => ({ path, content: `${path}\n` })),
  );

test("a type change whose second half was cut is not shown as whole", async () => {
  const repo = repository(
    [{ path: "z-link", content: "start", mode: "120000" }],
    [
      ...Array.from({ length: 72 }, (_, index) => ({
        path: `a-${String(index).padStart(2, "0")}`,
        content: lines(460_000, `file ${index}`),
      })),
      { path: "z-link", content: lines(500_000) },
    ],
  );
  const { show } = viewer(repo);
  const file = (await show()).files.find(({ path }) => path === "z-link");
  expect(file).toMatchObject({ additions: 5_000, deletions: 1, truncated: true, hunks: [] });
}, 60_000);

test("an external diff without file headers still shows each file's lines", async () => {
  const repo = repository(
    [{ path: "start", content: "start\n" }],
    Array.from({ length: 101 }, (_, index) => ({ path: `f-${index}`, content: "x\n" })),
  );
  const script = join(temporary("bin"), "diff");
  writeFileSync(script, "#!/bin/sh\nprintf '@@ -0,0 +1 @@\\n+x\\n'\n");
  chmodSync(script, 0o755);
  Bun.spawnSync(["git", "config", "diff.external", script], { cwd: repo });
  const { show } = viewer(repo);
  const shown = await show();
  expect(shown.files).toHaveLength(101);
  expect(shown.files.every((file) => file.hunks[0]?.lines.length === 1)).toBe(true);
}, 60_000);

test("a custom diff command without headers does not add its lines to another file", async () => {
  const files = (content: string) =>
    Array.from({ length: 150 }, (_, index) => ({
      path: `f${String(index).padStart(3, "0")}.${index % 10 === 5 ? "lock" : "txt"}`,
      content: `${content} ${index}\n`,
    }));
  const repo = repository(files("old"), files("new"));
  writeFileSync(join(repo, ".git/info/attributes"), "*.lock diff=lock\n");
  const script = join(temporary("bin"), "diff");
  for (const output of [`diff -u "$2" "$5"`, `printf '  > a note\\n'`]) {
    writeFileSync(script, `#!/bin/sh\n${output}\nexit 0\n`);
    chmodSync(script, 0o755);
    Bun.spawnSync(["git", "config", "diff.lock.command", script], { cwd: repo });
    const shown = (await viewer(repo).show()).files;
    expect(shown).toHaveLength(150);
    for (const [index, file] of shown.entries()) {
      if (file.path.endsWith(".lock")) continue;
      expect(file.hunks.flatMap((hunk) => hunk.lines.map((line) => line.text))).toEqual([
        `old ${index}`,
        `new ${index}`,
      ]);
    }
  }
}, 60_000);

test("a small file keeps its lines before a large one shown by a custom diff command", async () => {
  const files = (content: string) => [
    ...Array.from({ length: 110 }, (_, index) => ({
      path: `a${String(index).padStart(3, "0")}.txt`,
      content: `${content} ${index}\n`,
    })),
    { path: "k.txt", content: `${content} small\n` },
    { path: "l.lock", content: lines(5_000, content) },
    { path: "m.txt", content: `${content} last\n` },
  ];
  const repo = repository(files("old"), files("new"));
  writeFileSync(join(repo, ".git/info/attributes"), "*.lock diff=lock\n");
  const script = join(temporary("bin"), "diff");
  writeFileSync(script, '#!/bin/sh\ndiff -u "$2" "$5"\nexit 0\n');
  chmodSync(script, 0o755);
  Bun.spawnSync(["git", "config", "diff.lock.command", script], { cwd: repo });
  const shown = (await viewer(repo).show({ maxBytesPerFile: 5_000 })).files.slice(-3);
  const texts = shown.map((file) =>
    file.hunks.flatMap((hunk) => hunk.lines.map((line) => line.text)),
  );
  expect(shown.map((file) => file.truncated)).toEqual([false, true, false]);
  expect(texts).toEqual([["old small", "new small"], [], ["old last", "new last"]]);
}, 60_000);

test("a custom diff command that names other files is not read file by file", async () => {
  const moved = lines(1_000, "moved");
  for (const [count, option] of [
    [20, ""],
    [150, ""],
    // Then its lines are fewer than Git counts.
    [20, "-w"],
    [150, "-w"],
  ] as const) {
    const script = join(temporary("bin"), "diff");
    writeFileSync(
      script,
      `#!/bin/sh\ngit diff --no-ext-diff --no-color --no-index ${option} "$2" "$5"\nexit 0\n`,
    );
    chmodSync(script, 0o755);
    const files = (content: string, indent = "") =>
      Array.from({ length: count }, (_, index) => ({
        path: `f${String(index).padStart(3, "0")}`,
        content: `${indent}same\n${content} ${index}\n`,
      }));
    const repo = repository(
      [...files("old"), { path: "old name", content: `${moved}last\n` }],
      [
        ...files("new", "  "),
        { path: "old name" },
        { path: "new name", content: `${moved}changed\n` },
      ],
    );
    Bun.spawnSync(["git", "config", "diff.external", script], { cwd: repo });
    const { show, seen } = viewer(repo);
    const shown = (await show()).files;
    expect(seen.calls).toBeLessThan(10);
    const changedLines = shown.map((file) => [
      file.path,
      file.truncated,
      ...file.hunks.flatMap((hunk) =>
        hunk.lines.filter(({ type }) => type !== "context").map(({ text }) => text),
      ),
    ]);
    expect(changedLines).toEqual([
      ...files("new").map(({ path }, index) => [
        path,
        false,
        ...(option ? [`old ${index}`] : ["same", `old ${index}`, "  same"]),
        `new ${index}`,
      ]),
      ["new name", false, "last", "changed"],
    ]);
  }
}, 60_000);

test("a small file keeps its lines when a large one is shown under its name", async () => {
  const repo = repository(
    [
      { path: "d/x", content: lines(20_000, "old") },
      { path: "x", content: "old\n" },
    ],
    [
      { path: "d/x", content: lines(20_000, "new") },
      { path: "x", content: "new\n" },
    ],
  );
  Bun.spawnSync(["git", "config", "diff.external", baseNameDiff()], { cwd: repo });
  const [large, small] = (await viewer(repo).show({ maxBytesPerFile: 5_000 })).files;
  expect(large).toMatchObject({ path: "d/x", truncated: true, hunks: [] });
  expect(small).toMatchObject({ path: "x", truncated: false });
  expect(small!.hunks.flatMap((hunk) => hunk.lines.map(({ text }) => text))).toEqual([
    "old",
    "new",
  ]);
});

test("a file does not get the lines of another shown under its name", async () => {
  const files = (content: string, indent = "") => [
    { path: "d/x", content: `${indent}same\n${content} large\n` },
    { path: "x", content: `${indent}same\n${content} small\n` },
  ];
  const repo = repository(files("old"), files("new", "  "));
  // Each file then has half the lines Git counts, so both together match.
  Bun.spawnSync(["git", "config", "diff.external", baseNameDiff("-w")], { cwd: repo });
  const shown = (await viewer(repo).show()).files;
  expect(
    shown.map((file) => [
      file.path,
      ...file.hunks.flatMap((hunk) =>
        hunk.lines.filter(({ type }) => type !== "context").map(({ text }) => text),
      ),
    ]),
  ).toEqual([
    ["d/x", "old large", "new large"],
    ["x", "old small", "new small"],
  ]);
});

test("two files shown under one name do not make every file be read alone", async () => {
  const moved = lines(1_000, "moved");
  const files = (content: string) => [
    ...Array.from({ length: 150 }, (_, index) => ({
      path: `d/f${String(index).padStart(3, "0")}`,
      content: `${content} ${index}\n`,
    })),
    { path: "f000", content: `${content} root\n` },
  ];
  const repo = repository(
    [...files("old"), { path: "old name", content: `${moved}last\n` }],
    [...files("new"), { path: "old name" }, { path: "new name", content: `${moved}changed\n` }],
  );
  Bun.spawnSync(["git", "config", "diff.external", baseNameDiff()], { cwd: repo });
  const { show, seen } = viewer(repo);
  const shown = (await show()).files;
  expect(seen.calls).toBeLessThan(10);
  expect(
    shown.map((file) => [
      file.path,
      ...file.hunks.flatMap((hunk) =>
        hunk.lines.filter(({ type }) => type !== "context").map(({ text }) => text),
      ),
    ]),
  ).toEqual([
    ...files("new").map(({ path, content }) => [
      path,
      content.trim().replace("new", "old"),
      content.trim(),
    ]),
    ["new name", "last", "changed"],
  ]);
}, 60_000);

/** A custom diff command that prints only a file's base name in its header. */
function baseNameDiff(option = ""): string {
  const script = join(temporary("bin"), "diff");
  writeFileSync(
    script,
    `#!/bin/sh\nname=$(basename "$1")\necho "diff --git a/$name b/$name"\ndiff -u ${option} "$2" "$5"\nexit 0\n`,
  );
  chmodSync(script, 0o755);
  return script;
}

test("a submodule does not get the lines of a file that became a symlink", async () => {
  const repo = repository([{ path: "z-link", content: "was a file\n" }]);
  const run = (args: string[]) =>
    Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
      cwd: repo,
    })
      .stdout.toString()
      .trim();
  const target = join(temporary("target"), "target");
  writeFileSync(target, "target");
  const blob = run(["hash-object", "-w", target]);
  run(["read-tree", "HEAD"]);
  run(["update-index", "--add", "--cacheinfo", `160000,${run(["rev-parse", "HEAD"])},module`]);
  run(["update-index", "--cacheinfo", `120000,${blob},z-link`]);
  run(["update-ref", "HEAD", run(["commit-tree", run(["write-tree"]), "-p", "HEAD", "-m", "x"])]);
  run(["config", "diff.submodule", "log"]);
  const [module, link] = (await viewer(repo).show()).files;
  expect(module).toMatchObject({ path: "module", hunks: [] });
  expect(link!.path).toBe("z-link");
  expect(link!.hunks.flatMap((hunk) => hunk.lines.map((line) => line.text))).toEqual(
    expect.arrayContaining(["was a file", "target"]),
  );
});

test("a stopped Git leaves none of its temporary files", async () => {
  const { owner, show, spool, started } = externalDiffThatStalls();
  const outcome = show().catch((error: unknown) => error);
  await started();
  owner.abort("closed");
  expect(await outcome).toBeInstanceOf(TurnSandboxCommandCancelledError);
  expect(readdirSync(spool)).toEqual([]);
}, 20_000);

function externalDiffThatStalls() {
  const bin = temporary("bin");
  const script = join(bin, "diff");
  writeFileSync(script, `#!/bin/sh\ntouch '${bin}/started'\nsleep 600\n`);
  chmodSync(script, 0o755);
  const repo = repository([{ path: "a", content: "old\n" }], [{ path: "a", content: "new\n" }]);
  Bun.spawnSync(["git", "config", "diff.external", script], { cwd: repo });
  const started = async () => {
    while (!existsSync(join(bin, "started"))) await Bun.sleep(10);
  };
  return { ...viewer(repo), started };
}

test("a capture whose output nobody reads can still be stopped after its limit", async () => {
  const spool = temporary("spool");
  const child = Bun.spawn(
    [
      // Bun would read ahead, so give it a pipe that nothing reads.
      "python3",
      "-c",
      "import os, subprocess, sys, time; r, w = os.pipe(); p = subprocess.Popen(['/bin/bash', '-c', sys.argv[1]], stdout=w); time.sleep(4); p.terminate(); print(p.wait(5))",
      gitCommandCapture({
        name: "opengeni-git-capture-unread",
        action: "capture",
        command: "head -c 3000000 /dev/zero; sleep 600",
        maxBytes: 4_000_000,
        chunkBytes: 4_000_000,
        bounded: { seconds: 1 },
      }).replace('; "$opengeni_python"', '; exec "$opengeni_python"'),
    ],
    { cwd: three(), env: { ...process.env, TMPDIR: spool }, stdout: "pipe", stderr: "pipe" },
  );
  expect((await new Response(child.stdout).text()).trim()).toBe("143");
  expect(await child.exited).toBe(0);
  expect(readdirSync(spool)).toEqual([]);
}, 20_000);

test("a submodule shown as a diff does not change how a renamed file is shown", async () => {
  const bin = temporary("bin");
  const moved = `${Array.from({ length: 20 }, (_, index) => `moved ${index}`).join("\n")}\n`;
  const repo = repository(
    [
      { path: "a.txt", content: "old\n" },
      { path: "old name.txt", content: moved },
    ],
    [
      { path: "a.txt", content: "new\n" },
      { path: "old name.txt" },
      { path: "new name.txt", content: moved },
    ],
  );
  // Prints a section for the first file as if it came from inside a submodule.
  const real = Bun.which("git")!;
  writeFileSync(
    join(bin, "git"),
    `#!/bin/bash\nPATH='${process.env.PATH}'\nif [[ " $* " == *" -U3 "* && " $* " != *"a.txt"* ]]; then '${real}' "$@" | sed 's,^diff --git a/a.txt b/a.txt,diff --git a/a.txt/f b/a.txt/f,'; else exec '${real}' "$@"; fi\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const shown = (await viewer(repo, { bin }).show()).files;
  expect(shown.map((file) => [file.path, file.status, file.additions, file.hunks.length])).toEqual([
    ["a.txt", "modified", 1, 1],
    ["new name.txt", "renamed", 0, 0],
  ]);
});

test("a commit opens where child-exit signals are ignored", async () => {
  const result = Bun.spawnSync(
    [
      "python3",
      "-c",
      "import os, signal, sys; signal.signal(signal.SIGCHLD, signal.SIG_IGN); os.execv('/bin/bash', ['/bin/bash', '-c', sys.argv[1]])",
      gitCommandCapture({
        name: "opengeni-git-capture-sigchld",
        action: "capture",
        command: "git diff HEAD^ HEAD",
        maxBytes: 10_000,
        chunkBytes: 10_000,
        bounded: { seconds: 60 },
      }),
    ],
    { cwd: three(), env: { ...process.env, TMPDIR: temporary("spool") } },
  );
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("__OPENGENI_GIT_CHUNK_V1__\t0\t");
}, 20_000);

test("Git stops when its capture is killed without warning", async () => {
  const git = stallingGit();
  const child = Bun.spawn(
    [
      "/bin/bash",
      "-c",
      gitCommandCapture({
        name: "opengeni-git-capture-killed",
        action: "capture",
        command: "git diff -U3 HEAD^ HEAD",
        maxBytes: 1_000,
        chunkBytes: 1_000,
        bounded: { seconds: 60 },
      }),
    ],
    {
      cwd: three(),
      env: { ...process.env, TMPDIR: temporary("spool"), PATH: `${git.bin}:${process.env.PATH}` },
      detached: true,
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  await git.started();
  expect(git.processes().length).toBeGreaterThan(0);
  process.kill(-child.pid, "SIGKILL");
  await child.exited;
  for (let attempt = 0; attempt < 50 && git.processes().length > 0; attempt += 1)
    await Bun.sleep(100);
  expect(git.processes()).toEqual([]);
}, 20_000);

test("Git that does not finish in time is stopped and what it printed is shown", async () => {
  const git = stallingGit();
  const { show, spool } = viewer(three(), git);
  const shown = await show({ timeLimitMs: 4_000 });

  expect(git.processes()).toEqual([]);
  // The last file may have more lines to come, so it is not shown as whole.
  expect(
    shown.files.map((file) => [file.path, file.status, file.truncated, file.hunks.length]),
  ).toEqual([
    ["a.txt", "added", false, 1],
    ["b.txt", "added", false, 1],
    ["c.txt", "added", true, 0],
  ]);
  expect(readdirSync(spool)).toEqual([]);
}, 20_000);

test("a caller that leaves stops Git in the sandbox", async () => {
  const git = stallingGit();
  const { owner, show, spool } = viewer(three(), git);
  const request = show();
  const outcome = request.then(
    () => null,
    (error: unknown) => error,
  );
  await git.started();
  expect(git.processes().length).toBeGreaterThan(0);
  owner.abort("closed");

  expect(await outcome).toBeInstanceOf(TurnSandboxCommandCancelledError);
  expect(git.processes()).toEqual([]);
  expect(readdirSync(spool)).toEqual([]);
}, 20_000);

test("a caller that already left starts nothing", async () => {
  const { owner, seen, show } = viewer(three());
  owner.abort("closed");
  await expect(show()).rejects.toBeInstanceOf(Error);
  expect(seen.calls).toBeLessThanOrEqual(1);
});

test("a submodule shown as text does not move lines to another file", async () => {
  const repo = repository([
    { path: "a.txt", content: "a\n" },
    { path: "z.txt", content: "z\n" },
  ]);
  const run = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo });
  const first = run(["rev-parse", "HEAD"]).stdout.toString().trim();
  mkdirSync(join(repo, "module"));
  run(["read-tree", "HEAD"]);
  run(["update-index", "--add", "--cacheinfo", `160000,${first},module`]);
  const tree = run(["write-tree"]).stdout.toString().trim();
  const identity = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
  const commit = run([...identity, "commit-tree", tree, "-m", "module"])
    .stdout.toString()
    .trim();
  run(["update-ref", "refs/heads/main", commit]);
  run(["config", "diff.submodule", "log"]);
  const { show } = viewer(repo);
  const shown = await show();
  expect(shown.files.map((file) => [file.path, file.hunks.flatMap((hunk) => hunk.lines)])).toEqual([
    ["a.txt", [expect.objectContaining({ text: "a" })]],
    ["module", expect.any(Array)],
    ["z.txt", [expect.objectContaining({ text: "z" })]],
  ]);
});
