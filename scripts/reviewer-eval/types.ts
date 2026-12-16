/** Shared, dependency-free types for the PR reviewer eval. Parsing and grading stay pure. */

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
export type ReviewCase = {
  /** Stable id (the file name without `.json`). Reruns and reports select by id. */
  id: string;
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

/**
 * Why a trial produced no gradable review. `valid` trials count in every
 * rate; `harness_error` is not the agent's verdict and is retried on resume.
 */
export type TrialStatus =
  | "valid"
  /** The chat ended without a review (no verdict heading in the final answer). */
  | "no_review"
  /** The agent said it could not finish ("Review incomplete"). */
  | "incomplete_review"
  | "turn_failed"
  /** Still working at the trial deadline; the harness cancelled the chat. */
  | "timeout"
  | "harness_error";

export type BugMatch = {
  summary: string;
  /** `line`: a finding points at the bug's lines. `file`: only at its file. */
  match: "line" | "file" | "none";
  /** Title of the matched finding, so a person can check it names the same defect. */
  finding: string | null;
};

export type TrialGrade = {
  status: TrialStatus;
  verdict: ReviewVerdict | null;
  /** Critical and Bug findings the review reported. */
  findings: number;
  /** Bug cases: every expected bug has a finding on its lines. Null otherwise. */
  caught: boolean | null;
  bugs: BugMatch[];
  /**
   * Bug cases: the final answer cites a bug's file and lines somewhere,
   * inside the table or not. A trial with `mentioned` and not `caught`
   * usually means the table was written in a shape the parser misses.
   */
  mentioned: boolean | null;
  /** Clean cases: Critical and Bug findings reported. Null on bug cases. */
  falseAlarms: number | null;
  /** Bug cases: findings that matched no expected bug (real or not; not judged). */
  otherFindings: number | null;
  reasons: string[];
};

/** How an arm starts its chats. */
export type Arm =
  /** An agent in the eval workspace, with its own instructions, Skills and tools. */
  | { name: string; kind: "agent"; agentId: string }
  /** Instructions read from an agent template file or a text file in this checkout. */
  | { name: string; kind: "instructions"; source: string; instructions: string };

export type TrialUsage = {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costMicros: number | null;
};

export type TrialRecord = {
  caseId: string;
  kind: ReviewCase["kind"];
  arm: string;
  trial: number;
  model: string | null;
  effort: string | null;
  workspaceId: string;
  sessionId: string | null;
  chatUrl: string | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  grade: TrialGrade;
  usage: TrialUsage;
  /** Tool calls that tried to post to the pull request or push; expected to be empty. */
  writeAttempts: string[];
  error: string | null;
};
