import { expect, test } from "bun:test";

import {
  changeDistances,
  createFileDependencyGraph,
  importClosure,
  withoutComments,
} from "./test-dependency-graph";
import type { WorkspaceGraph } from "./workspace";

const pkg = {
  dir: "packages/lib",
  packagePath: "packages/lib/package.json",
  name: "@opengeni/lib",
  version: "0.0.0",
  packageJson: {
    name: "@opengeni/lib",
    exports: {
      ".": { types: "./src/index.ts", default: "./src/index.ts" },
      "./leaf": "./src/leaf.ts",
    },
  },
};
const workspaces = {
  packages: [pkg],
  byDirectory: new Map([[pkg.dir, pkg]]),
  byName: new Map([[pkg.name, pkg]]),
  dependencies: new Map(),
  dependents: new Map(),
} as unknown as WorkspaceGraph;

const sources: Record<string, string> = {
  "packages/lib/package.json": "{}",
  // A barrel re-exporting every module, as package indexes do.
  "packages/lib/src/index.ts": [
    'export { prompt } from "./prompt";',
    'export * from "./leaf";',
    ...Array.from({ length: 30 }, (_, i) => `export * from "./m${i}";`),
  ].join("\n"),
  "packages/lib/src/prompt.ts":
    'import { TEXT } from "./text.js";\nexport const prompt = () => TEXT;',
  "packages/lib/src/text.ts": 'export const TEXT = "hello";',
  "packages/lib/src/leaf.ts": "export const leaf = 1;",
  ...Object.fromEntries(
    Array.from({ length: 30 }, (_, i) => [
      `packages/lib/src/m${i}.ts`,
      `export const m${i} = ${i};`,
    ]),
  ),
  "packages/lib/test/prompt.test.ts": 'import { prompt } from "@opengeni/lib";',
  "packages/lib/test/everything.test.ts": 'import * as lib from "../src/index";',
  "packages/lib/test/leaf.test.ts": 'import { leaf } from "@opengeni/lib/leaf";',
  "apps/web/vite.config.ts": "export default {};",
  "apps/web/package.json": "{}",
  "apps/web/src/main.tsx": "export {};",
  "apps/web/src/config.test.ts":
    'const config = await readFile(new URL("../vite.config.ts", import.meta.url), "utf8");',
  "test/e2e/build.browser.e2e.ts": [
    'const repoRoot = new URL("../..", import.meta.url).pathname;',
    "await readFile(`${repoRoot}/apps/web/dist/.vite/manifest.json`);",
  ].join("\n"),
  "test/e2e/root-only.browser.e2e.ts":
    'const repoRoot = new URL("../..", import.meta.url).pathname;',
  "scripts/check.test.ts": 'readFileSync(join(repoRoot, "docker", "server.Dockerfile"));',
  "docker/server.Dockerfile": "FROM scratch",
  "test/e2e/names-test.e2e.ts": 'const other = "packages/lib/test/leaf.test.ts";',
  "scripts/catalog.test.ts": "readFileSync(`${repoRoot}data/catalog/list.json`);",
  "data/catalog/list.json": "[]",
  "scripts/module.test.ts": 'moduleSource("apps/web/src/routes/chat");',
  "scripts/entry-only.test.ts": 'readFileSync("apps/web/src/routes/chat.ts");',
  "apps/web/src/routes/chat.ts": "export {};",
  "apps/web/src/routes/chat/list.ts": "export {};",
  "apps/web/src/routes/chat/parts/row.ts": "export {};",
  "apps/web/src/routes/chat-menu.ts": "export {};",
  "scripts/commented.test.ts": [
    "// Reads apps/web/vite.config.ts, like ../docker/server.Dockerfile does.",
    '/* join(repoRoot, "docker", "server.Dockerfile") */',
    'const url = "https://example.com/apps/web/x"; // not "data/catalog/list.json"',
  ].join("\n"),
};
const graph = createFileDependencyGraph({
  files: Object.keys(sources).sort(),
  read: (path) => sources[path] ?? null,
  workspaces,
});
const dependencies = (path: string) => [...(graph.dependencies.get(path) ?? [])].sort();

