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
 * Run as a script, it prints the dist-tag for the packages `changeset publish`
 * would publish from this checkout (`latest` or `backfill`) and explains a
 * `backfill` decision on stderr. Unreadable registry tags fail the run: an
 * unverified `latest` move is never made.
 */
import { publishableWorkspacePackages } from "./publishable-workspaces";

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

if (import.meta.main) {
  // Exactly the packages `changeset publish` considers in this checkout: the
  // CLI has already been handled and marked private by publish-unscoped-first.
  const packages = publishableWorkspacePackages().map(({ name, version }) => ({ name, version }));
  const tag = await releaseDistTag(
    packages,
    (name) => registryLatest(name),
    (message) => process.stderr.write(`${message}\n`),
  );
  process.stdout.write(`${tag}\n`);
}
