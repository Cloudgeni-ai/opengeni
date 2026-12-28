/** Types of the PR reviewer suite. Parsing and grading stay pure. */
import type { EvalCase } from "../../core/types";

/** A defect the pull request introduced, labelled from the change that later fixed it. */
export type ExpectedBug = {
  /** Repository-relative path at the head commit. */
  file: string;
  /** Lines at the head commit where a review should point. */
  startLine: number;
  endLine: number;
  /** One sentence on what is wrong, for the person reading the report. */
  summary: string;
};

/** One past pull request, reviewed again at its exact head. */
export type ReviewCase = EvalCase & {
  /** Clone URL the eval workspace can read. */
  repository: string;
  /** The pull request's number, for the report only. The agent is not told it. */
  pullRequest?: number;
  /** Title and description as the author wrote them. */
  title: string;
  description: string;
  /** Merge base of the pull request, a full commit SHA. */
  baseSha: string;
  /** Head of the pull request, a full commit SHA. The chat starts checked out here. */
  headSha: string;
  /** `bug`: the change introduced the listed defects. `clean`: no defect is known. */
  kind: "bug" | "clean";
  bugs: ExpectedBug[];
  /** Why the label holds: the fixing pull request or commit. */
  evidence?: string;
  /** Lines of slack around each bug's range when matching a finding. Default 10. */
  lineTolerance?: number;
  note?: string;
};

export type ReviewVerdict =
  | "looks_good"
  | "small_fixes"
  | "needs_decision"
  | "changes_needed"
  | "incomplete";

export type FindingLocation = {
  file: string;
  startLine: number | null;
  endLine: number | null;
};

/** One Critical or Bug row of the review's findings table. */
export type Finding = {
  category: "critical" | "bug";
  title: string;
  /** Every file reference in the row; a row can cite the path twice (text and link). */
  locations: FindingLocation[];
};

export type ParsedReview = {
  verdict: ReviewVerdict | null;
  /** Counts stated in the verdict heading; null when the heading states none. */
  headingCounts: { critical: number; bug: number } | null;
  findings: Finding[];
};

export type BugMatch = {
  summary: string;
  /** `line`: a finding points at the bug's lines. `file`: only at its file. */
  match: "line" | "file" | "none";
  /** Title of the matched finding, so a person can check it names the same defect. */
  finding: string | null;
};

/** What the report shows of a graded review. */
export type ReviewEvidence = {
  verdict: ReviewVerdict | null;
  /** Critical and Bug findings the review reported. */
  findings: number;
  kind: ReviewCase["kind"];
  /** Bug cases: how each expected bug matched. */
  bugs: BugMatch[];
};
