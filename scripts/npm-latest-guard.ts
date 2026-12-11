#!/usr/bin/env bun
/**
 * Keep npm's `latest` dist-tag from moving backwards.
 *
 * A stable publication tags its versions `latest`. When an older publication
 * runs after a newer one (for example a stale run that was approved late), its
 * versions are lower than the current `latest`, and tagging them `latest` would
 * move every consumer's default install back. Such a run still publishes its
 * versions, so release verification finds every planned version on npm, but
 * under the `backfill` dist-tag, and `latest` stays where it is.
 *
 * Run as a script without arguments (from `release:publish`), it prints the
 * dist-tag for the packages `changeset publish` would publish from this
 * checkout (`latest` or `backfill`) and explains a `backfill` decision on
 * stderr. Unreadable registry tags fail the run: an unverified `latest` move is
 * never made.
 *
 * The stable publication workflows also run it from their own commit, so it
 * holds even for a source that predates this guard:
 *
 *   check --root <source> [--plan <receipt>]
 *     Before publishing a source without its own guard: fail when publishing
 *     it would move `latest` back.
 *   restore --root <source> [--plan <receipt>] [--cli-only] --since <time>
 *     After publishing: two stable publications can overlap (separate
 *     workflows wait on separate approvals). When one with lower versions
 *     tags them `latest` after the other, `latest` ends lower than a stable
 *     version published during this run; move it up to that version again.
 *
 * `--plan` limits the packages to the pending entries of the package plan
 * receipt; without it, every release-contract package of the source counts.
 * The unscoped `opengeni` CLI of the source always counts.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import {
  OPENGENI_CLI_PACKAGE_NAME,
  publishableWorkspacePackages,
  releaseContractPackages,
} from "./publishable-workspaces";

export const LATEST_DIST_TAG = "latest";
/** Not a valid semver range, as npm requires of a dist-tag. */
export const BACKFILL_DIST_TAG = "backfill";
export type ReleaseDistTag = typeof LATEST_DIST_TAG | typeof BACKFILL_DIST_TAG;

export type PackageVersion = { name: string; version: string };
/** The package's current `latest` version, or null when it has none (new package). */
export type LatestReader = (name: string) => Promise<string | null>;

const REGISTRY = "https://registry.npmjs.org";
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

function assertVersion(version: string, label: string): void {
  if (!VERSION_PATTERN.test(version))
    throw new Error(`${label} is not a semver version: ${version}`);
}

/** Whether tagging `version` as `latest` would move `latest` back (semver order). */
export function wouldMoveLatestBack(version: string, latest: string | null): boolean {
  assertVersion(version, "Publication version");
  if (latest === null) return false;
  assertVersion(latest, "npm latest");
  return Bun.semver.order(version, latest) < 0;
}

/**
 * The one dist-tag for a publication: `latest` unless any package's version is
 * lower than its current `latest`, then `backfill` for all of them, so a
 * lockstep release never splits its `latest` across versions.
 */
export async function releaseDistTag(
  packages: readonly PackageVersion[],
  readLatest: LatestReader,
  log: (message: string) => void,
): Promise<ReleaseDistTag> {
  const current = await Promise.all(packages.map((pkg) => readLatest(pkg.name)));
  const behind = packages.flatMap((pkg, index) =>
    wouldMoveLatestBack(pkg.version, current[index]!)
      ? [`${pkg.name}@${pkg.version} is lower than npm latest ${current[index]}`]
      : [],
  );
  if (behind.length === 0) return LATEST_DIST_TAG;
  for (const line of behind) log(line);
  log(
    `Publishing under dist-tag ${BACKFILL_DIST_TAG}; npm latest stays unchanged because ` +
      `${behind.length} of ${packages.length} packages would move it back.`,
  );
  return BACKFILL_DIST_TAG;
}

type RegistryRequest = (url: string, init: RequestInit) => Promise<Response>;

