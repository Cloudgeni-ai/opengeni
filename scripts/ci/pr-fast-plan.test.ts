import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mutations as failoverMutations } from "../subscription-failover-mutations";
import { servingPolicyMutations } from "../subscription-serving-policy-mutations";
import {
  E2E_SHARD_DEADLINE_SECONDS,
  PR_E2E_BUDGET_SECONDS,
  PR_E2E_DIRECT_BUDGET_SECONDS,
  PR_E2E_SHARD_CAP,
  PR_E2E_SHARD_TARGET_SECONDS,
  PR_INVENTORY_TESTS,
  PR_SOURCE_TREE_TESTS,
  PR_LANE_DEFINITIONS,
  PR_PATCH_SHARDS,
  PR_AUTHORED_UNIT_CAP,
  PR_AUTHORED_UNIT_SECONDS,
  PR_CLOSURE_SUITE_DISTANCE,
  PR_DIRECT_TEST_FAN_IN,
  PR_DIRECT_UNIT_CAP,
  PR_DIRECT_UNIT_SECONDS,
  PR_SHARED_SHARD_CAP,
  PR_SHARED_SHARD_SECONDS,
  PR_SHARED_TEST_FAN_IN,
  PR_UNIT_FILE_CAP,
  PR_UNIT_MENTION_CAP,
  PR_UNIT_SAMPLE_SECONDS,
  PR_UNIT_SECONDS,
  PR_UNIT_PROCESS_POOL,
  browserLaneMatrix,
  changedTestDependents,
  changedTestFanIn,
  changedManifestWorkspaces,
  closureSuiteTests,
  deferredAuthoredUnitWarning,
  deferredAuthoredWarning,
  estimatedUnitSeconds,
  isHarnessFile,
  isWorkspaceTestSupport,
  manifestReachRoots,
  medianUnitMilliseconds,
  prSelectionSignals,
  reactCleanUnitFiles,
  reactTestReachesChange,
  repositoryHelperImports,
  selectPrBrowserE2e,
  selectPrFastPlan as selectPlan,
  selectPrSharedTests,
  shardMatrix,
  unitSecondsWithProfile,
  type PrBrowserE2eContext,
  type PrSelectionSignals,
} from "./pr-fast-plan";
import { BROWSER_ACCEPTANCE_TESTS, createImpactPlan } from "./impact";
import { createFileDependencyGraph } from "./test-dependency-graph";
import { createWorkspaceGraph } from "./workspace";
import { reactCleanTestPlan } from "../test-react-clean";