test("imports resolve relatively, through package exports, and through a barrel to the defining module", () => {
  expect(dependencies("packages/lib/src/prompt.ts")).toEqual(["packages/lib/src/text.ts"]);
  expect(dependencies("packages/lib/test/leaf.test.ts")).toEqual(["packages/lib/src/leaf.ts"]);
  // The named import reaches the module defining it, besides the barrel.
  expect(dependencies("packages/lib/test/prompt.test.ts")).toEqual([
    "packages/lib/src/index.ts",
    "packages/lib/src/prompt.ts",
  ]);
});

test("files named by path count: a config read at run time, build output, joined paths", () => {
  expect(dependencies("apps/web/src/config.test.ts")).toEqual(["apps/web/vite.config.ts"]);
  // Build output stands for the files directly in the workspace that builds it.
  expect(dependencies("test/e2e/build.browser.e2e.ts")).toEqual([
    "apps/web/package.json",
    "apps/web/vite.config.ts",
  ]);
  expect(dependencies("scripts/check.test.ts")).toEqual(["docker/server.Dockerfile"]);
  // A root variable that ends in a slash.
  expect(dependencies("scripts/catalog.test.ts")).toEqual(["data/catalog/list.json"]);
  // A repository-root variable is not a dependency on every root file.
  expect(dependencies("test/e2e/root-only.browser.e2e.ts")).toEqual([]);
});

test("a test that reads a whole module depends on every file of its folder", () => {
  expect(dependencies("scripts/module.test.ts")).toEqual([
    "apps/web/src/routes/chat.ts",
    "apps/web/src/routes/chat/list.ts",
    "apps/web/src/routes/chat/parts/row.ts",
  ]);
  expect(dependencies("scripts/entry-only.test.ts")).toEqual(["apps/web/src/routes/chat.ts"]);
});

test("paths only a comment names are not dependencies", () => {
  expect(dependencies("scripts/commented.test.ts")).toEqual([]);
});

test("an import closure follows imports, not a package barrel or names by path", () => {
  // The test imports the barrel and, through it, the defining module.
  expect([...importClosure(graph, ["packages/lib/test/prompt.test.ts"])].sort()).toEqual([
    "packages/lib/src/prompt.ts",
    "packages/lib/src/text.ts",
    "packages/lib/test/prompt.test.ts",
  ]);
  // A directory root stands for every file below it, barrel included.
  expect(importClosure(graph, ["packages/lib/src/"]).has("packages/lib/src/m3.ts")).toBe(true);
  // A config read by path is a dependency, not part of what the test imports.
  expect([...importClosure(graph, ["apps/web/src/config.test.ts"])]).toEqual([
    "apps/web/src/config.test.ts",
  ]);
});

test("comments are stripped before scanning for paths", () => {
  expect(withoutComments('a // x\n/* y */ "// z" `${b}/d`; /\\/\\//.test(e) / f // g')).toBe(
    'a  \n  "// z" `${b}/d`; /\\/\\//.test(e) / f  ',
  );
});

test("distance prefers a specific path over one through a barrel, and tests are leaves", () => {
  const distance = changeDistances(graph, ["packages/lib/src/text.ts"]);
  const specific = distance.get("packages/lib/test/prompt.test.ts")!;
  const barrel = distance.get("packages/lib/test/everything.test.ts")!;
  expect(specific).toBeLessThan(barrel);
  expect(distance.has("packages/lib/test/leaf.test.ts")).toBe(false);
  expect(
    changeDistances(graph, ["apps/web/vite.config.ts"]).get("test/e2e/build.browser.e2e.ts"),
  ).toBe(1);
  // A test naming another test does not inherit that test's dependencies.
  const leaf = changeDistances(graph, ["packages/lib/src/leaf.ts"]);
  expect(leaf.get("packages/lib/test/leaf.test.ts")).toBe(1);
  expect(leaf.has("test/e2e/names-test.e2e.ts")).toBe(false);
});

test("the repository graph links the tests that escaped PR CI to what they read", () => {
  const repository = createFileDependencyGraph();
  const fromConfig = changeDistances(repository, ["apps/web/vite.config.ts"]);
  for (const path of [
    "apps/web/src/vite-contract-runtime-boundary.test.ts",
    "apps/web/src/vite-management-boundary.test.ts",
    "test/e2e/session-lazy-panels.browser.e2e.ts",
  ])
    expect(fromConfig.get(path)).toBe(1);
}, 60_000);