async function getJson(
  request: RegistryRequest,
  url: string,
  accept: string,
): Promise<{ status: number; body: unknown }> {
  const response = await request(url, {
    headers: { accept },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { status: response.status, body: undefined };
  }
  return { status: response.status, body: await response.json() };
}

function latestOf(tags: unknown, name: string): string | null {
  if (!tags || typeof tags !== "object" || Array.isArray(tags)) {
    throw new Error(`npm dist-tags for ${name} are malformed`);
  }
  const latest = (tags as Record<string, unknown>).latest;
  if (latest === undefined) return null;
  if (typeof latest !== "string") throw new Error(`npm latest for ${name} is malformed`);
  return latest;
}

/**
 * Reads the current `latest` from the registry, bypassing its read cache
 * (`?write=true`, as the canary publisher does). npm answers 401 for the tags
 * of a scoped package that does not exist yet, so a 401 or 404 is settled by
 * the package document: 404 there means a new package without `latest`.
 */
export async function registryLatest(
  name: string,
  request: RegistryRequest = fetch,
  sleep: (milliseconds: number) => Promise<void> = (milliseconds) => Bun.sleep(milliseconds),
): Promise<string | null> {
  const encoded = encodeURIComponent(name);
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const tags = await getJson(
        request,
        `${REGISTRY}/-/package/${encoded}/dist-tags?write=true`,
        "application/json",
      );
      if (tags.status === 200) return latestOf(tags.body, name);
      if (tags.status === 401 || tags.status === 404) {
        const document = await getJson(
          request,
          `${REGISTRY}/${encoded}?write=true`,
          "application/vnd.npm.install-v1+json",
        );
        if (document.status === 404) return null;
        if (document.status === 200) {
          return latestOf((document.body as { "dist-tags"?: unknown } | null)?.["dist-tags"], name);
        }
        throw new Error(`npm registry returned ${document.status} for ${name}`);
      }
      throw new Error(`npm registry returned ${tags.status} for the dist-tags of ${name}`);
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep(attempt * 2_000);
    }
  }
  throw new Error(
    `Could not read npm latest for ${name}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/** The registry's view of one package: its `latest` and when each version was published. */
export type PackageDocument = {
  latest: string | null;
  versions: string[];
  time: Record<string, string>;
};

/**
 * Reads the full package document uncached, or null for a package npm does
 * not have. Only the full document carries publication times.
 */
export async function registryDocument(
  name: string,
  request: RegistryRequest = fetch,
  sleep: (milliseconds: number) => Promise<void> = (milliseconds) => Bun.sleep(milliseconds),
): Promise<PackageDocument | null> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const document = await getJson(
        request,
        `${REGISTRY}/${encodeURIComponent(name)}?write=true`,
        "application/json",
      );
      if (document.status === 404) return null;
      if (document.status !== 200) {
        throw new Error(`npm registry returned ${document.status} for ${name}`);
      }
      const body = (document.body ?? {}) as Record<string, unknown>;
      const versions = body.versions;
      const time = body.time;
      if (!versions || typeof versions !== "object" || !time || typeof time !== "object") {
        throw new Error(`npm package document for ${name} is malformed`);
      }
      return {
        latest: latestOf(body["dist-tags"] ?? {}, name),
        versions: Object.keys(versions),
        time: Object.fromEntries(
          Object.entries(time).filter((entry): entry is [string, string] => {
            return typeof entry[1] === "string";
          }),
        ),
      };
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep(attempt * 2_000);
    }
  }
  throw new Error(
    `Could not read the npm package document for ${name}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/** Publication times come from npm's clock; allow for a runner clock that is ahead. */
export const CLOCK_SKEW_MS = 2 * 60_000;

/**
 * The highest stable version published since `since` that is higher than the
 * package's `latest`, or null when `latest` already holds. Only versions
 * published during the run count, so an older deliberate `latest` choice (for
 * example a rollback) is never undone; prereleases (canaries) never count.
 */
export function latestToRestore(document: PackageDocument, since: Date): string | null {
  const floor = since.getTime() - CLOCK_SKEW_MS;
  let highest: string | null = null;
  for (const version of document.versions) {
    if (!VERSION_PATTERN.test(version) || version.includes("-")) continue;
    const published = Date.parse(document.time[version] ?? "");
    if (!Number.isFinite(published) || published < floor) continue;
    if (document.latest !== null && Bun.semver.order(version, document.latest) <= 0) continue;
    if (highest === null || Bun.semver.order(version, highest) > 0) highest = version;
  }
  return highest;
}

export type RestoreDeps = {
  readDocument: (name: string) => Promise<PackageDocument | null>;
  setLatest: (name: string, version: string) => Promise<void>;
  log: (message: string) => void;
};

/** Moves `latest` up again wherever a concurrent publication left it lower. */
export async function restoreLatest(
  packages: readonly PackageVersion[],
  since: Date,
  deps: RestoreDeps,
): Promise<PackageVersion[]> {
  const restored: PackageVersion[] = [];
  for (const name of new Set(packages.map((pkg) => pkg.name))) {
    const document = await deps.readDocument(name);
    if (document === null) continue;
    const version = latestToRestore(document, since);
    if (version === null) continue;
    deps.log(
      `${name}: npm latest ${document.latest} is lower than ${version}, published during this run; moving latest to ${version}`,
    );
    await deps.setLatest(name, version);
    restored.push({ name, version });
  }
  return restored;
}

/** Pending entries of a package plan receipt (`verify-release-packages.ts`, phase plan). */
export function pendingPlanPackages(receiptJson: string): PackageVersion[] {
  const receipt = JSON.parse(receiptJson) as { phase?: unknown; packages?: unknown };
  if (receipt.phase !== "plan" || !Array.isArray(receipt.packages)) {
    throw new Error("package plan receipt is not a plan with packages");
  }
  return receipt.packages.flatMap((entry: unknown) => {
    const { name, version, state } = (entry ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || typeof version !== "string") {
      throw new Error("package plan receipt has a malformed package entry");
    }
    if (state !== "pending" && state !== "published") {
      throw new Error(`package plan receipt has an unknown state for ${name}`);
    }
    assertVersion(version, `Planned ${name} version`);
    return state === "pending" ? [{ name, version }] : [];
  });
}

/** The source's unscoped CLI, which every stable publication path also publishes. */
export function sourceCliPackage(root: string): PackageVersion | null {
  const path = join(root, "packages/cli/package.json");
  if (!existsSync(path)) return null;
  const manifest = JSON.parse(readFileSync(path, "utf8")) as { name?: unknown; version?: unknown };
  if (manifest.name !== OPENGENI_CLI_PACKAGE_NAME || typeof manifest.version !== "string") {
    return null;
  }
  assertVersion(manifest.version, `${OPENGENI_CLI_PACKAGE_NAME} version`);
  return { name: OPENGENI_CLI_PACKAGE_NAME, version: manifest.version };
}

export type CliDeps = {
  readLatest: LatestReader;
  readDocument: (name: string) => Promise<PackageDocument | null>;
  setLatest: (name: string, version: string) => Promise<void>;
  stdout: (message: string) => void;
  stderr: (message: string) => void;
};

function npmSetLatest(name: string, version: string): Promise<void> {
  const result = spawnSync("npm", ["dist-tag", "add", `${name}@${version}`, LATEST_DIST_TAG], {
    encoding: "utf8",
    timeout: 120_000,
  });
  if (result.status !== 0) {
    throw new Error(
      `npm dist-tag add ${name}@${version} ${LATEST_DIST_TAG} failed: ${`${result.stderr ?? ""}${result.stdout ?? ""}`.trim() || (result.error?.message ?? `exit ${result.status}`)}`,
    );
  }
  return Promise.resolve();
}

const defaultCliDeps: CliDeps = {
  readLatest: (name) => registryLatest(name),
  readDocument: (name) => registryDocument(name),
  setLatest: npmSetLatest,
  stdout: (message) => process.stdout.write(`${message}\n`),
  stderr: (message) => process.stderr.write(`${message}\n`),
};

/** Runs one mode; returns the process exit code. */
export async function runCli(
  args: readonly string[],
  deps: CliDeps = defaultCliDeps,
): Promise<number> {
  const [mode, ...rest] = args;
  if (mode === undefined) {
    // Exactly the packages `changeset publish` considers in this checkout: the
    // CLI has already been handled and marked private by publish-unscoped-first.
    const packages = publishableWorkspacePackages().map(({ name, version }) => ({ name, version }));
    deps.stdout(await releaseDistTag(packages, deps.readLatest, deps.stderr));
    return 0;
  }
  if (mode !== "check" && mode !== "restore") {
    deps.stderr(`Unknown mode ${mode}; expected check or restore`);
    return 2;
  }
  const { values } = parseArgs({
    args: [...rest],
    options: {
      root: { type: "string" },
      plan: { type: "string" },
      since: { type: "string" },
      "cli-only": { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (!values.root) {
    deps.stderr("--root <source checkout> is required");
    return 2;
  }
  const cli = sourceCliPackage(values.root);
  const planned = values["cli-only"]
    ? []
    : values.plan
      ? pendingPlanPackages(readFileSync(values.plan, "utf8"))
      : releaseContractPackages(values.root).map(({ name, version }) => ({ name, version }));

  if (mode === "check") {
    // An already-published CLI is never retagged: npm refuses it with E409.
    const cliPending =
      cli !== null && !(await deps.readDocument(cli.name))?.versions.includes(cli.version);
    const packages = cliPending && cli ? [...planned, cli] : planned;
    const tag = await releaseDistTag(packages, deps.readLatest, deps.stderr);
    if (tag === LATEST_DIST_TAG) {
      deps.stdout(`Publishing ${packages.length} packages keeps npm latest from moving back`);
      return 0;
    }
    deps.stderr(
      "::error::This source has no npm latest guard and would move npm latest back; publish a newer source instead",
    );
    return 1;
  }

  const since = new Date(values.since ?? "");
  if (!values.since || Number.isNaN(since.getTime())) {
    deps.stderr("--since <time the publication read npm latest> is required");
    return 2;
  }
  const packages = cli ? [...planned, cli] : planned;
  const restored = await restoreLatest(packages, since, {
    readDocument: deps.readDocument,
    setLatest: deps.setLatest,
    log: deps.stdout,
  });
  deps.stdout(
    restored.length === 0
      ? `npm latest holds for all ${new Set(packages.map((pkg) => pkg.name)).size} packages`
      : `Moved npm latest up again for ${restored.length} packages`,
  );
  return 0;
}

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2));
}