const plan = {
  schemaVersion: 1 as const,
  mode: "focused" as const,
  reasons: [],
  changedFiles: ["packages/a/src/index.ts"],
  unitTests: [
    "packages/a/test/one.test.ts",
    "packages/ab/test/two.test.ts",
    "packages/b/test/three.test.ts",
  ],
  typecheckProjects: ["packages/a", "packages/b"],
  head: "exact-head",
};
const dirs = ["packages/a", "packages/ab", "packages/b"];
const sourceTreeTests = new Set(PR_SOURCE_TREE_TESTS.map(({ test: path }) => path));
/** The selection without the tests that every source change runs; they have their own test. */
const selectPrFastPlan = <Plan extends Parameters<typeof selectPlan>[0]>(
  input: Plan,
  directories: readonly string[],
  exists: (path: string) => boolean = existsSync,
  ...rest: Parameters<typeof selectPlan> extends [unknown, unknown, unknown?, ...infer Rest]
    ? Rest
    : never
) => selectPlan(input, directories, (path) => exists(path) && !sourceTreeTests.has(path), ...rest);
test("only directly touched package units are selected; affected types and identity remain", () => {
  const selected = selectPrFastPlan(plan, dirs);
  expect(selected.unitTests).toEqual(["packages/a/test/one.test.ts"]);
  expect(selected.typecheckProjects).toEqual(plan.typecheckProjects);
  expect(selected.head).toBe(plan.head);
  expect(plan.unitTests).toHaveLength(3);
});
test("broad impact still runs the PR's own tests and a sample of the touched packages", () => {
  const selected = selectPrFastPlan(
    {
      ...plan,
      mode: "full",
      changedFiles: ["package.json", "packages/b/test/three.test.ts", "packages/a/src/x.ts"],
    },
    dirs,
  );
  expect(selected.unitTests).toEqual([
    "packages/b/test/three.test.ts",
    "packages/a/test/one.test.ts",
  ]);
  expect(selected.prAdmissionUnits).toMatchObject({
    reason: "all-related-units",
    authoredCount: 1,
    originalCount: 3,
    deferredCount: 1,
  });
});
test("the PR's own tests run beyond the cap; the sample is capped and deterministic", () => {
  const tests = Array.from(
    { length: 80 },
    (_, i) => `packages/a/test/${String(i).padStart(3, "0")}.test.ts`,
  );
  const input = { ...plan, changedFiles: ["packages/a/src/x.ts", tests[79]!], unitTests: tests };
  const selected = selectPrFastPlan(input, dirs);
  expect(selected.unitTests).toHaveLength(PR_UNIT_FILE_CAP + 1);
  expect(selected.unitTests[0]).toBe(tests[79]);
  expect(selected.unitTests).toEqual(
    selectPrFastPlan({ ...input, unitTests: [...tests].reverse() }, dirs).unitTests,
  );
  expect(selected.prAdmissionUnits).toMatchObject({
    reason: "ranked-sample-cap",
    deferredCount: 39,
  });
  const many = Array.from(
    { length: PR_AUTHORED_UNIT_CAP + 2 },
    (_, i) => `packages/a/test/m${i}.test.ts`,
  );
  const renamed = selectPrFastPlan(
    { ...plan, mode: "full", changedFiles: many, unitTests: many },
    dirs,
  );
  expect(renamed.prAdmissionUnits.authoredCount).toBe(PR_AUTHORED_UNIT_CAP);
  // Past the count cap the rest run in the shared-module shards, not Batch.
  expect(renamed.prAdmissionUnits.authoredOverflow).toHaveLength(2);
  const overflowShared = selectPrSharedTests(
    { mode: "full", unitTests: many, changedFiles: [] },
    renamed.unitTests,
    undefined,
    undefined,
    renamed.prAdmissionUnits.authoredOverflow,
  );
  expect(overflowShared.unitTests).toEqual(renamed.prAdmissionUnits.authoredOverflow);
  expect(overflowShared.summary.authoredDeferred).toEqual([]);
  expect(deferredAuthoredUnitWarning(["packages/a/test/x.test.ts"])).toStartWith(
    "::warning title=Authored unit tests deferred to Batch::1 changed unit test file(s)",
  );
  expect(deferredAuthoredUnitWarning([])).toBeNull();
});
test("a few slow authored unit files overflow from the fast checks to the shared-module shards", () => {
  // PR #8574: its own PostgreSQL orchestrator suites took about four times
  // their fixed per-file guess, and 72 of them took the fast checks to
  // 14m54s of a 15-minute timeout. A file counts for its time, not its number.
  const quick = Array.from({ length: 10 }, (_, i) => `packages/a/test/quick${i}.test.ts`);
  const slow = ["a", "b", "c", "d"].map((name) => `packages/a/test/slow-${name}-postgres.test.ts`);
  const seconds = (path: string) => (path.includes("/slow-") ? 100 : 1);
  const unitTests = [...quick, ...slow];
  const selected = selectPrFastPlan(
    { ...plan, changedFiles: unitTests, unitTests },
    dirs,
    () => true,
    undefined,
    seconds,
  );
  // The quick ones first, then the slow ones while they fit the budget.
  expect(selected.unitTests).toEqual([...quick, slow[0]!]);
  expect(selected.prAdmissionUnits.authoredOverflow).toEqual(slow.slice(1));
  const shared = selectPrSharedTests(
    { mode: "focused", unitTests, changedFiles: [] },
    selected.unitTests,
    undefined,
    seconds,
    selected.prAdmissionUnits.authoredOverflow,
  );
  expect(shared.unitTests).toEqual(slow.slice(1));
  expect(shared.matrix).toEqual(shardMatrix(Math.ceil((3 * 100) / PR_SHARED_SHARD_SECONDS)));
  expect(shared.summary).toMatchObject({ authoredCount: 3, authoredDeferred: [] });
});
test("authored unit files stay within the seconds budget; past the shards they are deferred with a warning", () => {
  const tests = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => `packages/a/test/${prefix}${i}.test.ts`);
  const slow = tests("slow", 3);
  const module = tests("module", 2);
  const unitTests = [...slow, ...module];
  const huge = PR_SHARED_SHARD_CAP * PR_SHARED_SHARD_SECONDS * 0.6;
  const seconds = (path: string) => (path.includes("/slow") ? huge : 1);
  const selected = selectPrFastPlan(
    { ...plan, mode: "full", changedFiles: ["packages/a/src/x.ts", ...slow], unitTests },
    dirs,
    () => true,
    undefined,
    seconds,
  );
  // None fits the fast checks' budget.
  expect(huge).toBeGreaterThan(PR_AUTHORED_UNIT_SECONDS);
  expect(selected.prAdmissionUnits).toMatchObject({
    authoredCount: 0,
    authoredSeconds: 0,
    authoredBudgetSeconds: PR_AUTHORED_UNIT_SECONDS,
    authoredOverflow: slow,
  });
  for (const path of slow) expect(selected.unitTests).not.toContain(path);
  const shared = selectPrSharedTests(
    { mode: "full", unitTests, changedFiles: [] },
    selected.unitTests,
    { directTestDependents: new Map([["packages/a/src/x.ts", module]]) },
    seconds,
    selected.prAdmissionUnits.authoredOverflow,
  );
  // The PR's own files go ahead of the shared module's tests.
  expect(shared.unitTests).toEqual([
    slow[0]!,
    ...module.filter((p) => !selected.unitTests.includes(p)),
  ]);
  expect(shared.summary.authoredDeferred).toEqual(slow.slice(1));
  expect(deferredAuthoredUnitWarning(shared.summary.authoredDeferred)).toContain(
    `${slow[1]}%0A${slow[2]}`,
  );
  // Every authored file runs somewhere on the PR or is named in the warning.
  expect(
    [...selected.unitTests, ...shared.unitTests, ...shared.summary.authoredDeferred].filter(
      (path) => slow.includes(path),
    ),
  ).toHaveLength(slow.length);
  // Cheap files fill the budget up to PR_AUTHORED_UNIT_SECONDS, never past it.
  const many = tests("many", 100);
  const budgeted = selectPrFastPlan(
    { ...plan, changedFiles: many, unitTests: many },
    dirs,
    () => true,
    undefined,
    () => PR_UNIT_SECONDS.alone,
  );
  expect(budgeted.prAdmissionUnits.authoredCount).toBe(
    Math.floor(PR_AUTHORED_UNIT_SECONDS / PR_UNIT_SECONDS.alone),
  );
  expect(budgeted.prAdmissionUnits.authoredSeconds).toBeLessThanOrEqual(PR_AUTHORED_UNIT_SECONDS);
  expect(
    budgeted.prAdmissionUnits.authoredCount + budgeted.prAdmissionUnits.authoredOverflow.length,
  ).toBe(many.length);
});
test("a measured unit time replaces the source estimate, at the fast job's pool for parallel files", () => {
  const sources = new Map([
    ["packages/a/test/slow-postgres.test.ts", "const db = await acquireSharedTestDatabase();"],
    ["packages/a/test/alone.test.ts", "// opengeni:test-saturates-cpu\ntest('x', f);"],
    ["packages/a/test/unmeasured.test.ts", "test('x', () => {});"],
  ]);
  const seconds = unitSecondsWithProfile(
    new Map([
      ["packages/a/test/slow-postgres.test.ts", 60_000],
      ["packages/a/test/alone.test.ts", 20_000],
    ]),
    (path) => sources.get(path) ?? null,
  );
  expect(seconds("packages/a/test/slow-postgres.test.ts")).toBe(60 / PR_UNIT_PROCESS_POOL);
  expect(seconds("packages/a/test/alone.test.ts")).toBe(20);
  expect(seconds("packages/a/test/unmeasured.test.ts")).toBe(PR_UNIT_SECONDS.ordinary);
  expect(seconds("packages/a/test/missing.test.ts")).toBe(PR_UNIT_SECONDS.ordinary);
  expect(
    unitSecondsWithProfile(
      null,
      (path) => sources.get(path) ?? null,
    )("packages/a/test/slow-postgres.test.ts"),
  ).toBe(PR_UNIT_SECONDS.postgres);
});
test("a PR's new unit file counts as its kind's measured median, not the fixed guess", () => {
  const sources = new Map([
    ["packages/a/test/old-a-postgres.test.ts", "test('x', f);"],
    ["packages/a/test/old-b-postgres.test.ts", "test('x', f);"],
    ["packages/a/test/old-c-postgres.test.ts", "test('x', f);"],
    ["packages/a/test/old-alone.test.ts", "// opengeni:test-saturates-cpu\ntest('x', f);"],
    ["packages/a/test/new-postgres.test.ts", "const db = await acquireSharedTestDatabase();"],
    ["packages/a/test/new-alone.test.ts", "// opengeni:test-saturates-cpu\ntest('x', f);"],
    ["packages/a/test/new-plain.test.ts", "test('x', () => {});"],
    ["packages/a/test/other-postgres.test.ts", "test('x', f);"],
  ]);
  const read = (path: string) => sources.get(path) ?? null;
  const profile = new Map([
    ["packages/a/test/old-a-postgres.test.ts", 12_000],
    ["packages/a/test/old-b-postgres.test.ts", 30_000],
    ["packages/a/test/old-c-postgres.test.ts", 20_000],
    ["packages/a/test/old-alone.test.ts", 16_000],
  ]);
  const medians = medianUnitMilliseconds(profile, read);
  expect(medians).toEqual({ postgres: 20_000, alone: 16_000 });
  const seconds = unitSecondsWithProfile(new Map(), read, {
    paths: new Set([
      "packages/a/test/new-postgres.test.ts",
      "packages/a/test/new-alone.test.ts",
      "packages/a/test/new-plain.test.ts",
    ]),
    medians,
  });
  // Ten seconds of a two-process pool, not the five-second guess.
  expect(seconds("packages/a/test/new-postgres.test.ts")).toBe(20 / PR_UNIT_PROCESS_POOL);
  expect(seconds("packages/a/test/new-alone.test.ts")).toBe(16);
  // A kind the profile has no file of keeps its guess.
  expect(seconds("packages/a/test/new-plain.test.ts")).toBe(PR_UNIT_SECONDS.ordinary);
  // A file the PR did not write keeps its source estimate.
  expect(seconds("packages/a/test/other-postgres.test.ts")).toBe(PR_UNIT_SECONDS.postgres);
});
test("the sample spends an estimated-seconds budget: equal ties go to a touched workspace, then the cheapest", () => {
  // A central module's change reaches tests in many workspaces equally.
  const unitTests = [
    "packages/a/test/zz-postgres.test.ts",
    "packages/a/test/zz-plain.test.ts",
    "packages/ab/test/aa-plain.test.ts",
    "packages/b/test/aa-alone.test.ts",
  ];
  const signals: PrSelectionSignals = { distance: () => 2, mention: () => 0 };
  const seconds = (path: string) =>
    path.includes("postgres")
      ? PR_UNIT_SECONDS.postgres
      : path.includes("alone")
        ? PR_UNIT_SECONDS.alone
        : PR_UNIT_SECONDS.ordinary;
  const selected = selectPrFastPlan(
    { ...plan, changedFiles: ["packages/a/src/db.ts"], unitTests },
    dirs,
    () => true,
    signals,
    seconds,
  );
  // Not path order: the touched workspace's tests first, cheapest first.
  expect(selected.unitTests).toEqual([
    "packages/a/test/zz-plain.test.ts",
    "packages/a/test/zz-postgres.test.ts",
    "packages/ab/test/aa-plain.test.ts",
    "packages/b/test/aa-alone.test.ts",
  ]);
  expect(selected.prAdmissionUnits).toMatchObject({
    sampleBudgetSeconds: PR_UNIT_SAMPLE_SECONDS.focused,
    estimatedSeconds: 15,
  });
  // A file over the remaining budget is skipped for cheaper ones, and a
  // broad-impact PR samples less.
  const many = Array.from({ length: 30 }, (_, i) => `packages/a/test/p${i}-postgres.test.ts`);
  const budgeted = selectPrFastPlan(
    {
      ...plan,
      mode: "full",
      changedFiles: ["packages/a/src/db.ts"],
      unitTests: [...many, "packages/a/test/zz-plain.test.ts"],
    },
    dirs,
    () => true,
    signals,
    seconds,
  );
  expect(budgeted.prAdmissionUnits).toMatchObject({
    sampleBudgetSeconds: PR_UNIT_SAMPLE_SECONDS.full,
    // The cheap file, then five 5 s files: a sixth would pass 30 s.
    sampledCount: 6,
    estimatedSeconds: 26,
    reason: "ranked-sample-cap",
  });
  expect(budgeted.unitTests[0]).toBe("packages/a/test/zz-plain.test.ts");
});
test("a changed module's own few tests run beyond the sample; a hub's stay with it", () => {
  // #8534: activity-services.ts, which three tests import, and the database
  // client, which thousands do, both changed. Its own test lost the sample.
  const hubTests = Array.from(
    { length: PR_DIRECT_TEST_FAN_IN + 1 },
    (_, i) => `packages/b/test/hub${i}.test.ts`,
  );
  const mixedUnits = Array.from(
    { length: PR_DIRECT_TEST_FAN_IN },
    (_, i) => `packages/b/test/mixed${i}.test.ts`,
  );
  const graph = {
    dependencies: new Map<string, ReadonlySet<string>>([
      ["packages/a/test/own.test.ts", new Set(["packages/a/src/leaf.ts", "packages/a/src/hub.ts"])],
      ["packages/a/test/changed.test.ts", new Set(["packages/a/src/leaf.ts"])],
      ...hubTests.map((path) => [path, new Set(["packages/a/src/hub.ts"])] as const),
      ...mixedUnits.map((path) => [path, new Set(["packages/a/src/mixed.ts"])] as const),
      // Other tiers and changed tests do not count against a module.
      ["packages/b/test/mixed.integration.ts", new Set(["packages/a/src/mixed.ts"])],
      ["test/e2e/mixed.e2e.ts", new Set(["packages/a/src/mixed.ts"])],
      ["packages/b/test/mixed-added.test.ts", new Set(["packages/a/src/mixed.ts"])],
      ["packages/b/src/user.ts", new Set(["packages/a/src/leaf.ts"])],
      ["packages/b/test/far.test.ts", new Set(["packages/b/src/user.ts"])],
    ]),
  };
  const changedFiles = [
    "packages/a/src/leaf.ts",
    "packages/a/src/hub.ts",
    "packages/a/src/mixed.ts",
    "packages/a/test/changed.test.ts",
    "packages/b/test/mixed-added.test.ts",
  ];
  const unitInventory = [...graph.dependencies.keys()].filter((path) => path.endsWith(".test.ts"));
  const dependents = changedTestDependents(graph, changedFiles, unitInventory);
  const fanIn = changedTestFanIn(graph, dependents);
  // Only unit test files count, not a source file or the PR's own tests.
  expect(fanIn("packages/a/test/own.test.ts")).toBe(1);
  expect(fanIn("packages/b/test/hub0.test.ts")).toBe(PR_DIRECT_TEST_FAN_IN + 2);
  expect(fanIn("packages/b/test/mixed0.test.ts")).toBe(PR_DIRECT_TEST_FAN_IN);
  expect(fanIn("packages/b/test/far.test.ts")).toBeUndefined();
  const unitTests = unitInventory.filter((path) => !path.includes("/mixed"));
  const selected = selectPrFastPlan(
    { ...plan, mode: "full", changedFiles, unitTests },
    dirs,
    () => true,
    // Every hub test outranks it and one fills the sample.
    {
      distance: (path) => (path.endsWith("own.test.ts") ? 9 : path.endsWith("far.test.ts") ? 2 : 1),
      mention: () => 0,
      directTestFanIn: fanIn,
    },
    () => PR_UNIT_SAMPLE_SECONDS.full,
  );
  expect(selected.unitTests.slice(0, 2)).toEqual([
    "packages/a/test/changed.test.ts",
    "packages/a/test/own.test.ts",
  ]);
  expect(selected.unitTests.filter((path) => path.includes("/hub"))).toHaveLength(1);
  expect(selected.prAdmissionUnits).toMatchObject({ directCount: 1, directDeferredCount: 0 });
  // The hub's other direct tests run in the shared-module job (#8591); its
  // direct tests outside Batch's impacted set (mixed) do not.
  const shared = selectPrSharedTests(
    { mode: "full", unitTests, changedFiles: [] },
    selected.unitTests,
    { directTestDependents: dependents },
    () => 1,
  );
  expect(shared.unitTests).toEqual(hubTests.filter((path) => !selected.unitTests.includes(path)));
  expect(shared.unitTests).toHaveLength(PR_DIRECT_TEST_FAN_IN);
  expect(shared.matrix).toEqual(shardMatrix(1));
  expect(shared.summary.deferred).toEqual([]);
  const signals = { directTestDependents: dependents };
  expect(
    selectPrSharedTests({ mode: "docs", unitTests, changedFiles: [] }, [], signals).unitTests,
  ).toEqual([]);
  expect(
    selectPrSharedTests({ mode: "full", unitTests, changedFiles: [] }, [], undefined),
  ).toMatchObject({
    unitTests: [],
    matrix: [],
  });
  // Without the signal the sample alone decides, as before.
  const sampleOnly = selectPrFastPlan(
    { ...plan, mode: "full", changedFiles, unitTests },
    dirs,
    () => true,
    { distance: (path) => (path.endsWith("own.test.ts") ? 9 : 1), mention: () => 0 },
    () => PR_UNIT_SAMPLE_SECONDS.full,
  );
  expect(sampleOnly.unitTests).not.toContain("packages/a/test/own.test.ts");
  // Past the file cap or the seconds budget the rest go to the sample.
  const many = Array.from(
    { length: PR_DIRECT_UNIT_CAP + 3 },
    (_, i) => `packages/a/test/own${String(i).padStart(2, "0")}.test.ts`,
  );
  const direct = (seconds: number) =>
    selectPrFastPlan(
      { ...plan, mode: "full", changedFiles, unitTests: many },
      dirs,
      () => true,
      { distance: () => 1, mention: () => 0, directTestFanIn: () => 1 },
      () => seconds,
    );
  const capped = direct(1);
  expect(capped.prAdmissionUnits).toMatchObject({
    directCount: PR_DIRECT_UNIT_CAP,
    directDeferredCount: 3,
  });
  expect(capped.unitTests.slice(0, PR_DIRECT_UNIT_CAP)).toEqual(many.slice(0, PR_DIRECT_UNIT_CAP));
  const slow = direct(PR_DIRECT_UNIT_SECONDS / 4);
  expect(slow.prAdmissionUnits).toMatchObject({
    directCount: 4,
    directDeferredCount: many.length - 4,
  });
});
test("shared-module tests leave mega-hubs to Batch and defer past the shard cap, least shared module first", () => {
  const tests = (area: string, count: number) =>
    Array.from(
      { length: count },
      (_, i) => `packages/${area}/test/t${String(i).padStart(3, "0")}.test.ts`,
    );
  const narrow = tests("narrow", 10);
  const wide = tests("wide", PR_SHARED_TEST_FAN_IN);
  const mega = tests("mega", PR_SHARED_TEST_FAN_IN + 1);
  const signals = {
    directTestDependents: new Map([
      ["packages/x/src/wide.ts", wide],
      ["packages/x/src/mega.ts", mega],
      ["packages/x/src/narrow.ts", narrow],
    ]),
  };
  const unitTests = [...narrow, ...wide, ...mega];
  const cheap = selectPrSharedTests(
    { mode: "full", unitTests, changedFiles: [] },
    [],
    signals,
    () => 1,
  );
  expect(cheap.unitTests).toEqual([...narrow, ...wide]);
  expect(cheap.summary.modules).toEqual([
    { path: "packages/x/src/narrow.ts", directTests: narrow.length },
    { path: "packages/x/src/wide.ts", directTests: wide.length },
  ]);
  expect(cheap.matrix).toEqual(
    shardMatrix(Math.ceil((narrow.length + wide.length) / PR_SHARED_SHARD_SECONDS)),
  );
  // Twenty slow files fill every shard: the narrow module's first.
  const slow = selectPrSharedTests(
    { mode: "full", unitTests, changedFiles: [] },
    [],
    signals,
    () => (PR_SHARED_SHARD_CAP * PR_SHARED_SHARD_SECONDS) / 20,
  );
  expect(slow.unitTests).toEqual([...narrow, ...wide.slice(0, 10)]);
  expect(slow.summary.deferred).toEqual(wide.slice(10));
  expect(slow.matrix).toEqual(shardMatrix(PR_SHARED_SHARD_CAP));
});
test("a dependency patch runs every unit test on the PR, in Batch's shards", () => {
  // #9399: a patch to the database driver broke packages/db/test/
  // session-human-input-secret.test.ts, which only the batch ran. No import
  // leads from patches/ to a test.
  const patch = "patches/drizzle-orm@0.45.2.patch";
  const impact = createImpactPlan([patch]);
  // Every unit test counts as impacted, so none is left out unseen.
  expect(impact.mode).toBe("full");
  expect(impact.unitTests).toContain("packages/db/test/session-human-input-secret.test.ts");
  const fast = selectPlan(impact, []);
  const patched = selectPrSharedTests(impact, fast.unitTests, undefined, () => 5);
  expect([...fast.unitTests, ...patched.unitTests].sort()).toEqual([...impact.unitTests].sort());
  expect(patched.matrix).toEqual(shardMatrix(PR_PATCH_SHARDS));
  expect(patched.summary).toMatchObject({ dependencyPatch: true, deferred: [] });
  // As many shards as Batch splits the same files into.
  expect(readFileSync(".github/workflows/ci.yml", "utf8")).toContain(
    `"$(jq '.unitTests | length' impact-plan.json)" ${PR_PATCH_SHARDS})"`,
  );
  // Any other full-impact change keeps the capped selection.
  const other = selectPrSharedTests(
    { ...impact, changedFiles: ["package.json", "docs/patches/note.md"] },
    fast.unitTests,
    undefined,
    () => 5,
  );
  expect(other).toMatchObject({ unitTests: [], matrix: [], summary: { dependencyPatch: false } });
});
test("a unit file's cost follows how the shard runner runs it", () => {
  expect(estimatedUnitSeconds("packages/a/test/x.test.ts", "test('x', () => {});")).toBe(
    PR_UNIT_SECONDS.ordinary,
  );
  expect(
    estimatedUnitSeconds(
      "packages/a/test/x.test.ts",
      "const db = await acquireSharedTestDatabase();",
    ),
  ).toBe(PR_UNIT_SECONDS.postgres);
  expect(estimatedUnitSeconds("packages/a/test/x-postgres.test.ts", "")).toBe(
    PR_UNIT_SECONDS.postgres,
  );
  expect(
    estimatedUnitSeconds("scripts/x.test.ts", "// opengeni:test-saturates-cpu\ntest('x', f);"),
  ).toBe(PR_UNIT_SECONDS.alone);
  expect(estimatedUnitSeconds("missing.test.ts", null)).toBe(PR_UNIT_SECONDS.ordinary);
});
test("docs and non-package paths select no units without treating missing tests as passed", () => {
  expect(selectPrFastPlan({ ...plan, mode: "docs" }, dirs).prAdmissionUnits.reason).toBe(
    "docs-no-admission-units",
  );
  expect(
    selectPrFastPlan({ ...plan, changedFiles: ["scripts/example.ts"] }, dirs).unitTests,
  ).toEqual([]);
  expect(
    selectPrFastPlan({ ...plan, changedFiles: ["scripts/example.ts"] }, dirs).prAdmissionUnits
      .reason,
  ).toBe("no-related-units");
  expect(() => selectPrFastPlan({ ...plan, mode: "invalid" } as never, dirs)).toThrow(
    "Invalid PR impact plan",
  );
});
test("the sample takes tests that mention the change, then the nearest by dependency, then the touched packages", () => {
  const unitTests = [
    "packages/a/test/direct.test.ts",
    "packages/b/test/far.test.ts",
    "packages/b/test/near.test.ts",
    "packages/b/test/mentions.test.ts",
    "packages/b/test/unrelated.test.ts",
  ];
  const distances: Record<string, number> = {
    "packages/b/test/far.test.ts": 9,
    "packages/b/test/near.test.ts": 1,
    "packages/b/test/mentions.test.ts": 12,
  };
  const signals: PrSelectionSignals = {
    distance: (path) => distances[path],
    mention: (path) => (path.endsWith("mentions.test.ts") ? 7 : 0),
  };
  const selected = selectPrFastPlan({ ...plan, unitTests }, dirs, () => true, signals);
  expect(selected.unitTests).toEqual([
    "packages/b/test/mentions.test.ts",
    "packages/b/test/near.test.ts",
    "packages/b/test/far.test.ts",
    "packages/a/test/direct.test.ts",
  ]);
  expect(selected.prAdmissionUnits).toMatchObject({
    signals: "dependency-graph-and-diff-mentions",
    mentionedCount: 1,
    relatedCount: 4,
  });
  // Mentions take at most half the sample; the rest go by distance.
  const mentioned = Array.from(
    { length: PR_UNIT_FILE_CAP },
    (_, i) => `packages/b/test/m${i}.test.ts`,
  );
  const many = selectPrFastPlan(
    { ...plan, unitTests: [...mentioned, "packages/b/test/near.test.ts"] },
    dirs,
    () => true,
    {
      distance: (path) => (path.endsWith("near.test.ts") ? 1 : 5),
      mention: (path) => (path.includes("/m") ? 1 : 0),
    },
  );
  expect(many.unitTests.slice(0, PR_UNIT_MENTION_CAP).every((path) => path.includes("/m"))).toBe(
    true,
  );
  expect(many.unitTests[PR_UNIT_MENTION_CAP]).toBe("packages/b/test/near.test.ts");
});
test("closure suites run when the change is in their dependency closure", () => {
  const suite = "packages/runtime/test/agent-instructions/legacy-prompt-lock.test.ts";
  const nested = "packages/runtime/test/agent-instructions/nested/other.test.ts";
  expect(
    closureSuiteTests([
      suite,
      nested,
      "apps/worker/test/prompt-tool-availability.test.ts",
      "packages/runtime/test/x.test.ts",
    ]),
  ).toEqual([suite, "apps/worker/test/prompt-tool-availability.test.ts"]);
  const input = { ...plan, changedFiles: ["packages/config/src/index.ts"], unitTests: [suite] };
  const reached = selectPrFastPlan(input, dirs, () => true, {
    distance: () => 3,
    mention: () => 0,
  });
  expect(reached.unitTests).toEqual([suite]);
  expect(reached.prAdmissionUnits.closureSuites).toEqual([suite]);
  // They run together once the nearest is close: a far lock still runs.
  const far = "apps/worker/test/prompt-tool-availability.test.ts";
  const together = selectPrFastPlan({ ...input, unitTests: [suite, far] }, dirs, () => true, {
    distance: (path) => (path === suite ? 1 : 12),
    mention: () => 0,
  });
  expect(together.prAdmissionUnits.closureSuites).toEqual([suite, far]);
  // A change that only reaches them far away (a doc a string names, a
  // package index) does not.
  const distant = selectPrFastPlan(input, dirs, () => true, {
    distance: () => PR_CLOSURE_SUITE_DISTANCE + 1,
    mention: () => 0,
  });
  expect(distant.prAdmissionUnits.closureSuites).toEqual([]);
  const unreached = selectPrFastPlan(input, dirs, () => true, {
    distance: () => undefined,
    mention: () => 0,
  });
  expect(unreached.unitTests).toEqual([]);
  // A prompt edit runs every lock, however far the graph puts them.
  const prompt = selectPrFastPlan({ ...input, unitTests: [suite, far] }, dirs, () => true, {
    distance: () => PR_CLOSURE_SUITE_DISTANCE + 3,
    mention: () => 0,
    promptChanged: true,
  });
  expect(prompt.prAdmissionUnits.closureSuites).toEqual([suite, far]);
  // Without a graph, a change in the prompt's source areas selects them.
  expect(selectPrFastPlan(input, dirs).unitTests).toEqual([suite]);
  expect(
    selectPrFastPlan({ ...input, changedFiles: ["apps/web/src/x.ts"] }, dirs, () => false)
      .unitTests,
  ).toEqual([]);
});

