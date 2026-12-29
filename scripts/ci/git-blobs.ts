import { execFileSync } from "node:child_process";

/**
 * CI checkouts keep every commit and tree but leave out old file contents
 * (`--filter=blob:none`), because downloading them took most of the checkout
 * time and few jobs read any. Git fetches a missing blob when something reads
 * it, one request per blob and without a retry. Code that reads old file
 * contents asks for them here first: one bulk request, tried again on failure.
 * In a full clone nothing is missing, so nothing is fetched.
 */
// Each attempt gets longer: a stalled first one leaves time for a retry inside
// the callers' own 60 s test limits, and a slow link still finishes a whole
// release (about 25 MB) on a later one. A killed attempt keeps nothing.
const FETCH_TIMEOUTS_MS = [20_000, 40_000, 60_000];
const MAX_BUFFER = 256 * 1024 * 1024;
const SUBMODULE_MODE = "160000";
const NO_OBJECT = /^0+$/;

/** Old file contents could not be fetched, so nothing may be decided without them. */
export class MissingBlobsError extends Error {}

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: MAX_BUFFER });
}

/** The given blobs that this clone does not have, without fetching any. */
export function missingBlobs(root: string, ids: Iterable<string>): string[] {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return [];
  return execFileSync("git", ["cat-file", "--batch-check=%(objectname)"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    input: `${wanted.join("\n")}\n`,
    maxBuffer: MAX_BUFFER,
    stdio: ["pipe", "pipe", "ignore"],
  })
    .split("\n")
    .filter((line) => line.endsWith(" missing"))
    .map((line) => line.slice(0, -" missing".length));
}

/** Fetches the blobs this clone lacks in one request. Throws if it cannot. */
export function ensureBlobs(root: string, ids: Iterable<string>): void {
  let missing = missingBlobs(root, ids);
  let failure: unknown;
  for (const timeout of FETCH_TIMEOUTS_MS) {
    if (missing.length === 0) break;
    try {
      execFileSync(
        "git",
        [
          // As git's own on-demand fetch: ask for exactly these objects.
          ...["-c", "fetch.negotiationAlgorithm=noop"],
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-auto-maintenance",
          "--recurse-submodules=no",
          "--filter=blob:none",
          "--stdin",
          "origin",
        ],
        {
          cwd: root,
          encoding: "utf8",
          input: `${missing.join("\n")}\n`,
          stdio: ["pipe", "ignore", "pipe"],
          timeout,
        },
      );
    } catch (error) {
      failure = error;
    }
    missing = missingBlobs(root, missing);
  }
  if (missing.length > 0) {
    throw new MissingBlobsError(
      `Could not fetch ${missing.length} old file contents from origin (first: ${missing[0]})`,
      { cause: failure },
    );
  }
}

/** Makes the files a commit has at `paths` (default: all of them) readable. */
export function ensureCommitBlobs(
  root: string,
  commit: string,
  paths: readonly string[] = [],
): void {
  const entries = git(root, ["ls-tree", "-r", "-z", "--full-tree", commit, "--", ...paths]);
  ensureBlobs(
    root,
    entries
      .split("\0")
      .filter(Boolean)
      .map((entry) => entry.slice(0, entry.indexOf("\t")).split(" "))
      .filter(([, type]) => type === "blob")
      .map(([, , id]) => id!),
  );
}

/** Makes both sides of every file changed from the merge base to `head` readable. */
export function ensureDiffBlobs(root: string, base: string, head: string): void {
  // Without rename detection git compares ids only and reads no contents.
  const raw = git(root, [
    "diff",
    "--raw",
    "--no-renames",
    "--no-abbrev",
    "-z",
    `${base}...${head}`,
  ]);
  ensureBlobs(
    root,
    raw
      .split("\0")
      .filter((field) => /^:\d{6} \d{6} [0-9a-f]+ [0-9a-f]+ /.test(field))
      .flatMap((field) => {
        const [oldMode, newMode, oldId, newId] = field.slice(1).split(" ");
        return [
          ...(oldMode === SUBMODULE_MODE ? [] : [oldId!]),
          ...(newMode === SUBMODULE_MODE ? [] : [newId!]),
        ];
      })
      .filter((id) => !NO_OBJECT.test(id)),
  );
}
