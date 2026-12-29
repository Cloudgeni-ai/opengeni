import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import type * as RuntimePosture from "../packages/db/src/runtime-posture";
import { ensureCommitBlobs } from "./ci/git-blobs";

export type RuntimePostureBaseline = {
  schemaVersion: 1;
  status: "bootstrap" | "production";
  sourceCommit: string;
  release: string | null;
};

/** Historical production image from a cancelled upgrade rehearsal. */
export const PRE_COMPATIBILITY_PRODUCTION_SOURCE = "bcc60cd80f2fd557e9f64beee38c1562d629de8c";

/**
 * The source revision production reports from /healthz, checked in addition
 * to the pin (never instead of it) so a pin that lags production is caught.
 * Anything other than a full commit SHA means "unknown", not an error.
 */
export function parseLiveProductionRevision(healthz: unknown): string | null {
  const revision = (healthz as { deploymentRevision?: unknown } | null)?.deploymentRevision;
  return typeof revision === "string" && /^[a-f0-9]{40}$/.test(revision) ? revision : null;
}

export function parseRuntimePostureBaseline(value: unknown): RuntimePostureBaseline {
  const pin = value as Partial<RuntimePostureBaseline> | null;
  if (
    pin?.schemaVersion !== 1 ||
    !/^[a-f0-9]{40}$/.test(pin.sourceCommit ?? "") ||
    !["bootstrap", "production"].includes(pin.status ?? "") ||
    (pin.status === "bootstrap" ? pin.release !== null : !pin.release?.trim())
  ) {
    throw new Error(
      "Invalid runtime posture baseline: require an immutable source SHA and explicit release status",
    );
  }
  return pin as RuntimePostureBaseline;
}

export async function readRuntimePostureBaseline(root: string): Promise<RuntimePostureBaseline> {
  return parseRuntimePostureBaseline(
    JSON.parse(await readFile(join(root, "scripts/runtime-posture-baseline.json"), "utf8")),
  );
}

export function assertBaselineAdvanceScope(
  changedPaths: readonly string[],
  alreadyPinned: boolean,
) {
  if (!alreadyPinned || !changedPaths.includes("scripts/runtime-posture-baseline.json")) return;
  const sourceChanges = changedPaths.filter(
    (path) =>
      path !== "scripts/runtime-posture-baseline.json" &&
      !path.startsWith("docs/") &&
      !path.startsWith(".changeset/"),
  );
  if (sourceChanges.length > 0) {
    throw new Error(
      `Advance the production baseline in a separate pin-only PR, not alongside source changes: ${sourceChanges.join(", ")}`,
    );
  }
}

/** The branch production deploys from; pull requests into it promote main. */
export const PRODUCTION_PROMOTION_BASE_REF = "production";

/**
 * A promotion pull request (main into production) carries many already-merged
 * pull requests at once, so its whole diff always mixes a pin advance with
 * source changes. The rule still holds per change: every commit in it that
 * moves the pin must have landed on main, where the whole-diff rule already
 * checked its pull request, and must itself be pin-only.
 */
export function assertPromotionBaselineAdvanceScope(
  commits: readonly { sha: string; changedPaths: readonly string[]; onMain: boolean }[],
  alreadyPinned: boolean,
) {
  for (const commit of commits) {
    if (!commit.onMain) {
      throw new Error(
        `Commit ${commit.sha} advances the production baseline but is not on main: advance it on main in a pin-only PR, then promote`,
      );
    }
    try {
      assertBaselineAdvanceScope(commit.changedPaths, alreadyPinned);
    } catch (error) {
      throw new Error(`Commit ${commit.sha}: ${(error as Error).message}`, { cause: error });
    }
  }
}

function gitLines(root: string, args: string[]): string[] {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter((line) => line.length > 0);
}