test("a release note does not hide units; a broad fence still samples them", () => {
  const paths = [".changeset/example.md", "packages/runtime/src/index.ts"];
  const promptLock = "packages/runtime/test/agent-instructions/legacy-prompt-lock.test.ts";
  const product = createImpactPlan(paths);
  // A changeset note no longer fences; the product change selects its own plan.
  expect(product.mode).toBe("focused");
  // A flat cost: this is about which tests, not about reading their sources.
  const select = (input: typeof product) =>
    selectPrFastPlan(input, ["packages/runtime"], existsSync, undefined, () => 1);
  const focused = select(product);
  const suites = closureSuiteTests(product.unitTests);
  expect(focused.unitTests).toHaveLength(suites.length + PR_UNIT_FILE_CAP);
  expect(focused.unitTests).toContain(promptLock);
  for (const fence of ["package.json", ".github/workflows/pr-ci.yml"]) {
    const broad = createImpactPlan([...paths, fence]);
    expect(broad.mode).toBe("full");
    const selected = select(broad);
    const units = selected.unitTests;
    expect(units).toContain(promptLock);
    if (fence.startsWith(".github/"))
      expect(units).toContain("scripts/workflow-execution-graph.test.ts");
    expect(selected.prAdmissionUnits.reason).toBe("ranked-sample-cap");
  }
});

