import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = process.env.OPENGENI_RELEASE_SOURCE_ROOT
  ? resolve(process.env.OPENGENI_RELEASE_SOURCE_ROOT)
  : join(dirname(fileURLToPath(import.meta.url)), "..");

export const PUBLISHED_DEP_FIELDS = [
  "dependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;
export const ALL_DEP_FIELDS = [...PUBLISHED_DEP_FIELDS, "devDependencies"] as const;

/**
 * The oldest zod our published packages accept from a customer's project.
 * Raising it is a breaking change; security fixes go in our lockfile.
 */
export const OLDEST_SUPPORTED_ZOD = "4.2.1";

type DepField = (typeof ALL_DEP_FIELDS)[number];

/** The one unscoped npm name Opengeni publishes: the `opengeni` CLI. */
export const OPENGENI_CLI_PACKAGE_NAME = "opengeni";

const scopedPackageNamePattern = /^@opengeni\/[a-z0-9][a-z0-9-]*$/u;

/**
 * Whether `name` is an npm name Opengeni publishes: an `@opengeni/*` package or
 * the exact unscoped `opengeni` CLI. Other unscoped names are never admitted.
 */
export function isPublishedPackageName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    (name === OPENGENI_CLI_PACKAGE_NAME || scopedPackageNamePattern.test(name))
  );
}

/**
 * The published Opengeni package a module specifier imports (`@opengeni/sdk`
 * for `@opengeni/sdk/artifacts`, `opengeni` for `opengeni`), or null. Any
 * `@opengeni/` specifier names its scoped package, so callers still report an
 * unknown or misspelled one.
 */
export function publishedPackageOfSpecifier(specifier: string): string | null {
  const parts = specifier.split("/");
  if (specifier.startsWith("@opengeni/")) return parts.slice(0, 2).join("/");
  return parts[0] === OPENGENI_CLI_PACKAGE_NAME ? OPENGENI_CLI_PACKAGE_NAME : null;
}

/** File stem npm uses for a package's tarball: the name without its scope. */
export function npmTarballStem(name: string): string {
  return name.startsWith("@") ? name.slice(name.indexOf("/") + 1) : name;
}

/**
 * Whether a package is published best-effort, outside the release contract.
 * The unscoped `opengeni` CLI is: it is built, guarded and versioned in
 * lockstep with the `@opengeni` packages, but a release that cannot write it
 * (for example an npm token limited to the `@opengeni` scope) warns and
 * continues. It is never part of release candidates, expected package sets,
 * BOMs or canary cohorts.
 */
export function isBestEffortPublication(name: string): boolean {
  return name === OPENGENI_CLI_PACKAGE_NAME;
}

export type PackageJson = Record<string, unknown> & {
  name?: string;
  version?: string;
  private?: boolean;
  scripts?: Record<string, string>;
  bin?: string | Record<string, string>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

export type WorkspacePackage = {
  dir: string;
  packagePath: string;
  name: string;
  version: string;
  packageJson: PackageJson;
};

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function readPackage(path: string): PackageJson | null {
  try {
    return readJson(path) as PackageJson;
  } catch {
    return null;
  }
}

export function changesetIgnoreSet(root = repoRoot): Set<string> {
  const config = readJson(join(root, ".changeset", "config.json")) as { ignore?: string[] };
  return new Set(config.ignore ?? []);
}

/**
 * Directories the root manifest excludes from its workspace globs with an
 * exact `!dir` entry, such as a native app that keeps its own install.
 */
export function excludedWorkspaceDirectories(root = repoRoot): Set<string> {
  const manifest = readPackage(join(root, "package.json"));
  const workspaces = Array.isArray(manifest?.workspaces) ? manifest.workspaces : [];
  return new Set(
    workspaces
      .filter((entry): entry is string => typeof entry === "string" && entry.startsWith("!"))
      .map((entry) => entry.slice(1).replace(/\/+$/u, "")),
  );
}

export function workspacePackages(root = repoRoot): WorkspacePackage[] {
  const packages: WorkspacePackage[] = [];
  const excluded = excludedWorkspaceDirectories(root);
  for (const group of ["apps", "packages"]) {
    const groupDir = join(root, group);
    let entries: string[];
    try {
      entries = readdirSync(groupDir);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      if (excluded.has(`${group}/${entry}`)) continue;
      const packagePath = join(groupDir, entry, "package.json");
      const packageJson = readPackage(packagePath);
      if (!packageJson?.name || !packageJson.version) {
        continue;
      }
      packages.push({
        dir: relative(root, join(groupDir, entry)),
        packagePath,
        name: packageJson.name,
        version: packageJson.version,
        packageJson,
      });
    }
  }
  return packages.sort((a, b) => a.dir.localeCompare(b.dir));
}

export function workspacePackageByName(): Map<string, WorkspacePackage> {
  return new Map(workspacePackages().map((pkg) => [pkg.name, pkg]));
}

export function workspaceVersionMap(): Map<string, string> {
  return new Map(workspacePackages().map((pkg) => [pkg.name, pkg.version]));
}

export function publishableWorkspacePackages(root = repoRoot): WorkspacePackage[] {
  const ignored = changesetIgnoreSet(root);
  return workspacePackages(root).filter(
    (pkg) =>
      isPublishedPackageName(pkg.name) &&
      pkg.packageJson.private !== true &&
      !ignored.has(pkg.name),
  );
}

/**
 * The packages every release must publish: the publishable packages without
 * the best-effort ones. Release candidates, expected package sets, post-publish
 * verification and canary cohorts use this set.
 */
export function releaseContractPackages(root = repoRoot): WorkspacePackage[] {
  return publishableWorkspacePackages(root).filter((pkg) => !isBestEffortPublication(pkg.name));
}

export function workspaceDependencyNames(
  pkg: WorkspacePackage,
  fields: readonly DepField[] = PUBLISHED_DEP_FIELDS,
): string[] {
  const workspaceNames = workspacePackageByName();
  const names = new Set<string>();
  for (const field of fields) {
    const deps = pkg.packageJson[field] as Record<string, string> | undefined;
    for (const depName of Object.keys(deps ?? {})) {
      if (workspaceNames.has(depName)) {
        names.add(depName);
      }
    }
  }
  return [...names].sort();
}

export function topologicallySortedPackages(
  packages: readonly WorkspacePackage[],
  fields: readonly DepField[] = ALL_DEP_FIELDS,
): WorkspacePackage[] {
  const selected = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const ordered: WorkspacePackage[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function visit(pkg: WorkspacePackage): void {
    if (visited.has(pkg.name)) {
      return;
    }
    if (visiting.has(pkg.name)) {
      throw new Error(`Workspace dependency cycle detected at ${pkg.name}`);
    }
    visiting.add(pkg.name);
    for (const depName of workspaceDependencyNames(pkg, fields)) {
      const dep = selected.get(depName);
      if (dep) {
        visit(dep);
      }
    }
    visiting.delete(pkg.name);
    visited.add(pkg.name);
    ordered.push(pkg);
  }

  for (const pkg of packages) {
    visit(pkg);
  }
  return ordered;
}
