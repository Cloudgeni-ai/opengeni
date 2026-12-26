/**
 * Grades one trial from the review the agent left as its final answer.
 *
 * A bug case is caught when a Critical or Bug finding points at the lines of
 * every defect the pull request is known to have introduced. A clean case
 * counts the Critical and Bug findings as false alarms. Matching is by file
 * and line only: it does not read the finding's text, so the report prints
 * the matched finding's title beside the expected defect for a person to check.
 */
import type { SuiteGrade, Transcript } from "../../core/types";
import { locationsIn, parseReview } from "./review";
import type {
  BugMatch,
  ExpectedBug,
  Finding,
  FindingLocation,
  ReviewCase,
  ReviewEvidence,
} from "./types";

export const DEFAULT_LINE_TOLERANCE = 10;

/** Same file: equal paths, or one is the other's tail from a directory boundary. */
export function sameFile(found: string, expected: string): boolean {
  if (found === expected) return true;
  return expected.endsWith(`/${found}`) || found.endsWith(`/${expected}`);
}

function overlaps(location: FindingLocation, bug: ExpectedBug, tolerance: number): boolean {
  if (location.startLine === null) return false;
  const end = location.endLine ?? location.startLine;
  return location.startLine <= bug.endLine + tolerance && end >= bug.startLine - tolerance;
}

function matchBug(
  bug: ExpectedBug,
  findings: readonly Finding[],
  tolerance: number,
): { match: BugMatch; index: number } {
  let fileOnly = -1;
  for (const [index, finding] of findings.entries()) {
    const inFile = finding.locations.filter((location) => sameFile(location.file, bug.file));
    if (inFile.some((location) => overlaps(location, bug, tolerance))) {
      return { match: { summary: bug.summary, match: "line", finding: finding.title }, index };
    }
    if (inFile.length > 0 && fileOnly < 0) fileOnly = index;
  }
  if (fileOnly >= 0) {
    return {
      match: { summary: bug.summary, match: "file", finding: findings[fileOnly]?.title ?? null },
      index: fileOnly,
    };
  }
  return { match: { summary: bug.summary, match: "none", finding: null }, index: -1 };
}

/** Metric keys; the suite's metric list describes them. */
export const METRIC = {
  caught: "caught",
  passedClean: "passedClean",
  falseAlarms: "falseAlarms",
  otherFindings: "otherFindings",
  mentioned: "mentioned",
} as const;

function ungradable(
  note: string,
  evidence: ReviewEvidence | null = null,
): SuiteGrade<ReviewEvidence> {
  return { status: "ungradable", metrics: {}, notes: [note], evidence };
}

export function gradeReview(
  testCase: ReviewCase,
  transcript: Pick<Transcript, "finalAnswer">,
): SuiteGrade<ReviewEvidence> {
  const answer = transcript.finalAnswer;
  const review = parseReview(answer);
  if (review.verdict === null) {
    return ungradable(
      "the final answer has no verdict heading (### … Looks good / Changes needed / …)",
    );
  }
  if (review.verdict === "incomplete") {
    return ungradable("the agent reported the review as incomplete", {
      verdict: review.verdict,
      findings: 0,
      kind: testCase.kind,
      bugs: [],
    });
  }

  const notes: string[] = [];
  const stated = review.headingCounts
    ? review.headingCounts.critical + review.headingCounts.bug
    : null;
  // The heading and the table should agree. When they don't, the larger
  // number is the safer count of what the review claims.
  const findings = Math.max(review.findings.length, stated ?? 0);
  if (stated !== null && stated !== review.findings.length) {
    notes.push(
      `the heading states ${stated} finding(s) and the table has ${review.findings.length} row(s)`,
    );
  }

  if (testCase.kind === "clean") {
    return {
      status: "valid",
      metrics: {
        [METRIC.passedClean]: findings === 0 ? 1 : 0,
        [METRIC.falseAlarms]: findings,
      },
      notes,
      evidence: { verdict: review.verdict, findings, kind: "clean", bugs: [] },
    };
  }

  const tolerance = testCase.lineTolerance ?? DEFAULT_LINE_TOLERANCE;
  const used = new Set<number>();
  const bugs = testCase.bugs.map((bug) => {
    const { match, index } = matchBug(bug, review.findings, tolerance);
    if (match.match === "line") used.add(index);
    return match;
  });
  const everywhere = locationsIn(answer);
  const mentioned = testCase.bugs.every((bug) =>
    everywhere.some(
      (location) => sameFile(location.file, bug.file) && overlaps(location, bug, tolerance),
    ),
  );
  const caught = bugs.every((bug) => bug.match === "line");
  if (mentioned && !caught) {
    notes.push("the answer cites the bug's lines outside a Critical or Bug table row");
  }
  return {
    status: "valid",
    metrics: {
      [METRIC.caught]: caught ? 1 : 0,
      [METRIC.otherFindings]: Math.max(0, findings - used.size),
      [METRIC.mentioned]: mentioned ? 1 : 0,
    },
    notes,
    evidence: { verdict: review.verdict, findings, kind: "bug", bugs },
  };
}