test("the sample reads a test's cost only once it reaches that test's group", () => {
  const unitTests = Array.from({ length: 500 }, (_, i) => `packages/a/test/t${i}.test.ts`);
  const costed = new Set<string>();
  const selected = selectPrFastPlan(
    { ...plan, changedFiles: ["packages/a/src/x.ts"], unitTests },
    dirs,
    () => true,
    // Every test at its own distance, the last nearest.
    { distance: (path) => 1000 - Number(/t(\d+)\./.exec(path)![1]), mention: () => 0 },
    (path) => (costed.add(path), 1),
  );
  expect(selected.unitTests[0]).toBe("packages/a/test/t499.test.ts");
  expect(selected.unitTests).toHaveLength(PR_UNIT_FILE_CAP);
  // Only the tests the sample reached, not each of the 500 candidates.
  expect(costed.size).toBe(PR_UNIT_FILE_CAP);
});

test("inventory tests run whenever their area changes, beyond the cap and broad deferral", () => {
  for (const { test: path } of PR_INVENTORY_TESTS) expect(existsSync(path)).toBe(true);
  const tests = Array.from(
    { length: 80 },
    (_, i) => `apps/api/test/${String(i).padStart(3, "0")}.test.ts`,
  );
  const inventory = [...tests, ...PR_INVENTORY_TESTS.map(({ test: path }) => path)];
  const routes = selectPrFastPlan(
    { ...plan, changedFiles: ["apps/api/src/app.ts"], unitTests: inventory },
    ["apps/api", "packages/sdk", "scripts"],
  );
  expect(routes.unitTests[0]).toBe("apps/api/test/organization-mcp.test.ts");
  expect(routes.unitTests).toHaveLength(PR_UNIT_FILE_CAP + 1);
  expect(routes.prAdmissionUnits.inventoryTests).toEqual([
    "apps/api/test/organization-mcp.test.ts",
  ]);
  const surface = selectPrFastPlan(
    {
      ...plan,
      mode: "full",
      changedFiles: ["scripts/public-api/surface.gen.json"],
      unitTests: inventory,
    },
    dirs,
  );
  expect(surface.unitTests).toEqual([
    "apps/api/test/organization-mcp.test.ts",
    "packages/sdk/test/client-coverage.test.ts",
  ]);
  const migration = selectPrFastPlan(
    {
      ...plan,
      mode: "full",
      changedFiles: ["packages/db/drizzle/0999_x.sql"],
      unitTests: inventory,
    },
    dirs,
  );
  expect(migration.unitTests).toEqual([
    "scripts/check-migration-immutability.test.ts",
    "packages/db/test/perf-budgets-postgres.test.ts",
    "packages/db/test/read-only-subscription-admin-postgres.test.ts",
  ]);
  // A Dockerfile change with a workflow change (broad, deferred to Batch)
  // still runs the image contracts that parse the Dockerfiles.
  const image = selectPrFastPlan(
    {
      ...plan,
      mode: "full",
      changedFiles: ["docker/opengeni.Dockerfile", ".github/workflows/ci.yml"],
      unitTests: inventory,
    },
    dirs,
  );
  expect(image.unitTests).toContain("scripts/workload-image-frozen-install.test.ts");
  expect(image.unitTests).toContain("scripts/server-runtime-image.test.ts");
  expect(image.unitTests).toContain("scripts/image-layer-reuse-contract.test.ts");
  expect(
    image.unitTests.filter(
      (path) => path.startsWith("scripts/") && path !== "scripts/workflow-execution-graph.test.ts",
    ),
  ).toHaveLength(8);
  // Inventory tests need not be in the impact plan's list, only exist; docs
  // plans never run units.
  const web = selectPrFastPlan(
    { ...plan, changedFiles: ["apps/web/src/main.tsx"], unitTests: tests },
    dirs,
  );
  expect(web.unitTests).toEqual(["packages/sdk/test/browser-client-surface.test.ts"]);
  expect(web.prAdmissionUnits.deferredCount).toBe(tests.length);
  expect(
    selectPrFastPlan({ ...plan, changedFiles: ["apps/web/src/main.tsx"] }, dirs, () => false)
      .unitTests,
  ).toEqual([]);
  expect(
    selectPrFastPlan({ ...plan, mode: "docs", changedFiles: [".github/README.md"] }, dirs)
      .unitTests,
  ).toEqual([]);
});

