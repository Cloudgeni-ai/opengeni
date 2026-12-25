import { describe, expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import {
  assertCompiledFilesAreInputs,
  cargoDependencies,
  isMacBuildInput,
  MAC_BUILD_INPUTS,
} from "./artifact-runtime-inputs";

const root = realpathSync(resolve(import.meta.dir, ".."));

/** Every repository file the build and smoke scripts import, directly or not. */
function importedFiles(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const queue = entries.map((entry) => resolve(root, entry));
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.[mc]?[jt]s$/u.test(file)) continue;
    const source = readFileSync(file, "utf8").replace(/^#!.*/u, "");
    const loader = file.endsWith("ts") ? "ts" : "js";
    for (const { path } of new Bun.Transpiler({ loader }).scanImports(source)) {
      if (path.startsWith("node:") || path === "bun") continue;
      const target = realpathSync(Bun.resolveSync(path, dirname(file)));
      if (!relative(root, target).split("/").includes("node_modules")) queue.push(target);
    }
  }
  return [...seen].map((file) => relative(root, file)).sort();
}

describe("macOS build inputs", () => {
  test("cover every file the build and smoke scripts import", () => {
    const files = importedFiles([
      "scripts/build-artifact-runtime-target.ts",
      "packages/artifact-tool/kernel/bindings/napi/scripts/smoke.mjs",
    ]);
    // Proof that the walk reaches other packages.
    expect(files).toContain("packages/contracts/src/editable-artifacts.ts");
    expect(files.filter((file) => !isMacBuildInput(file))).toEqual([]);
  });

  test("cover the runner, toolchain, dependencies and build steps", () => {
    for (const path of [
      ".github/workflows/artifact-runtime.yml",
      ".bun-version",
      "bun.lock",
      "patches/any.patch",
      "scripts/artifact-runtime-inputs.ts",
      "packages/artifact-tool/kernel/rust-toolchain.toml",
      "packages/artifact-tool/kernel/bindings/fixtures/text-layout-font.hex",
    ])
      expect(isMacBuildInput(path), path).toBe(true);
    for (const path of ["packages/artifact-tool-extra/a.ts", "apps/web/src/a.ts", "bun.lock2"])
      expect(isMacBuildInput(path), path).toBe(false);
  });

  test("cover the configuration no import or Cargo file shows", () => {
    expect(MAC_BUILD_INPUTS.filter((path) => !/^(?:packages|scripts)\//u.test(path))).toEqual([
      ".github/workflows/artifact-runtime.yml",
      ".bun-version",
      ".cargo",
      ".gitattributes",
      "rust-toolchain",
      "rust-toolchain.toml",
      ".npmrc",
      "bun.lock",
      "bunfig.toml",
      "package.json",
      "patches",
      "tsconfig.base.json",
      "tsconfig.json",
    ]);
    for (const path of ["package.json", "tsconfig.json"])
      expect(MAC_BUILD_INPUTS).toContain(`packages/contracts/${path}`);
  });

  test("every Unix native build runs the Cargo check before its smoke test", () => {
    const source = readFileSync(resolve(root, "scripts/build-artifact-runtime-target.ts"), "utf8");
    expect(source).toMatch(
      /if \(definition\.os !== "win32"\)\s+assertCompiledFilesAreInputs\(\s+await readFile\(/u,
    );
  });

  test("a build fails when Cargo compiled a file outside the list", () => {
    const target = "/repo/packages/artifact-tool/kernel/bindings/napi/target";
    const check = (...paths: string[]) =>
      assertCompiledFilesAreInputs(`${target}/out.so: ${paths.join(" ")}\n`, "/repo", target);
    const listed = "/repo/packages/artifact-tool/kernel/src/lib.rs";
    expect(() => check(listed, `${target}/build/generated.rs`, "/opt/cargo/dep.rs")).not.toThrow();
    expect(() => check(listed, "/repo/packages/fonts/font.ttf")).toThrow(
      "Add these compiled files to MAC_BUILD_INPUTS in scripts/artifact-runtime-inputs.ts: packages/fonts/font.ttf",
    );
    expect(() => check("/elsewhere/lib.rs")).toThrow("no repository source files");
    expect(cargoDependencies("/a/out: /a/one\\ two.rs /a/b.rs\n\n")).toEqual([
      "/a/one two.rs",
      "/a/b.rs",
    ]);
  });
});
