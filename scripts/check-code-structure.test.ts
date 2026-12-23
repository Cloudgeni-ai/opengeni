import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Baseline,
  compare,
  cyclicModules,
  duplicateFunctions,
  helperNames,
  isHandWrittenSource,
  longFiles,
  MAX_LINES,
  measure,
  parseBaseline,
  readTree,
  serializeBaseline,
  sharedHelpers,
  shrink,
  type SourceTree,
  unusedExports,
} from "./check-code-structure";

const files = (entries: Record<string, string>) => new Map(Object.entries(entries));
const tree = (sources: Record<string, string>, rest: Partial<SourceTree> = {}): SourceTree => ({
  sources: files(sources),
  otherSources: new Map(),
  others: [],
  published: new Map(),
  ...rest,
});
const baseline = (value: Partial<Baseline> = {}): Baseline => ({
  longFiles: {},
  cyclicModules: [],
  duplicateFunctions: {},
  helperNames: {},
  unusedExports: [],
  ...value,
});

test("the repository matches code-structure-baseline.json", () => {
  const root = join(import.meta.dir, "..");
  const allowed = parseBaseline(
    readFileSync(join(import.meta.dir, "code-structure-baseline.json"), "utf8"),
  );
  expect(compare(measure(readTree(root)), allowed)).toEqual({ worse: [], stale: [] });
}, 60_000);

test("tests, generated and vendored files are not hand-written source", () => {
  for (const path of ["packages/db/src/index.ts", "agent/crates/a/src/lib.rs", "scripts/a.mjs"])
    expect(isHandWrittenSource(path)).toBe(true);
  for (const path of [
    "packages/db/test/a.ts",
    "packages/db/src/a.test.ts",
    "packages/sdk/src/a.gen.ts",
    "packages/agent-proto/src/gen/a.ts",
    "agent/vendor/a/src/lib.rs",
    "agent/crates/a/src/tests.rs",
    "packages/sdk/src/a.d.ts",
    "docs/a.ts",
  ])
    expect(isHandWrittenSource(path)).toBe(false);
});

test("a file is long above the limit, not at it", () => {
  const lines = (count: number) => "x;\n".repeat(count);
  expect(longFiles(files({ "a.ts": lines(MAX_LINES), "b.ts": lines(MAX_LINES + 1) }))).toEqual({
    "b.ts": MAX_LINES + 1,
  });
});

test("a cycle through several modules names each of them", () => {
  const sources = files({
    "p/a.ts": 'import { b } from "./b";\nexport const a = b;\n',
    "p/b.ts": 'export { c as b } from "./sub";\n',
    "p/sub/index.ts": 'import { a } from "../a.js";\nexport const c = () => a;\n',
    "p/outside.ts": 'import { a } from "./a";\nconsole.log(a);\n',
  });
  expect(cyclicModules(sources)).toEqual(["p/a.ts", "p/b.ts", "p/sub/index.ts"]);
});

test("type-only and dynamic imports make no cycle", () => {
  const sources = files({
    "p/a.ts": 'import type { B } from "./b";\nexport type A = B;\nexport const a = 1;\n',
    "p/b.ts": 'import { a } from "./a";\nexport type B = typeof a;\n',
    "p/c.ts": 'export const c = () => import("./d");\n',
    "p/d.ts": 'import { c } from "./c";\nexport const d = c;\n',
  });
  expect(cyclicModules(sources)).toEqual([]);
});

test("the apps' @/ alias counts like a relative import", () => {
  const sources = files({
    "apps/web/src/lib/a.ts": 'import { b } from "@/lib/b";\nexport const a = b;\n',
    "apps/web/src/lib/b.ts": 'import { a } from "./a";\nexport const b = () => a;\n',
  });
  expect(cyclicModules(sources)).toEqual(["apps/web/src/lib/a.ts", "apps/web/src/lib/b.ts"]);
});

test("copies count whatever their comments, export or layout; short and different ones don't", () => {
  const body = "function record(value: unknown) {\n  return typeof value === 'object' && !!value";
  const sources = files({
    "a.ts": `export ${body} ? value : null;\n}\n`,
    "b.ts": `/** Doc. */\n${body}\n    ? value\n    : null;\n}\n`,
    "c.ts": `${body} ? value : undefined;\n}\n`,
    "d.ts": "function one() {\n  return 1;\n}\n",
    "e.ts": "function one() {\n  return 1;\n}\n",
  });
  expect(duplicateFunctions(sources)).toEqual({ record: ["a.ts", "b.ts"] });
});