test("tests that read the source tree run when a file they read changes", () => {
  for (const path of sourceTreeTests) expect(existsSync(path)).toBe(true);
  const pinned = (path: string) =>
    selectPlan({ ...plan, mode: "full", changedFiles: [path], unitTests: [] }, dirs).unitTests;
  // Each of these files once failed a batch on a test its PR hadn't run.
  expect(pinned("apps/worker/src/workflows/session.ts")).toContain(
    "apps/worker/test/orchestrator-session-workflow-pin.test.ts",
  );
  expect(pinned("apps/worker/src/workflows/activities.ts")).toContain(
    "apps/worker/test/orchestrator-session-workflow-pin.test.ts",
  );
  for (const path of [
    "packages/db/src/sessions/a-new-file.ts",
    "packages/runtime/src/sandbox/selfhosted/op-stream/a-new-file.ts",
  ])
    expect(pinned(path)).toContain("packages/observability/test/failure-diagnostic.test.ts");
  expect(pinned("packages/observability/src/runtime-source-files.ts")).toContain(
    "scripts/ci/reviewed-source-pins.test.ts",
  );
  expect(pinned("apps/api/src/sandbox/channel-a/a-new-file.ts")).toContain(
    "apps/api/test/channel-a-routes.test.ts",
  );
  expect(pinned("apps/web/src/a-new-file.tsx")).toContain(
    "apps/web/test/theme-class-guard.test.ts",
  );
  expect(pinned("packages/react/demo/a-new-file.tsx")).toContain(
    "test/realtime-public-ownership.test.ts",
  );
  for (const path of ["scripts/operator/a-new-file.ts", "packages/db/src/a-new-file.ts"])
    expect(pinned(path)).toContain("packages/db/test/session-event-writer-audit.test.ts");
  for (const { file, testFile } of [...failoverMutations, ...servingPolicyMutations])
    for (const path of [file, testFile])
      expect(pinned(path)).toContain("test/subscription-mutations.test.ts");
  expect(pinned("docs/a-new-file.md")).toEqual([]);
});

