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
 * Every stable publishing job holds the shared `npm-stable-latest`
 * concurrency group, so no other stable publication writes between this read
 * and the writes that follow it. npm can acknowledge a write before its tag
 * settles, so a writer also waits, still holding the group, until npm serves
 * what it wrote (`settle`).
 *
 * The stable publication workflows also run it from their own commit, so it
 * holds even for a source that predates this guard:
 *
 *   check --root <source> [--plan <receipt>]
 *     Before publishing a source without its own guard: fail when publishing
 *     it would move `latest` back. `--plan` limits the packages to the pending
 *     entries of the package plan receipt; without it, every release-contract
 *     package of the source counts. The source's CLI counts while npm does
 *     not have its version.
 */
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

export type SettleOptions = {
  log: (message: string) => void;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
};

/**
 * Waits until npm's `latest` for every package is at least its version, so a
 * write npm acknowledged but has not settled yet cannot land after the next
 * stable writer reads `latest`. Under the shared group nothing else writes a
 * higher stable version meanwhile, so a package this run did not write is
 * settled at once. Throws when npm has not settled by the deadline.
 */
export async function awaitLatest(
  packages: readonly PackageVersion[],
  readLatest: LatestReader,
  options: SettleOptions,
): Promise<void> {
  const sleep = options.sleep ?? ((milliseconds: number) => Bun.sleep(milliseconds));
  const now = options.now ?? (() => performance.now());
  const deadline = now() + (options.timeoutMs ?? 10 * 60_000);
  for (const pkg of packages) assertVersion(pkg.version, `${pkg.name} version`);
  let pending = [...packages];
  let reported = false;
  for (;;) {
    // An unreadable tag is retried until the deadline.
    const current = await Promise.all(
      pending.map((pkg) => readLatest(pkg.name).catch(() => undefined)),
    );
    const unsettled = pending.flatMap((pkg, index) => {
      const latest = current[index];
      return typeof latest === "string" &&
        VERSION_PATTERN.test(latest) &&
        Bun.semver.order(latest, pkg.version) >= 0
        ? []
        : [{ ...pkg, latest }];
    });
    if (unsettled.length === 0) return;
    const lines = unsettled.map(
      ({ name, version, latest }) =>
        `${name}@${version} (npm latest ${latest === undefined ? "unreadable" : (latest ?? "none")})`,
    );
    if (now() >= deadline) {
      throw new Error(
        `npm latest has not settled for ${lines.join(", ")}; check npm before ` +
          "approving another stable npm publication",
      );
    }
    if (!reported) {
      options.log(`Waiting for npm latest to settle for ${lines.join(", ")}`);
      reported = true;
    }
    pending = unsettled.map(({ name, version }) => ({ name, version }));
    await sleep(10_000);
  }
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

/**
 * Whether npm already has this exact version, read uncached. A missing
 * package or version is absent; other registry errors are retried, then fail.
 */
export async function registryHasVersion(
  name: string,
  version: string,
  request: RegistryRequest = fetch,
  sleep: (milliseconds: number) => Promise<void> = (milliseconds) => Bun.sleep(milliseconds),
): Promise<boolean> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const document = await getJson(
        request,
        `${REGISTRY}/${encodeURIComponent(name)}/${encodeURIComponent(version)}?write=true`,
        "application/json",
      );
      if (document.status === 200) return true;
      if (document.status === 404) return false;
      throw new Error(`npm registry returned ${document.status} for ${name}@${version}`);
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep(attempt * 2_000);
    }
  }
  throw new Error(
    `Could not read ${name}@${version} from npm: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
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
  hasVersion: (name: string, version: string) => Promise<boolean>;
  stdout: (message: string) => void;
  stderr: (message: string) => void;
  settle?: Omit<SettleOptions, "log">;
};

const defaultCliDeps: CliDeps = {
  readLatest: (name) => registryLatest(name),
  hasVersion: (name, version) => registryHasVersion(name, version),
  stdout: (message) => process.stdout.write(`${message}\n`),
  stderr: (message) => process.stderr.write(`${message}\n`),
};

/**
 * Runs one mode; returns the process exit code.
 *
 *   (none)  Print the dist-tag for this checkout's publication.
 *   settle  After publishing as `latest`: wait until npm serves it.
 *   check   See above.
 */
export async function runCli(
  args: readonly string[],
  deps: CliDeps = defaultCliDeps,
): Promise<number> {
  const [mode, ...rest] = args;
  // Exactly the packages `changeset publish` considers in this checkout: the
  // CLI has already been handled and marked private by publish-unscoped-first.
  const changesetPackages = () =>
    publishableWorkspacePackages().map(({ name, version }) => ({ name, version }));
  if (mode === undefined) {
    const packages = changesetPackages();
    deps.stdout(await releaseDistTag(packages, deps.readLatest, deps.stderr));
    return 0;
  }
  if (mode === "settle") {
    const packages = changesetPackages();
    await awaitLatest(packages, deps.readLatest, { ...deps.settle, log: deps.stderr });
    deps.stdout(`npm serves latest for all ${packages.length} packages`);
    return 0;
  }
  if (mode !== "check") {
    deps.stderr(`Unknown mode ${mode}; expected settle or check`);
    return 2;
  }
  const { values } = parseArgs({
    args: [...rest],
    options: { root: { type: "string" }, plan: { type: "string" } },
    strict: true,
    allowPositionals: false,
  });
  if (!values.root) {
    deps.stderr("--root <source checkout> is required");
    return 2;
  }
  const planned = values.plan
    ? pendingPlanPackages(readFileSync(values.plan, "utf8"))
    : releaseContractPackages(values.root).map(({ name, version }) => ({ name, version }));
  // An already-published CLI is never retagged: npm refuses it with E409.
  const cli = sourceCliPackage(values.root);
  const cliPending = cli !== null && !(await deps.hasVersion(cli.name, cli.version));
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

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2));
}
