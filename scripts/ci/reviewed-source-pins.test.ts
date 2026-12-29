import { expect, test } from "bun:test";
import { dirname } from "node:path";
import { DIAGNOSTIC_SOURCE_FILES } from "../../packages/observability/src/failure-diagnostic";
import { PR_SOURCE_TREE_TESTS } from "./pr-fast-plan";

const reader = "packages/observability/test/failure-diagnostic.test.ts";

// That test fails when a listed file moves or a listed folder gains a file, so
// PR CI must run it for both. A path reported here needs its folder added to
// the areas of `reader` in PR_SOURCE_TREE_TESTS (scripts/ci/pr-fast-plan.ts).
test("PR CI runs the reviewed source list test for every file it reads", () => {
  const areas = PR_SOURCE_TREE_TESTS.filter((pin) => pin.test === reader).flatMap(
    (pin) => pin.areas,
  );
  const reviewed = DIAGNOSTIC_SOURCE_FILES.filter((path) => !path.includes("/dist/"));
  expect(reviewed.length).toBeGreaterThan(0);
  const beside = reviewed.map((path) => `${dirname(path)}/a-new-file.ts`);
  const unpinned = [...new Set([...reviewed, ...beside])].filter(
    (path) => !areas.some((area) => path.startsWith(area)),
  );
  expect(unpinned).toEqual([]);
});
