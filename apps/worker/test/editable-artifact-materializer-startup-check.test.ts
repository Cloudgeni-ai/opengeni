import { expect, test } from "bun:test";

import { editableArtifactStartupTaskProblems } from "../src/editable-artifact-materializer-startup-check";

function sample(cpuCount: number, tasks: number | null) {
  const cpus = Array.from({ length: cpuCount }, (_, index) => index).join(",");
  return { cpus, cpuCount, tasks };
}

test("a smaller pool on two CPUs does not lower the startup budget for other CPU sets", () => {
  expect(editableArtifactStartupTaskProblems([sample(1, 6), sample(2, 7), sample(4, 9)])).toEqual(
    [],
  );
  expect(
    editableArtifactStartupTaskProblems([sample(1, 6), sample(2, 8), sample(4, 9), sample(16, 9)]),
  ).toEqual([]);
  expect(editableArtifactStartupTaskProblems([sample(1, 10)])).toEqual([]);
});

test("every CPU set must start within ten tasks, including the unpinned control cases", () => {
  expect(
    editableArtifactStartupTaskProblems([
      sample(1, 6),
      sample(2, null),
      sample(4, 11),
      sample(16, 13),
    ]),
  ).toEqual([
    "the child did not start on CPUs 0,1",
    "the child needs 11 tasks on CPUs 0,1,2,3, more than its 10",
    "the child needs 13 tasks on CPUs 0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15, more than its 10",
  ]);
});
