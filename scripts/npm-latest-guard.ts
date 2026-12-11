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
 * and the writes that follow it.
 *
 * The stable publication workflows also run it from their own commit, so it
 * holds even for a source that predates this guard (or the CLI-only path):
 *
 *   check --root <source> [--plan <receipt>]
 *     Before publishing a source without its own guard: fail when publishing
 *     it would move `latest` back. `--plan` limits the packages to the pending
 *     entries of the package plan receipt; without it, every release-contract
 *     package of the source counts. The source's CLI counts while npm does
 *     not have its version.
 *
 *   settle --root <source> [--plan <receipt> | --cli-only]
 *          [--after-publish [--cli-receipt <file>]]
 *     npm can acknowledge a write minutes before it serves the version or
 *     moves `latest`. While npm shows a stable version of a package above its
 *     `latest` that was published in the last hour, that no other dist-tag
 *     points at and that was published after the version `backfill` points
 *     at, a write may still be settling. Every
 *     stable writer runs this, still holding the group, right before
 *     publishing (so an earlier writer's late write cannot land after its
 *     own) and always after publishing, even when the publish failed part
 *     way. `--after-publish` also requires npm to show each planned version:
 *     this run may have written it, so a version npm does not show is
 *     unconfirmed and fails. Only the best-effort CLI is exempt, when the
 *     source's `--cli-receipt` says it was never written. It fails when npm
 *     has not settled within 10 minutes. The packages are those `check` uses,
 *     plus the source's CLI (with `--cli-only`, only the CLI).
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

/**
 * A package's `latest`, the versions other dist-tags point at, the version
 * `backfill` points at, and the publish time of each version npm shows.
 */
export type PackageState = {
  latest: string | null;
  otherTagged: string[];
  backfill: string | null;
  published: Record<string, string>;
};
/** The package's state, or null when npm has no such package. */
export type PackageStateReader = (name: string) => Promise<PackageState | null>;

/** Reads the full package document uncached (`?write=true`); a missing package is null. */
export async function registryPackageState(
  name: string,
  request: RegistryRequest = fetch,
  sleep: (milliseconds: number) => Promise<void> = (milliseconds) => Bun.sleep(milliseconds),
): Promise<PackageState | null> {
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
      const body = (document.body ?? {}) as {
        "dist-tags"?: unknown;
        versions?: unknown;
        time?: unknown;
      };
      const time = (body.time && typeof body.time === "object" ? body.time : {}) as Record<
        string,
        unknown
      >;
      const versions =
        body.versions && typeof body.versions === "object" ? Object.keys(body.versions) : [];
      const tags = body["dist-tags"];
      const latest = latestOf(tags, name);
      return {
        latest,
        otherTagged: Object.entries(tags as Record<string, unknown>).flatMap(([tag, version]) =>
          tag !== LATEST_DIST_TAG && typeof version === "string" ? [version] : [],
        ),
        backfill:
          tags &&
          typeof tags === "object" &&
          typeof (tags as Record<string, unknown>)[BACKFILL_DIST_TAG] === "string"
            ? ((tags as Record<string, unknown>)[BACKFILL_DIST_TAG] as string)
            : null,
        published: Object.fromEntries(
          versions.map((version) => [
            version,
            typeof time[version] === "string" ? time[version] : "",
          ]),
        ),
      };
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep(attempt * 2_000);
    }
  }
  throw new Error(
    `Could not read npm package ${name}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/** How long after its publication a stable version above `latest` counts as still settling. */
export const SETTLING_WINDOW_MS = 60 * 60_000;
const STABLE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:\+[0-9A-Za-z.-]+)?$/u;

/**
 * Stable versions npm shows above `latest` (any, when there is no `latest`)
 * that were published within the settling window and that no other dist-tag
 * points at: a write that may not have moved `latest` yet. A version another
 * tag points at was written under that tag (a `backfill` publication, or a
 * rolled-back version an operator tagged), and older ones are a deliberate
 * rollback; both are ignored. So is every stable version published no later
 * than the version `backfill` points at: that tag rolls on to the latest
 * backfill, whose writer held the stable lock and settled before publishing,
 * so a version still settling then would have failed it. Other tags, such as
 * `canary`, are written without the stable lock and vouch for nothing else.
 */
export function settlingVersions(
  state: PackageState,
  nowMs: number,
  windowMs = SETTLING_WINDOW_MS,
): string[] {
  if (state.latest !== null) assertVersion(state.latest, "npm latest");
  const backfillAt =
    state.backfill !== null && STABLE_VERSION_PATTERN.test(state.backfill)
      ? Date.parse(state.published[state.backfill] ?? "")
      : Number.NaN;
  const otherTagged = new Set(state.otherTagged);
  return Object.entries(state.published)
    .filter(([version, time]) => {
      if (!STABLE_VERSION_PATTERN.test(version)) return false;
      if (state.latest !== null && Bun.semver.order(version, state.latest) <= 0) return false;
      if (otherTagged.has(version)) return false;
      const publishedAt = Date.parse(time);
      if (!Number.isFinite(publishedAt)) return true;
      if (Number.isFinite(backfillAt) && publishedAt <= backfillAt) return false;
      return nowMs - publishedAt < windowMs;
    })
    .map(([version]) => version)
    .sort((a, b) => Bun.semver.order(a, b));
}

/** A package to settle; `mustAppear` also requires npm to show its version. */
export type SettleTarget = PackageVersion & { mustAppear: boolean };

export type SettleOptions = {
  log: (message: string) => void;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
};

/**
 * Waits until no package has a version still settling, and every `mustAppear`
 * version is on npm. Anything still settling, unreadable or missing at the
 * deadline throws: a `mustAppear` version this run may have written, which
 * npm does not show, is an unconfirmed write.
 */
export async function awaitSettled(
  targets: readonly SettleTarget[],
  readState: PackageStateReader,
  options: SettleOptions,
): Promise<void> {
  const sleep = options.sleep ?? ((milliseconds: number) => Bun.sleep(milliseconds));
  const now = options.now ?? (() => Date.now());
  const deadline = now() + (options.timeoutMs ?? 10 * 60_000);
  for (const target of targets) assertVersion(target.version, `${target.name} version`);
  let pending = [...targets];
  let reported = false;
  for (;;) {
    const states = await Promise.all(
      pending.map((target) => readState(target.name).catch((error: unknown) => error as Error)),
    );
    const waiting = pending.flatMap((target, index) => {
      const state = states[index];
      const label = `${target.name}@${target.version}`;
      if (state instanceof Error) {
        return [{ target, line: `${label}: ${state.message}` }];
      }
      const settling = state ? settlingVersions(state, now()) : [];
      if (settling.length > 0) {
        const line = `${target.name}: npm latest ${state?.latest ?? "none"} is below ${settling.join(", ")}, published in the last hour`;
        return [{ target, line }];
      }
      if (target.mustAppear && !(state && target.version in state.published)) {
        return [
          { target, line: `${label}: npm does not show it, so this run's write is unconfirmed` },
        ];
      }
      return [];
    });
    if (waiting.length === 0) return;
    if (now() >= deadline) {
      throw new Error(
        `npm has not settled: ${waiting.map((entry) => entry.line).join("; ")}. ` +
          "Check npm before approving another stable npm publication",
      );
    }
    if (!reported) {
      options.log(`Waiting for npm to settle: ${waiting.map((entry) => entry.line).join("; ")}`);
      reported = true;
    }
    pending = waiting.map((entry) => entry.target);
    await sleep(10_000);
  }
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