function isAncestor(root: string, commit: string, ref: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", commit, ref], {
      cwd: root,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

if (import.meta.main) {
  const base = process.argv[2];
  if (!base || !/^[a-f0-9]{40}$/.test(base))
    throw new Error("usage: bun scripts/runtime-posture-baseline.ts <base-sha> [base-ref]");
  const baseRef = process.argv[3] ?? "";
  const root = process.cwd();
  let alreadyPinned = false;
  try {
    // Resolves the path in the base's tree, without reading its contents.
    execFileSync(
      "git",
      ["rev-parse", "--verify", "--quiet", `${base}:scripts/runtime-posture-baseline.json`],
      { cwd: root, stdio: "ignore" },
    );
    alreadyPinned = true;
  } catch {
    // The one bootstrap PR is the only base without a pin.
  }
  const pin = await readRuntimePostureBaseline(root);
  if (!alreadyPinned && pin.status !== "bootstrap")
    throw new Error("The first baseline must explicitly declare bootstrap status");
  if (baseRef === PRODUCTION_PROMOTION_BASE_REF) {
    // The checkout fetches every branch; tests point this at a local branch.
    const mainRef = process.env.RUNTIME_POSTURE_MAIN_REF || "origin/main";
    gitLines(root, ["rev-parse", "--verify", `${mainRef}^{commit}`]);
    const commits = gitLines(root, [
      "rev-list",
      "--no-merges",
      "--full-history",
      `${base}..HEAD`,
      "--",
      "scripts/runtime-posture-baseline.json",
    ]).map((sha) => ({
      sha,
      changedPaths: gitLines(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha]),
      onMain: isAncestor(root, sha, mainRef),
    }));
    assertPromotionBaselineAdvanceScope(commits, alreadyPinned);
  } else {
    assertBaselineAdvanceScope(
      gitLines(root, ["diff", "--name-only", `${base}...HEAD`]),
      alreadyPinned,
    );
  }
  console.log(`Validated ${pin.status} runtime posture baseline ${pin.sourceCommit}`);
}

const RUNTIME_POSTURE_DIRECTORY = "packages/db/src";
/** The files and folders a release's runtime posture is read from. */
export const RUNTIME_POSTURE_SOURCES = [
  "runtime-posture.ts",
  "runtime-posture",
  "runtime-posture-legacy-routines.json",
  "role-relationships.ts",
].map((name) => `${RUNTIME_POSTURE_DIRECTORY}/${name}`);

/** The runtime posture sources as one commit has them. */
export function readRuntimePostureSources(root: string, commit: string) {
  ensureCommitBlobs(root, commit, RUNTIME_POSTURE_SOURCES);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  return git("ls-tree", "-r", "--name-only", commit, "--", ...RUNTIME_POSTURE_SOURCES)
    .split("\n")
    .filter(Boolean)
    .map((path) => ({ path, text: git("show", `${commit}:${path}`) }));
}

/**
 * Run BOTH the inspector and evaluator from the pinned source, not today's
 * evaluator with yesterday's table list. The only executable external import
 * is drizzle-orm (the query adapter); binary-owned relative dependencies are
 * extracted alongside it. A newly added dependency fails closed until this
 * extraction closure is updated. No live tag, main branch, or current source
 * is a fallback for a missing pin.
 */
export async function loadRuntimePostureBaseline(root: string, sourceCommit: string) {
  if (!/^[a-f0-9]{40}$/.test(sourceCommit)) throw new Error("Baseline must be a full commit SHA");
  const directory = await mkdtemp(join(root, ".runtime-posture-baseline-"));
  try {
    for (const { path, text } of readRuntimePostureSources(root, sourceCommit)) {
      const target = join(directory, relative(RUNTIME_POSTURE_DIRECTORY, path));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, text);
    }
    const module = (await import(
      pathToFileURL(join(directory, "runtime-posture.ts")).href
    )) as typeof RuntimePosture;
    return { module, cleanup: () => rm(directory, { recursive: true, force: true }) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

/**
 * The pinned source as a whole runnable tree, for old-reader tests that need
 * the previous release's own code paths (its API routes, its queries) rather
 * than its readiness module: every file of that exact commit, with its own
 * locked dependencies installed (no lifecycle scripts), in a temporary
 * directory outside the checkout. Like {@link loadRuntimePostureBaseline},
 * a missing pin fails; there is no current-source fallback.
 */
export async function materializeRuntimePostureBaseline(root: string, sourceCommit: string) {
  if (!/^[a-f0-9]{40}$/.test(sourceCommit)) throw new Error("Baseline must be a full commit SHA");
  const directory = await mkdtemp(join(tmpdir(), "opengeni-previous-release-"));
  try {
    ensureCommitBlobs(root, sourceCommit);
    const archive = Bun.spawn(["git", "archive", "--format=tar", sourceCommit], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const extract = Bun.spawn(["tar", "-x", "-C", directory], {
      stdin: archive.stdout,
      stderr: "pipe",
    });
    const [archived, extracted] = await Promise.all([archive.exited, extract.exited]);
    if (archived !== 0 || extracted !== 0) {
      throw new Error(
        `Could not extract ${sourceCommit}: ${await new Response(archive.stderr).text()}${await new Response(extract.stderr).text()}`,
      );
    }
    const install = Bun.spawn(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: directory,
      stdout: "pipe",
      stderr: "pipe",
    });
    if ((await install.exited) !== 0) {
      throw new Error(
        `Could not install ${sourceCommit}'s dependencies: ${await new Response(install.stderr).text()}`,
      );
    }
    return { root: directory, cleanup: () => rm(directory, { recursive: true, force: true }) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
