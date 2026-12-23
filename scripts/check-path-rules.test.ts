import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { ENTRY_ONLY, namedPaths, pathRuleFindings } from "./check-path-rules";
import { trackedRepositoryFiles } from "./ci/test-dependency-graph";

const workflow = ".github/workflows/ci.yml";

function findings(rules: Record<string, string>, sources: string[]) {
  return pathRuleFindings([...Object.keys(rules), ...sources], (path) => rules[path]!).map(
    ({ path, problem }) => `${path} ${problem}`,
  );
}

test("the repository's rules name existing sources and cover their folders", () => {
  const files = trackedRepositoryFiles();
  expect(pathRuleFindings(files, (path) => readFileSync(path, "utf8"))).toEqual([]);
  for (const path of Object.keys(ENTRY_ONLY)) expect(files).toContain(path);
});

test("a rule for a file that became an entry beside a folder must name the folder", () => {
  const sources = ["packages/sdk/src/client.ts", "packages/sdk/src/client/files.ts"];
  const entry = [
    "packages/sdk/src/client.ts is the entry of packages/sdk/src/client/, which no rule names",
  ];
  expect(findings({ [workflow]: '- "packages/sdk/src/client.ts"' }, sources)).toEqual(entry);
  expect(
    findings(
      { [workflow]: '- "packages/sdk/src/client.ts"\n- "packages/sdk/src/client/**"' },
      sources,
    ),
  ).toEqual([]);
  const inPlan = (areas: string) =>
    findings({ "scripts/ci/pr-fast-plan.ts": `const areas = [${areas}];` }, sources);
  expect(inPlan('"packages/sdk/src/client.ts"')).toEqual(entry);
  expect(inPlan('"packages/sdk/src/client.ts", "packages/sdk/src/client/"')).toEqual([]);
});

test("regular expressions are read with their groups and escapes", () => {
  const sources = [
    "packages/db/src/a.ts",
    "packages/sdk/src/client.ts",
    "packages/sdk/src/client/files.ts",
    "packages/sdk/src/other.ts",
  ];
  const rule = (pattern: string) => findings({ [workflow]: `jq 'test("^(${pattern})")'` }, sources);
  expect(rule("packages/db/src/a\\\\.ts$|packages/sdk/src/(other|client)\\\\.ts$")).toEqual([
    "packages/sdk/src/client.ts is the entry of packages/sdk/src/client/, which no rule names",
  ]);
  expect(rule("packages/sdk/src/(other|client)(/.*)?\\\\.ts$")).toEqual([]);
  // Covers the folder also once the entry itself has moved into it.
  sources.shift();
  sources.push("packages/db/src/a/index.ts");
  expect(rule("packages/db/src/a(/.*)?\\\\.ts$")).toEqual([]);
  expect(rule("packages/(db|sdk)/|packages/sdk/src/gone\\\\.ts$")).toEqual([
    "packages/sdk/src/gone.ts no longer exists",
  ]);
});

test("comments, build output and paths relative to a package are not rules", () => {
  expect(namedPaths(workflow, "# see packages/sdk/src/old.ts\n- run: x")).toEqual([]);
  expect(namedPaths("scripts/ci/x.ts", "// packages/sdk/src/old.ts\n")).toEqual([]);
  expect(
    findings(
      { [workflow]: "run: bun packages/browserd/dist/main.ts examples/x/test-tools.js" },
      [],
    ),
  ).toEqual([]);
});