test("the production web bundle runs when the web app or its build inputs are affected", () => {
  const web = (input: { mode?: "focused" | "full" | "docs"; affectedPackages?: string[] }) =>
    selectPrFastPlan({ ...plan, ...input }, dirs).prWebBundle;
  expect(web({ affectedPackages: ["@opengeni/react", "opengeni-web"] })).toBe(true);
  expect(web({ affectedPackages: ["@opengeni/browser-extension"] })).toBe(true);
  expect(web({ affectedPackages: ["@opengeni/compute"] })).toBe(false);
  expect(web({ mode: "full", affectedPackages: [] })).toBe(true);
  expect(web({})).toBe(true);
  expect(web({ mode: "docs", affectedPackages: ["opengeni-web"] })).toBe(false);
  // The budget script itself is a web bundle input.
  expect(
    selectPrFastPlan(
      { ...plan, affectedPackages: [], changedFiles: ["scripts/web-bundle-budget.ts"] },
      dirs,
    ).prWebBundle,
  ).toBe(true);
  // The real graph: packages/react and packages/sdk reach the web app.
  for (const path of ["packages/react/src/index.ts", "packages/sdk/src/index.ts"]) {
    expect(selectPrFastPlan(createImpactPlan([path]), dirs).prWebBundle).toBe(true);
  }
});

test("duplicates count once and ordering uses code units", () => {
  const units = [
    "packages/a/test/z.test.ts",
    "packages/a/test/Z.test.ts",
    "packages/a/test/Z.test.ts",
  ];
  const selected = selectPrFastPlan({ ...plan, unitTests: units }, dirs);
  expect(selected.unitTests).toEqual(["packages/a/test/Z.test.ts", "packages/a/test/z.test.ts"]);
  expect(selected.prAdmissionUnits).toMatchObject({
    originalCount: 2,
    selectedCount: 2,
    deferredCount: 0,
  });
});

const lanePlan = {
  mode: "focused" as const,
  changedFiles: ["apps/web/src/app.tsx"],
  e2eTests: ["test/e2e/a.browser.e2e.ts", "test/e2e/b.browser.e2e.ts", "test/e2e/c.e2e.ts"],
  browserAcceptanceLanes: ["accounts", "interaction", "knowledge"] as (
    | "accounts"
    | "interaction"
    | "knowledge"
  )[],
};
const laneContext = (overrides: Partial<PrBrowserE2eContext> = {}): PrBrowserE2eContext => ({
  touchedWorkspaces: new Set(["opengeni-web"]),
  testWorkspaces: (path) =>
    path.includes("browser") ? ["opengeni-web", "@opengeni/testing"] : ["@opengeni/runtime"],
  testHelpers: (path) => (path.includes("/b.") ? ["test/e2e/fixtures/shared.ts"] : []),
  seconds: () => 30,
  laneTests: {
    accounts: ["test/e2e/accounts.e2e.ts"],
    interaction: ["test/e2e/queue.browser.e2e.ts"],
    knowledge: ["test/e2e/pins.browser.e2e.ts"],
    onboarding: [],
    workbench: [],
  },
  ...overrides,
});

test("PR E2E runs authored and directly affected impacted tests, never unimpacted ones", () => {
  const selected = selectPrBrowserE2e(lanePlan, laneContext());
  expect(selected.e2eTests).toEqual(["test/e2e/a.browser.e2e.ts", "test/e2e/b.browser.e2e.ts"]);
  expect(selected.e2eShards).toBe(1);
  expect(selected.summary).toMatchObject({ e2eImpactedCount: 3, e2eAuthored: 0, e2eDirect: 2 });
  // Docs plans list no E2E tests or lanes, so nothing runs.
  const docs = selectPrBrowserE2e(
    { ...lanePlan, mode: "docs", e2eTests: [], browserAcceptanceLanes: [] },
    laneContext(),
  );
  expect(docs).toMatchObject({ e2eTests: [], e2eShards: 0, browserAcceptanceLanes: [] });
  // A test outside the impact plan is never added, even when authored.
  const outside = selectPrBrowserE2e(
    { ...lanePlan, changedFiles: ["test/e2e/z.browser.e2e.ts"] },
    laneContext({ touchedWorkspaces: new Set() }),
  );
  expect(outside.e2eTests).toEqual([]);
});

test("a changed fixture selects its importers and their lanes, even behind a CI fence", () => {
  const context = laneContext({
    touchedWorkspaces: new Set(),
    testHelpers: (path) =>
      ["test/e2e/b.browser.e2e.ts", "test/e2e/pins.browser.e2e.ts"].includes(path)
        ? ["test/e2e/fixtures/shared.ts"]
        : [],
  });
  const selected = selectPrBrowserE2e(
    {
      ...lanePlan,
      mode: "full",
      changedFiles: [".github/workflows/ci.yml", "test/e2e/fixtures/shared.ts"],
    },
    context,
  );
  expect(selected.e2eTests).toEqual(["test/e2e/b.browser.e2e.ts"]);
  expect(selected.browserAcceptanceLanes).toEqual(["knowledge"]);
  expect(selected.summary.browserJobCount).toBe(1);
  // Only authored tests select browser lanes; a touched workspace alone does not.
  expect(selectPrBrowserE2e(lanePlan, laneContext()).browserAcceptanceLanes).toEqual([]);
  // A lane test that reads or imports a changed file (its harness config)
  // selects its lane; one reaching the change further away does not.
  const harness = (distance: number) =>
    selectPrBrowserE2e(
      { ...lanePlan, changedFiles: ["packages/react/test/harness.vite.config.ts"] },
      laneContext({
        signals: {
          distance: () => 1,
          mention: () => 0,
          harnessDistance: (path) =>
            path === "test/e2e/queue.browser.e2e.ts" ? distance : undefined,
        },
      }),
    ).browserAcceptanceLanes;
  expect(harness(1)).toEqual(["interaction"]);
  expect(harness(3)).toEqual([]);
  expect(isHarnessFile("packages/react/test/harness.vite.config.ts")).toBe(true);
  expect(isHarnessFile("apps/web/vite.config.ts")).toBe(false);
  expect(isHarnessFile("packages/testing/src/settings.ts")).toBe(false);
  // A lane Batch did not select is never run on the PR.
  expect(
    selectPrBrowserE2e(
      {
        ...lanePlan,
        browserAcceptanceLanes: ["accounts"],
        changedFiles: ["test/e2e/pins.browser.e2e.ts"],
      },
      context,
    ).browserAcceptanceLanes,
  ).toEqual([]);
});

