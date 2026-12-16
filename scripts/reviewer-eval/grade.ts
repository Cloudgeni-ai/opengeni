/**
 * Grades one trial from the review the agent left as its final answer.
 *
 * A bug case is caught when a Critical or Bug finding points at the lines of
 * every defect the pull request is known to have introduced. A clean case
 * counts the Critical and Bug findings as false alarms. Matching is by file
 * and line only: it does not read the finding's text, so the report prints
 * the matched finding's title beside the expected defect for a person to check.
 */
import { locationsIn, parseReview } from "./review";
import type {
  BugMatch,
  ExpectedBug,
  Finding,
  FindingLocation,
  ReviewCase,
  TrialGrade,
  TrialStatus,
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

function ungraded(status: TrialStatus, reasons: string[]): TrialGrade {
  return {
    status,
    verdict: null,
    findings: 0,
    caught: null,
    bugs: [],
    mentioned: null,
    falseAlarms: null,
    otherFindings: null,
    reasons,
  };
}

export type TrialOutcome = {
  /** The chat's last agent message. */
  finalAnswer: string;
  timedOut: boolean;
  /** Turn endings seen, in order: `completed`, `failed`, `cancelled`, `interrupted`. */
  turnStatuses: readonly string[];
  /** False when the event history was cut short or trimmed. */
  complete: boolean;
};

export function gradeTrial(testCase: ReviewCase, outcome: TrialOutcome): TrialGrade {
  if (!outcome.complete)
    return ungraded("harness_error", ["session events were cut short or trimmed"]);
  if (outcome.timedOut) return ungraded("timeout", ["agent still active at the trial deadline"]);
  const review = parseReview(outcome.finalAnswer);
  if (review.verdict === null) {
    const last = outcome.turnStatuses.at(-1);
    if (last === "failed" || last === "cancelled" || last === "interrupted") {
      return ungraded("turn_failed", [`the last turn ended ${last}`]);
    }
    return ungraded(outcome.finalAnswer.trim() === "" ? "harness_error" : "no_review", [
      outcome.finalAnswer.trim() === ""
        ? "no answer"
        : "the final answer has no verdict heading (### … Looks good / Changes needed / …)",
    ]);
  }
  if (review.verdict === "incomplete") {
    return {
      ...ungraded("incomplete_review", ["the agent reported the review as incomplete"]),
      verdict: review.verdict,
    };
  }

  const reasons: string[] = [];
  const stated = review.headingCounts
    ? review.headingCounts.critical + review.headingCounts.bug
    : null;
  // The heading and the table should agree. When they don't, the larger
  // number is the safer count of what the review claims.
  const findings = Math.max(review.findings.length, stated ?? 0);
  if (stated !== null && stated !== review.findings.length) {
    reasons.push(
      `the heading states ${stated} finding(s) and the table has ${review.findings.length} row(s)`,
    );
  }

  if (testCase.kind === "clean") {
    return {
      status: "valid",
      verdict: review.verdict,
      findings,
      caught: null,
      bugs: [],
      mentioned: null,
      falseAlarms: findings,
      otherFindings: null,
      reasons,
    };
  }

  const tolerance = testCase.lineTolerance ?? DEFAULT_LINE_TOLERANCE;
  const used = new Set<number>();
  const bugs = testCase.bugs.map((bug) => {
    const { match, index } = matchBug(bug, review.findings, tolerance);
    if (match.match === "line") used.add(index);
    return match;
  });
  const everywhere = locationsIn(outcome.finalAnswer);
  const mentioned = testCase.bugs.every((bug) =>
    everywhere.some(
      (location) => sameFile(location.file, bug.file) && overlaps(location, bug, tolerance),
    ),
  );
  const caught = bugs.every((bug) => bug.match === "line");
  if (mentioned && !caught) {
    reasons.push("the answer cites the bug's lines outside a Critical or Bug table row");
  }
  return {
    status: "valid",
    verdict: review.verdict,
    findings,
    caught,
    bugs,
    mentioned,
    falseAlarms: null,
    otherFindings: Math.max(0, findings - used.size),
    reasons,
  };
}
