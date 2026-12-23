import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import {
  ensureBlobs,
  ensureCommitBlobs,
  ensureDiffBlobs,
  missingBlobs,
  MissingBlobsError,
} from "./git-blobs";
import { gitChangedFiles } from "./impact";
import { prSelectionSignals } from "./pr-fast-plan";

let directory: string;
let upstream: string;
let first: string;
let second: string;

function git(cwd: string, args: string[], env: Record<string, string> = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** A clone with every commit and tree, and only the current file contents. */
function blobless(name: string) {
  const clone = join(directory, name);
  git(directory, ["clone", "--quiet", "--filter=blob:none", pathToFileURL(upstream).href, clone]);
  return clone;
}
const offline = { GIT_NO_LAZY_FETCH: "1" };
const blob = (commit: string, path: string) => git(upstream, ["rev-parse", `${commit}:${path}`]);

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "opengeni-git-blobs-"));
  upstream = join(directory, "upstream");
  mkdirSync(join(upstream, "src"), { recursive: true });
  git(upstream, ["init", "--quiet", "--initial-branch=main"]);
  for (const [key, value] of [
    ["user.name", "test"],
    ["user.email", "test@example.com"],
    ["commit.gpgsign", "false"],
    ["uploadpack.allowFilter", "true"],
    ["uploadpack.allowAnySHA1InWant", "true"],
  ])
    git(upstream, ["config", key!, value!]);
  const commit = (version: string) => {
    for (const name of ["a.ts", "b.ts", "with space.ts"])
      writeFileSync(join(upstream, "src", name), `${name} ${version}\n`);
    git(upstream, ["add", "."]);
    git(upstream, ["commit", "--quiet", "-m", version]);
    return git(upstream, ["rev-parse", "HEAD"]);
  };
  first = commit("one");
  second = commit("two");
  commit("three");
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

test("old file contents of a commit arrive in one request", () => {
  const clone = blobless("commit");
  expect(() => git(clone, ["show", `${first}:src/a.ts`], offline)).toThrow();
  const trace = join(directory, "commit.trace");
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    ensureCommitBlobs(clone, first);
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
  }
  const fetches = readFileSync(trace, "utf8")
    .split("\n")
    .filter((line) => line.includes('"event":"cmd_name"') && line.includes('"name":"fetch"'));
  expect(fetches).toHaveLength(1);
  for (const name of ["a.ts", "b.ts", "with space.ts"])
    expect(git(clone, ["show", `${first}:src/${name}`], offline)).toBe(`${name} one`);
});

test("only the requested paths are fetched, and an absent path is not an error", () => {
  const clone = blobless("paths");
  ensureCommitBlobs(clone, first, ["src/a.ts", "src/never-existed.ts"]);
  const ids = [blob(first, "src/a.ts"), blob(first, "src/b.ts")];
  expect(missingBlobs(clone, ids)).toEqual([ids[1]!]);
});

test("both sides of a diff become readable", () => {
  const clone = blobless("diff");
  expect(() => git(clone, ["diff", `${first}...${second}`], offline)).toThrow();
  ensureDiffBlobs(clone, first, second);
  const diff = git(clone, ["diff", `${first}...${second}`], offline);
  expect(diff).toContain("-a.ts one");
  expect(diff).toContain("+a.ts two");
});

test("a full clone needs no remote", () => {
  const clone = join(directory, "full");
  git(directory, ["clone", "--quiet", upstream, clone]);
  git(clone, ["remote", "remove", "origin"]);
  ensureCommitBlobs(clone, first);
  ensureDiffBlobs(clone, first, second);
  expect(git(clone, ["show", `${first}:src/a.ts`])).toBe("a.ts one");
});

test("contents that cannot be fetched fail instead of being skipped", () => {
  const clone = blobless("unreachable");
  git(clone, ["remote", "set-url", "origin", pathToFileURL(join(directory, "gone")).href]);
  expect(existsSync(join(directory, "gone"))).toBe(false);
  expect(() => ensureBlobs(clone, [blob(first, "src/a.ts")])).toThrow(
    "Could not fetch 1 old file contents from origin",
  );
});

test("a plan fails, rather than selecting fewer tests, when the diff cannot be fetched", () => {
  const clone = blobless("plan");
  git(clone, ["remote", "set-url", "origin", pathToFileURL(join(directory, "gone")).href]);
  const context = {
    graph: { files: [], dependencies: new Map() } as never,
    workspaces: { byDirectory: new Map() } as never,
  };
  const plan = { changedFiles: [], unitTests: [], e2eTests: [], base: first, head: second };
  const previous = process.cwd();
  process.chdir(clone);
  try {
    expect(() => gitChangedFiles(first, second)).toThrow(MissingBlobsError);
    expect(() => prSelectionSignals(plan, undefined, context)).toThrow(MissingBlobsError);
  } finally {
    process.chdir(previous);
  }
});

test("batch and main CI restore every commit without old file contents", () => {
  const job = (file: string, name: string) =>
    (parse(readFileSync(join(".github/workflows", file), "utf8")) as any).jobs[name];
  for (const [file, name] of [
    ["ci.yml", "plan"],
    ["ci.yml", "source-contracts"],
    ["ci.yml", "unit-shards"],
    ["ci.yml", "test-suite"],
    ["ci.yml", "package-contracts"],
    ["ci-browser-acceptance.yml", "browser-acceptance"],
  ] as const) {
    const history = job(file, name).steps.find(
      (step: any) => step.name === "Restore complete checkout history without listing refs",
    );
    // Browser acceptance also runs PR heads, which may predate git-blobs.ts.
    expect(history.run).toMatch(
      file === "ci.yml"
        ? /fetch_args=\(--filter=blob:none\)/
        : /if \[ -f scripts\/ci\/git-blobs\.ts \]; then\s+fetch_args\+=\(--filter=blob:none\)\s+fi/,
    );
    expect(history.run).toContain("fetch_args+=(--unshallow)");
    expect(history.run).toContain('is-shallow-repository 2>/dev/null)" != false');
  }
});