/**
 * What `publish-unscoped-first.ts` records about the CLI write in the file
 * named by OPENGENI_CLI_PUBLISH_RECEIPT. `version` is null when it never
 * found the CLI's version; `mayHaveWritten` is false only when npm certainly
 * has no write of this run (never attempted, or refused for lack of rights).
 */
export type CliPublishReceipt = { name: string; version: string | null; mayHaveWritten: boolean };

/**
 * Whether the receipt proves this run never wrote `cli`. A missing or
 * malformed receipt (a source from before receipts, or a crash) proves nothing.
 */
export function cliCertainlyUnwritten(path: string | undefined, cli: PackageVersion): boolean {
  if (!path || !existsSync(path)) return false;
  try {
    const receipt = JSON.parse(readFileSync(path, "utf8")) as Partial<CliPublishReceipt>;
    return (
      receipt.name === cli.name &&
      (receipt.version === null || receipt.version === cli.version) &&
      receipt.mayHaveWritten === false
    );
  } catch {
    return false;
  }
}

export type CliDeps = {
  readLatest: LatestReader;
  hasVersion: (name: string, version: string) => Promise<boolean>;
  readState: PackageStateReader;
  stdout: (message: string) => void;
  stderr: (message: string) => void;
  settle?: Omit<SettleOptions, "log">;
};

const defaultCliDeps: CliDeps = {
  readLatest: (name) => registryLatest(name),
  hasVersion: (name, version) => registryHasVersion(name, version),
  readState: (name) => registryPackageState(name),
  stdout: (message) => process.stdout.write(`${message}\n`),
  stderr: (message) => process.stderr.write(`${message}\n`),
};

/** Runs one mode (see the file header); returns the process exit code. */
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
  if (mode !== "check" && mode !== "settle") {
    deps.stderr(`Unknown mode ${mode}; expected settle or check`);
    return 2;
  }
  const { values } = parseArgs({
    args: [...rest],
    options: {
      root: { type: "string" },
      plan: { type: "string" },
      "cli-only": { type: "boolean" },
      "after-publish": { type: "boolean" },
      "cli-receipt": { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (!values.root) {
    deps.stderr("--root <source checkout> is required");
    return 2;
  }
  if (
    mode === "check" &&
    (values["cli-only"] || values["after-publish"] || values["cli-receipt"])
  ) {
    deps.stderr("check takes only --root and --plan");
    return 2;
  }
  if (values["cli-only"] && values.plan) {
    deps.stderr("--cli-only and --plan exclude each other");
    return 2;
  }
  if (values["cli-receipt"] && (!values["after-publish"] || values["cli-only"])) {
    deps.stderr("--cli-receipt needs --after-publish and the scoped packages");
    return 2;
  }
  const planned = values["cli-only"]
    ? []
    : values.plan
      ? pendingPlanPackages(readFileSync(values.plan, "utf8"))
      : releaseContractPackages(values.root).map(({ name, version }) => ({ name, version }));
  if (mode === "settle") {
    const cli = sourceCliPackage(values.root);
    if (values["cli-only"] && cli === null) {
      deps.stderr(`${values.root} has no ${OPENGENI_CLI_PACKAGE_NAME} package`);
      return 2;
    }
    const afterPublish = values["after-publish"] === true;
    const targets: SettleTarget[] = [
      ...planned.map((pkg) => ({ ...pkg, mustAppear: afterPublish })),
      // The best-effort CLI need not appear only when this run certainly never wrote it.
      ...(cli
        ? [
            {
              ...cli,
              mustAppear: afterPublish && !cliCertainlyUnwritten(values["cli-receipt"], cli),
            },
          ]
        : []),
    ];
    await awaitSettled(targets, deps.readState, { ...deps.settle, log: deps.stderr });
    deps.stdout(`npm has settled for ${targets.length} packages`);
    return 0;
  }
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