test("a second function with a shared helper's name is found and sent to the helper's home", () => {
  const home = "packages/contracts/src/values.ts";
  const helper = (value: string) =>
    `export function isRecord(value: unknown) {\n  return ${value} && !Array.isArray(value);\n}\n`;
  const sources = files({
    [home]: helper('typeof value === "object"'),
    "packages/a/src/copy.ts": helper('typeof value === "object"'),
    "packages/b/src/other.ts": helper("value !== null"),
    "packages/c/src/arrow.ts": "const isRecord = (value: unknown) => !!value;\n",
    "packages/d/src/inner.ts": "class A {\n  isRecord() {}\n}\nconst isRecordable = () => 1;\n",
    "examples/e/src/a.ts": "function isRecord() {}\n",
  });
  const now = baseline({
    duplicateFunctions: duplicateFunctions(sources),
    helperNames: helperNames(sources),
  });
  expect(now.helperNames).toEqual({
    isRecord: ["packages/a/src/copy.ts", "packages/b/src/other.ts", "packages/c/src/arrow.ts"],
  });
  const { worse } = compare(now, baseline(), sharedHelpers(sources));
  expect(
    worse.map((line) =>
      line
        .split(/: |, or/)
        .slice(0, 2)
        .join(": "),
    ),
  ).toEqual([
    `packages/a/src/copy.ts repeats isRecord(): import it from ${home}`,
    `packages/b/src/other.ts declares its own isRecord(), and ${home} has one: import the shared one`,
    `packages/c/src/arrow.ts declares its own isRecord(), and ${home} has one: import the shared one`,
  ]);
  const known = baseline({ duplicateFunctions: {}, helperNames: now.helperNames });
  expect(compare({ ...now, duplicateFunctions: {} }, known, sharedHelpers(sources)).worse).toEqual(
    [],
  );
});

describe("unused exports", () => {
  const one = { "packages/x/src/a.ts": "export function lonely() {\n  return 1;\n}\n" };

  test("a name nothing else mentions is unused, also when an index passes it on", () => {
    expect(unusedExports(tree(one))).toEqual(["packages/x/src/a.ts: lonely"]);
    const index = { "packages/x/src/index.ts": 'export { lonely } from "./a";\n' };
    expect(unusedExports(tree({ ...one, ...index }))).toEqual(["packages/x/src/a.ts: lonely"]);
  });

  test("a test, a script, a rename or a publishing package makes it used", () => {
    expect(unusedExports(tree(one, { others: ["lonely();"] }))).toEqual([]);
    const renamed = { "packages/x/src/b.ts": 'export { lonely as named } from "./a";\n' };
    expect(unusedExports(tree({ ...one, ...renamed }))).toEqual([]);
    const published = new Map([["packages/x", new Set(["lonely"])]]);
    expect(unusedExports(tree(one, { published }))).toEqual([]);
  });

  test("a name marked deprecated is kept on purpose, but the next one isn't", () => {
    const kept = "/** @deprecated Use `named`. */\nexport const old = 1;\n";
    expect(unusedExports(tree({ "packages/x/src/a.ts": kept }))).toEqual([]);
    const next = { "packages/x/src/a.ts": `${kept}\nexport const lonely = 2;\n` };
    expect(unusedExports(tree(next))).toEqual(["packages/x/src/a.ts: lonely"]);
  });

  test("types don't count, nor does what Expo Router reads by name", () => {
    const sources = {
      "packages/x/src/a.ts": "export type Props = { a: 1 };\nexport interface Other {}\n",
      "apps/mobile/app/_layout.tsx": "export const unstable_settings = {};\n",
    };
    expect(unusedExports(tree(sources))).toEqual([]);
  });
});

test("the stored baseline keeps one line per entry and reads back the same", () => {
  const value = baseline({
    longFiles: { "a.ts": 2_100 },
    duplicateFunctions: { f: ["a.ts", "b.ts"] },
    helperNames: { g: ["c.ts"] },
    unusedExports: ["a.ts: x", "a.ts: y", "b.ts: z"],
  });
  const text = serializeBaseline(value);
  expect(text).toContain('    "f": "a.ts b.ts"\n');
  expect(text).toContain('    "a.ts": "x y",\n    "b.ts": "z"\n');
  expect(parseBaseline(text)).toEqual(value);
});

test("anything beyond the baseline is worse, anything it lists for nothing is stale", () => {
  const now = baseline({
    longFiles: { "a.ts": 2_500, "b.ts": 2_100 },
    cyclicModules: ["c.ts"],
    duplicateFunctions: { f: ["a.ts", "b.ts"] },
  });
  const allowed = baseline({
    longFiles: { "a.ts": 2_400, "gone.ts": 3_000 },
    cyclicModules: ["d.ts"],
    duplicateFunctions: { f: ["a.ts", "z.ts"] },
    unusedExports: ["a.ts: x"],
  });
  const { worse, stale } = compare(now, allowed);
  expect(worse.map((line) => line.split(":")[0])).toEqual([
    "a.ts has 2500 lines, 2400 allowed",
    "b.ts has 2100 lines, 2000 allowed",
    "c.ts imports itself through other modules",
    "b.ts repeats f() from a.ts",
  ]);
  expect(stale).toEqual([
    "longFiles: gone.ts",
    "cyclicModules: d.ts",
    "unusedExports: a.ts: x",
    "duplicateFunctions: f in z.ts",
  ]);
});

test("updating removes entries and lowers limits, and never adds or raises one", () => {
  const now = baseline({
    longFiles: { "a.ts": 2_100, "b.ts": 2_900, "new.ts": 2_050 },
    cyclicModules: ["c.ts", "new.ts"],
    duplicateFunctions: { f: ["a.ts", "new.ts"], g: ["a.ts", "b.ts"] },
  });
  const allowed = baseline({
    longFiles: { "a.ts": 2_400, "b.ts": 2_500, "gone.ts": 3_000 },
    cyclicModules: ["c.ts", "d.ts"],
    duplicateFunctions: { f: ["a.ts", "z.ts"] },
  });
  expect(shrink(now, allowed)).toEqual(
    baseline({
      longFiles: { "a.ts": 2_100, "b.ts": 2_500 },
      cyclicModules: ["c.ts"],
      duplicateFunctions: { f: ["a.ts"] },
    }),
  );
});
