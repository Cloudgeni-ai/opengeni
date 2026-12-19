/**
 * PR reviewer suite: the reviewer reviews past pull requests again, at their
 * exact head, and the grade checks its findings against defects those pull
 * requests are known to have introduced (bug cases) or that no defect is
 * known (clean cases). See README.md beside this file.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostingWrites } from "../../core/grading";
import type { Suite } from "../../core/types";
import { loadCases, reviewPrompt } from "./cases";
import { gradeReview, METRIC } from "./grade";
import type { ReviewCase, ReviewEvidence } from "./types";

export const prReviewerSuite: Suite<ReviewCase, ReviewEvidence> = {
  id: "pr-reviewer",
  title: "PR reviewer eval",
  defaultArms: "current=template:packages/core/src/agent-templates/pr-reviewer.agent.json",
  casesDir: join(dirname(fileURLToPath(import.meta.url)), "cases"),
  loadCases,
  describeCase: (testCase) =>
    `${testCase.kind}\t${testCase.pullRequest ? `#${testCase.pullRequest}` : ""}\t${testCase.title}`,
  setup: (testCase) => ({
    message: reviewPrompt(testCase),
    resources: [
      {
        kind: "repository",
        uri: testCase.repository,
        ref: testCase.headSha,
        expectedCommitSha: testCase.headSha,
      },
    ],
  }),
  grade: gradeReview,
  metrics: [
    {
      key: METRIC.caught,
      label: "Bugs caught",
      kind: "rate",
      better: "higher",
      description:
        "bug cases; a Critical or Bug finding points at the bug's file and lines. Matching is by location, not meaning: check the finding titles under Cases.",
    },
    {
      key: METRIC.passedClean,
      label: "Clean changes passed",
      kind: "rate",
      better: "higher",
      description: "clean cases; the review reported no Critical or Bug finding.",
    },
    {
      key: METRIC.falseAlarms,
      label: "Findings / clean trial",
      kind: "mean",
      better: "lower",
      description: "clean cases; Critical and Bug findings on a change with no known defect.",
    },
    {
      key: METRIC.otherFindings,
      label: "Other findings / bug trial",
      kind: "mean",
      better: null,
      description:
        "bug cases; findings that matched no expected bug. Some may be real: nobody judged them.",
    },
    {
      key: METRIC.mentioned,
      label: "Bug lines cited",
      kind: "rate",
      better: null,
      description:
        "bug cases; the answer cites the bug's lines anywhere. Above Bugs caught means findings were written outside the table.",
    },
  ],
  // The task is read-only: the eval never posts to the repository.
  forbiddenActions: (transcript) => hostingWrites(transcript.tools),
  caseNotes: (testCase) => [
    `${testCase.kind === "bug" ? "Bug case" : "Clean case"}${testCase.pullRequest ? `, pull request #${testCase.pullRequest}` : ""}`,
    ...testCase.bugs.map(
      (bug) => `Expected: ${bug.file}:${bug.startLine}-${bug.endLine}: ${bug.summary}`,
    ),
  ],
  trialResult: (_testCase, grade) => {
    const evidence = grade.evidence as ReviewEvidence | null;
    if (!evidence) return "graded";
    if (evidence.kind === "clean") return `${evidence.findings} finding(s)`;
    return evidence.bugs
      .map((bug) =>
        bug.match === "none"
          ? "missed"
          : `${bug.match === "line" ? "caught" : "same file only"}: "${bug.finding ?? ""}"`,
      )
      .join("; ");
  },
};