test("with dependency and mention signals, the one-shard sample goes to the most related E2E tests", () => {
  const cheap = Array.from(
    { length: 30 },
    (_, i) => `test/e2e/d${String(i).padStart(2, "0")}.browser.e2e.ts`,
  );
  const manifest = "test/e2e/reads-build-manifest.browser.e2e.ts";
  const copy = "test/e2e/asserts-changed-copy.browser.e2e.ts";
  const unrelatedWorkspace = "test/e2e/other.e2e.ts";
  const farAway = "test/e2e/far-away.e2e.ts";
  const seconds = (path: string) => (path.startsWith("test/e2e/d") ? 12 : 90);
  const selected = selectPrBrowserE2e(
    {
      ...lanePlan,
      changedFiles: ["apps/web/vite.config.ts"],
      e2eTests: [...cheap, manifest, copy, unrelatedWorkspace, farAway],
    },
    laneContext({
      seconds,
      signals: {
        // The manifest reader is one step from the config; the cheap tests
        // reach it only through the app's sources.
        distance: (path) =>
          path === manifest || path === unrelatedWorkspace ? 1 : path === farAway ? 4 : 6,
        mention: (path) => (path === copy ? 9 : 0),
      },
    }),
  );
  // Cheapest-first would have spent the whole shard on the cheap tests.
  expect(selected.e2eTests).toContain(manifest);
  expect(selected.e2eTests).toContain(copy);
  // Outside the touched workspaces, a test that names or imports a changed
  // file is a candidate; one that only reaches it further away is not.
  expect(selected.e2eTests).toContain(unrelatedWorkspace);
  expect(selected.e2eTests).not.toContain(farAway);
  expect(selected.summary.e2eEstimatedSeconds).toBeLessThanOrEqual(PR_E2E_DIRECT_BUDGET_SECONDS);
  expect(selected.summary).toMatchObject({
    policy: "authored-plus-related-sample-v2",
    e2eMentioned: 1,
  });
});

test("authored tests take the budget first; the direct sample fills one shard, cheapest first", () => {
  const direct = Array.from(
    { length: 30 },
    (_, i) => `test/e2e/d${String(i).padStart(2, "0")}.browser.e2e.ts`,
  );
  const authored = ["test/e2e/heavy-a.browser.e2e.ts", "test/e2e/heavy-b.browser.e2e.ts"];
  const seconds = (path: string) =>
    path.includes("heavy") ? 600 : 20 + Number(/d(\d+)/.exec(path)?.[1] ?? 0);
  const directPlan = {
    ...lanePlan,
    changedFiles: ["apps/web/src/app.tsx", ...authored],
    e2eTests: [...direct, ...authored],
  };
  const selected = selectPrBrowserE2e(directPlan, laneContext({ seconds }));
  for (const path of authored) expect(selected.e2eTests).toContain(path);
  const sample = selected.e2eTests.filter((path) => !authored.includes(path));
  expect(sample).toEqual(direct.slice(0, sample.length));
  const sampleSeconds = sample.reduce((sum, path) => sum + seconds(path), 0);
  // The sample stops at its own budget or at what is left of the whole one.
  const sampleLimit = Math.min(
    PR_E2E_DIRECT_BUDGET_SECONDS,
    PR_E2E_BUDGET_SECONDS - authored.reduce((sum, path) => sum + seconds(path), 0),
  );
  expect(sampleSeconds).toBeLessThanOrEqual(sampleLimit);
  expect(sampleSeconds + seconds(direct[sample.length]!)).toBeGreaterThan(sampleLimit);
  expect(selected.summary.e2eDeferredDirectCount).toBe(direct.length - sample.length);
  expect(selected.e2eShards).toBe(
    Math.min(
      PR_E2E_SHARD_CAP,
      Math.ceil(selected.summary.e2eEstimatedSeconds / PR_E2E_SHARD_TARGET_SECONDS),
    ),
  );
  // Authored tests beyond the whole budget are deferred and named.
  const many = Array.from({ length: 5 }, (_, i) => `test/e2e/heavy-${i}.browser.e2e.ts`);
  const capped = selectPrBrowserE2e(
    { ...directPlan, changedFiles: many, e2eTests: many },
    laneContext({ seconds, touchedWorkspaces: new Set() }),
  );
  expect(capped.e2eTests).toHaveLength(Math.floor(PR_E2E_BUDGET_SECONDS / 600));
  expect(capped.summary.e2eDeferredAuthored).toHaveLength(5 - capped.e2eTests.length);
  expect(capped.e2eShards).toBeLessThanOrEqual(PR_E2E_SHARD_CAP);
  // The per-shard target keeps a deadline margin for estimate error, and the
  // deadline it is derived from is the one the shard job enforces.
  expect(PR_E2E_SHARD_TARGET_SECONDS * 2).toBeLessThanOrEqual(E2E_SHARD_DEADLINE_SECONDS);
  // Shards are added until the busiest one, packed as the shard job packs it,
  // fits the target: three 0.55-target files fit two shards on average but
  // not in any packing.
  const thirds = ["a", "b", "c"].map((name) => `test/e2e/third-${name}.browser.e2e.ts`);
  const fitted = selectPrBrowserE2e(
    { ...directPlan, changedFiles: thirds, e2eTests: thirds },
    laneContext({
      seconds: () => PR_E2E_SHARD_TARGET_SECONDS * 0.55,
      touchedWorkspaces: new Set(),
    }),
  );
  expect(Math.ceil(fitted.summary.e2eEstimatedSeconds / PR_E2E_SHARD_TARGET_SECONDS)).toBe(2);
  expect(fitted.e2eShards).toBe(3);
  // One file over the target cannot be split, so it adds no shard by itself.
  const single = selectPrBrowserE2e(
    { ...directPlan, changedFiles: [authored[0]!], e2eTests: [authored[0]!] },
    laneContext({ seconds, touchedWorkspaces: new Set() }),
  );
  expect(single.e2eShards).toBe(1);
  expect(PR_E2E_BUDGET_SECONDS).toBeLessThanOrEqual(PR_E2E_SHARD_CAP * PR_E2E_SHARD_TARGET_SECONDS);
  expect(
    require("node:fs").readFileSync(".github/workflows/ci-e2e-shards.yml", "utf8") as string,
  ).toContain(`--timeout-seconds ${E2E_SHARD_DEADLINE_SECONDS}`);
  // The selection does not depend on input order.
  expect(
    selectPrBrowserE2e(
      { ...directPlan, e2eTests: [...directPlan.e2eTests].reverse() },
      laneContext({ seconds }),
    ).e2eTests,
  ).toEqual(selected.e2eTests);
});

test("changing a lane's definition runs that lane on the PR", () => {
  const context = laneContext({ touchedWorkspaces: new Set() });
  const none = selectPrBrowserE2e({ ...lanePlan, changedFiles: ["docs/x.md"] }, context);
  expect(none).toMatchObject({ e2eTests: [], browserAcceptanceLanes: [] });
  const browser = selectPrBrowserE2e(
    { ...lanePlan, mode: "full", changedFiles: [".github/workflows/ci-browser-acceptance.yml"] },
    context,
  );
  expect(browser.browserAcceptanceLanes).toEqual(lanePlan.browserAcceptanceLanes);
  expect(browser.e2eTests).toEqual([]);
  const e2e = selectPrBrowserE2e(
    { ...lanePlan, mode: "full", changedFiles: ["scripts/ci/run-test-shard.ts"] },
    context,
  );
  expect(e2e.browserAcceptanceLanes).toEqual([]);
  expect(e2e.e2eTests).toEqual(lanePlan.e2eTests);
  const both = selectPrBrowserE2e(
    { ...lanePlan, mode: "full", changedFiles: [".github/actions/playwright-browsers/action.yml"] },
    context,
  );
  expect(both.summary.laneDefinitionsChanged).toEqual({ e2e: true, browser: true });
  for (const paths of Object.values(PR_LANE_DEFINITIONS))
    for (const path of paths) expect(existsSync(path)).toBe(true);
});

