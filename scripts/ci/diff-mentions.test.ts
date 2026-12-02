import { expect, test } from "bun:test";

import {
  changedTextOfDiff,
  MENTION_MAX_DOCUMENT_FREQUENCY,
  mentionScores,
  testMentions,
} from "./diff-mentions";

const diff = [
  "diff --git a/packages/config/src/index.ts b/packages/config/src/index.ts",
  "--- a/packages/config/src/index.ts",
  "+++ b/packages/config/src/index.ts",
  "@@ -1,2 +1,0 @@",
  '-  experimentRetrievalGuidance: optional("OPENGENI_EXPERIMENT_RETRIEVAL_GUIDANCE"),',
  "-  pathname, setTimeout, endsWith",
  "diff --git a/packages/runtime/src/knowledge.ts b/packages/runtime/src/knowledge.ts",
  "--- a/packages/runtime/src/knowledge.ts",
  "+++ b/packages/runtime/src/knowledge.ts",
  "@@ -3 +3 @@",
  '+  "Use knowledge_search before answering about this workspace\'s own projects.",',
  "diff --git a/packages/runtime/test/knowledge.test.ts b/packages/runtime/test/knowledge.test.ts",
  "--- a/packages/runtime/test/knowledge.test.ts",
  "+++ b/packages/runtime/test/knowledge.test.ts",
  "@@ -1 +1 @@",
  "+  onlyInTheChangedTest()",
  "diff --git a/scripts/ci/fixtures/recorded.diff b/scripts/ci/fixtures/recorded.diff",
  "--- /dev/null",
  "+++ b/scripts/ci/fixtures/recorded.diff",
  "@@ -0,0 +1 @@",
  "+  recordedFixtureName",
].join("\n");
const changed = changedTextOfDiff(diff);

test("changed text keeps code names from source files, not tests or fixtures", () => {
  expect([...changed.symbols].sort()).toEqual([
    "OPENGENI_EXPERIMENT_RETRIEVAL_GUIDANCE",
    "experimentRetrievalGuidance",
    "knowledge_search",
  ]);
  expect(changed.text).not.toContain("onlyInTheChangedTest");
  expect(changed.text).not.toContain("recordedFixtureName");
});

test("a test mentions a changed code name or a changed phrase it asserts on", () => {
  expect([
    ...testMentions('process.env.OPENGENI_EXPERIMENT_RETRIEVAL_GUIDANCE = "1";', changed),
  ]).toEqual(["OPENGENI_EXPERIMENT_RETRIEVAL_GUIDANCE"]);
  expect([
    ...testMentions('expect(prompt).toContain("before answering about this workspace");', changed),
  ]).toEqual(["before answering about this workspace"]);
  // English words, built-ins and short phrases are not mentions.
  expect(
    testMentions('const pathname = "x"; setTimeout(() => {}, 1); "own projects"', changed).size,
  ).toBe(0);
});

test("scores favour the most specific mention and ignore ones most tests share", () => {
  const sources: Record<string, string> = {
    "flag.test.ts": "OPENGENI_EXPERIMENT_RETRIEVAL_GUIDANCE",
    "long.test.ts": "knowledge_search knowledge_search",
  };
  const common = Array.from(
    { length: MENTION_MAX_DOCUMENT_FREQUENCY + 1 },
    (_, i) => `c${i}.test.ts`,
  );
  for (const path of common) sources[path] = "knowledge_search";
  const tests = [
    ...Object.keys(sources),
    ...Array.from({ length: 100 }, (_, i) => `x${i}.test.ts`),
  ];
  const scores = mentionScores(tests, changed, (path) => sources[path] ?? "");
  expect(scores.get("flag.test.ts")).toBeGreaterThan(0);
  // knowledge_search is in more than the limit of tests: no signal.
  expect(scores.has("long.test.ts")).toBe(false);
  expect(mentionScores(tests, changedTextOfDiff(""), (path) => sources[path] ?? "").size).toBe(0);
});
