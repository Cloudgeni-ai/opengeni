// Every repository file that can change what the macOS jobs of
// artifact-runtime.yml build or smoke-test. A batch reuses main's macOS output
// only when none of these differ (scripts/ci/reuse-mac-runtime.ts), so when in
// doubt a path belongs here: an extra entry costs a rebuild, a missing one
// would reuse a stale library.
//
// Two checks keep the list complete. scripts/artifact-runtime-inputs.test.ts
// follows the build's TypeScript imports, and every native build compares the
// files Cargo compiled with this list (assertCompiledFilesAreInputs).
import { isAbsolute, relative, resolve } from "node:path";

/** Exact files, or directories with everything below them. */
export const MAC_BUILD_INPUTS: readonly string[] = [
  // Runner images, toolchain version, build steps and flags.
  ".github/workflows/artifact-runtime.yml",
  ".bun-version",
  ".cargo",
  ".gitattributes",
  "rust-toolchain",
  "rust-toolchain.toml",
  // What `bun install` gives the build and smoke scripts.
  ".npmrc",
  "bun.lock",
  "bunfig.toml",
  "package.json",
  "patches",
  "tsconfig.base.json",
  "tsconfig.json",
  // The build and smoke scripts, the kernel and its fixtures.
  "scripts/artifact-kernel-rust.ts",
  "scripts/artifact-runtime-inputs.ts",
  "scripts/build-artifact-runtime-target.ts",
  "packages/artifact-tool",
  // The contracts modules those scripts import. The rest of the package changes
  // often and never reaches the build.
  "packages/contracts/package.json",
  "packages/contracts/tsconfig.json",
  "packages/contracts/src/document-artifact-commands.ts",
  "packages/contracts/src/editable-artifact-binary.ts",
  "packages/contracts/src/editable-artifact-causal-frontier.ts",
  "packages/contracts/src/editable-artifact-codec-registry.ts",
  "packages/contracts/src/editable-artifact-versions.ts",
  "packages/contracts/src/editable-artifacts.ts",
  "packages/contracts/src/presentation-artifact-commands",
  "packages/contracts/src/presentation-artifact-commands.ts",
  "packages/contracts/src/spreadsheet-artifact-commands.ts",
  "packages/contracts/src/spreadsheet-artifact-date.ts",
  "packages/contracts/src/spreadsheet-artifact-query.ts",
];

/** Whether a repository-relative path is covered by the list. */
export function isMacBuildInput(path: string): boolean {
  return MAC_BUILD_INPUTS.some((input) => path === input || path.startsWith(`${input}/`));
}

/** The prerequisites in a Cargo `.d` file, whose paths escape spaces with a backslash. */
export function cargoDependencies(depInfo: string): string[] {
  return depInfo
    .split(/\r?\n/u)
    .flatMap((line) => {
      const separator = line.indexOf(": ");
      return separator < 0 ? [] : (line.slice(separator + 2).match(/(?:\\ |[^ ])+/gu) ?? []);
    })
    .map((path) => path.replaceAll("\\ ", " "));
}

/**
 * Fails the build when Cargo compiled a repository file the list does not
 * cover. Files Cargo generated below `targetDirectory` are outputs.
 */
export function assertCompiledFilesAreInputs(
  depInfo: string,
  repositoryRoot: string,
  targetDirectory: string,
): void {
  const below = (path: string, directory: string) => {
    const rest = relative(directory, path);
    return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
  };
  const compiled = cargoDependencies(depInfo).map((path) => resolve(repositoryRoot, path));
  const inRepository = compiled.filter(
    (path) => below(path, repositoryRoot) && !below(path, targetDirectory),
  );
  if (inRepository.length === 0) throw new Error("Cargo listed no repository source files");
  const unlisted = inRepository
    .map((path) => relative(repositoryRoot, path).replaceAll("\\", "/"))
    .filter((path) => !isMacBuildInput(path));
  if (unlisted.length > 0)
    throw new Error(
      `Add these compiled files to MAC_BUILD_INPUTS in scripts/artifact-runtime-inputs.ts: ${[...new Set(unlisted)].join(", ")}`,
    );
}