test("PR matrices match ci.yml's lane expansion and shard list", () => {
  expect(browserLaneMatrix(["accounts", "workbench"])).toEqual([
    { lane: "accounts", engine: "chromium" },
    { lane: "accounts", engine: "firefox" },
    { lane: "accounts", engine: "webkit" },
    { lane: "workbench", engine: "chromium" },
  ]);
  expect(shardMatrix(2)).toEqual([
    { index: 0, number: 1, total: 2 },
    { index: 1, number: 2, total: 2 },
  ]);
  const ci = require("node:fs").readFileSync(".github/workflows/ci.yml", "utf8") as string;
  expect(ci).toContain(
    `map(if . == "accounts" then [{lane:.,engine:"chromium"},{lane:.,engine:"firefox"},{lane:.,engine:"webkit"}] else [{lane:.,engine:"chromium"}] end)`,
  );
  expect(ci).toContain("'[range(0; $total) | {index: ., number: (. + 1), total: $total}]'");
});

test("helper imports follow relative repository files outside workspaces", () => {
  const graph = createWorkspaceGraph();
  const files: Record<string, string> = {
    "test/e2e/x.browser.e2e.ts": `import { a } from "./fixtures/a"; import "@opengeni/sdk"; import "../../apps/web/src/main";`,
    "test/e2e/fixtures/a.ts": `export { b } from "./b.ts"; export const a = 1;`,
    "test/e2e/fixtures/b.ts": `import "./a"; export const b = 2;`,
    "apps/web/src/main.ts": `import "../../../test/e2e/fixtures/c";`,
  };
  expect(
    repositoryHelperImports("test/e2e/x.browser.e2e.ts", graph, (path) => files[path] ?? null),
  ).toEqual(["test/e2e/fixtures/a.ts", "test/e2e/fixtures/b.ts"]);
  // Workspace test-support files count as helpers but are not followed.
  const workspaceFiles: Record<string, string> = {
    "test/e2e/y.browser.e2e.ts": `import "../../packages/react/test/sandbox-fixtures"; import "../../apps/web/src/main";`,
    "packages/react/test/sandbox-fixtures.ts": `import "./more-fixtures"; import "../src/index";`,
    "packages/react/test/more-fixtures.ts": `export const c = 3;`,
    "packages/react/src/index.ts": `export const d = 4;`,
    "apps/web/src/main.ts": `export const e = 5;`,
  };
  expect(
    repositoryHelperImports(
      "test/e2e/y.browser.e2e.ts",
      graph,
      (path) => workspaceFiles[path] ?? null,
    ),
  ).toEqual(["packages/react/test/sandbox-fixtures.ts"]);
  expect(isWorkspaceTestSupport("apps/web/test/session-fixture.ts")).toBe(true);
  expect(isWorkspaceTestSupport("packages/db/src/fixtures.ts")).toBe(true);
  expect(isWorkspaceTestSupport("apps/web/src/main.ts")).toBe(false);
  expect(isWorkspaceTestSupport("packages/sdk/src/attestation.ts")).toBe(false);
});

test("authored tests over the PR budget become one warning annotation", () => {
  expect(deferredAuthoredWarning([])).toBeNull();
  expect(deferredAuthoredWarning(["test/e2e/a.e2e.ts", "test/e2e/b.e2e.ts"])).toBe(
    "::warning title=Authored E2E tests deferred to Batch::2 changed or fixture-affected E2E test(s) exceed the PR budget and run only in Batch:%0Atest/e2e/a.e2e.ts%0Atest/e2e/b.e2e.ts",
  );
});

test("helper imports resolve for every curated browser acceptance test", () => {
  const graph = createWorkspaceGraph();
  // Every curated browser acceptance test resolves in the real repository.
  for (const testPath of Object.values(BROWSER_ACCEPTANCE_TESTS).flat()) {
    expect(existsSync(testPath)).toBe(true);
    for (const helper of repositoryHelperImports(testPath, graph))
      expect(existsSync(helper)).toBe(true);
  }
});

test("PR CI's React gate selection covers the files Batch's React gate runs", () => {
  // The same files, discovered the same way, as scripts/test-react-clean.ts runs.
  const gate = reactCleanTestPlan(process.cwd());
  const gateFiles = Object.values(gate)
    .flat()
    .flatMap((task) => task.files);
  expect([...reactCleanUnitFiles()].sort()).toEqual([...gateFiles].sort());
  expect(gateFiles.length).toBeGreaterThan(0);

  const reach = (reached: readonly string[]) => ({
    distance: (path: string) => (reached.includes(path) ? 3 : undefined),
  });
  const tests = ["packages/react/test/a.test.tsx", "packages/react/src/b.test.ts"];
  expect(reactTestReachesChange(tests, reach(["packages/react/src/b.test.ts"]))).toBe(true);
  expect(reactTestReachesChange(tests, reach(["packages/sdk/test/c.test.ts"]))).toBe(false);
  // A changed manifest reaches the tests that import its package's files.
  expect(
    reactTestReachesChange(tests, {
      distance: () => undefined,
      manifestDistance: (path) => (path === tests[0] ? 2 : undefined),
    }),
  ).toBe(true);
  // Without graph signals the impact plan alone decides.
  expect(reactTestReachesChange(tests, undefined)).toBe(false);
  const workspaces = {
    byDirectory: new Map([["packages/events", { name: "@opengeni/events" } as never]]),
  };
  expect(
    changedManifestWorkspaces(
      ["packages/events/package.json", "package.json", "packages/x/package.json", "a/b.ts"],
      workspaces,
    ),
  ).toEqual([{ dir: "packages/events", name: "@opengeni/events" }]);
  // A manifest change reaches its workspace's files and every source file
  // importing the package by name, even when the import no longer resolves
  // (the graph then holds no edge from the importer).
  const sources: Record<string, string> = {
    "packages/events/src/index.ts": "export const a = 1;",
    "packages/react/test/x.test.ts": 'import { a } from "@opengeni/events";',
    "packages/react/test/sub.test.ts": "import('@opengeni/events/coalesce');",
    "packages/react/test/other.test.ts": 'import { b } from "@opengeni/events-extra";',
    "packages/react/README.md": 'Uses "@opengeni/events".',
  };
  const files = new Set(Object.keys(sources));
  const graph = {
    files,
    dependencies: new Map(
      [...files].filter((path) => path.endsWith(".ts")).map((path) => [path, new Set<string>()]),
    ),
  };
  expect(
    manifestReachRoots(
      graph,
      [{ dir: "packages/events", name: "@opengeni/events" }],
      (path) => sources[path] ?? null,
    ).sort(),
  ).toEqual([
    "packages/events/src/index.ts",
    "packages/react/test/sub.test.ts",
    "packages/react/test/x.test.ts",
  ]);
  expect(manifestReachRoots(graph, [], (path) => sources[path] ?? null)).toEqual([]);
});

test("a React test importing an undeclared workspace package reaches its change", () => {
  // React tests import @opengeni/events, which @opengeni/react does not
  // declare, so the impact plan selects no React test for an events change;
  // Batch's React gate still runs them. Its source and its manifest (whose
  // exports decide what the import loads) both reach them.
  const context = { graph: createFileDependencyGraph(), workspaces: createWorkspaceGraph() };
  const signals = (changedFiles: string[]) => {
    const result = prSelectionSignals(
      { changedFiles, unitTests: [], e2eTests: [], base: null, head: null },
      "",
      context,
    );
    expect(result.warning).toBeUndefined();
    return result.signals;
  };
  const react = reactCleanUnitFiles();
  expect(react).toContain("packages/react/test/timeline-steer-handover-order.test.ts");
  expect(reactTestReachesChange(react, signals(["packages/events/src/coalesce.ts"]))).toBe(true);
  expect(reactTestReachesChange(react, signals(["packages/events/package.json"]))).toBe(true);
  expect(reactTestReachesChange(react, signals(["docs/main-ci.md"]))).toBe(false);
}, 60_000);
