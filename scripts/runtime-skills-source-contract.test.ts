import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("runtime Skills have one explicit composition owner and no legacy default bundles", () => {
  for (const legacyDirectory of [
    "packages/runtime/src/bundled_hashicorp_terraform_skills",
    "packages/runtime/src/bundled_skill_library",
  ]) {
    expect(existsSync(join(repositoryRoot, legacyDirectory))).toBe(false);
  }

  expect(existsSync(join(repositoryRoot, "packages/runtime/src/curated_skill_library"))).toBe(true);

  // The public entry point and the folders behind it.
  const runtimeRoot = join(repositoryRoot, "packages/runtime/src");
  const facadeFolder =
    /^(?:agent|compaction|git|mcp|repositories|runs|sandbox-setup|tools)[\\/].*\.ts$/;
  const facadeFiles = readdirSync(runtimeRoot, { recursive: true, encoding: "utf8" }).filter(
    (file) => file === "index.ts" || facadeFolder.test(file),
  );
  expect(facadeFiles.length).toBeGreaterThan(50);
  const runtimeFacade = facadeFiles
    .map((file) => readFileSync(join(runtimeRoot, file), "utf8"))
    .join("\n");
  const runtimeSkills = readFileSync(
    join(repositoryRoot, "packages/runtime/src/runtime-skills.ts"),
    "utf8",
  );

  expect(runtimeFacade).not.toContain("lazySkillSourceWithPackSkills");
  expect(runtimeFacade).not.toContain("bundled_hashicorp_terraform_skills");
  expect(runtimeFacade).not.toContain("bundled_skill_library");
  expect(runtimeSkills).not.toContain('source: "bundled"');
  expect(runtimeSkills).toContain('source: "installation"');
  expect(runtimeSkills).not.toContain('source: "pack"');
  expect(runtimeSkills).toContain('source: "session"');
  expect(runtimeSkills).toContain('source: "native_tool"');
});
