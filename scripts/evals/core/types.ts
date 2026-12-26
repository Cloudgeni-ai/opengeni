/**
 * The eval framework's vocabulary. A suite supplies cases, the chat each case
 * starts, a grader and the metrics it reports; the framework runs the trials,
 * stores what happened and turns the grades into a comparison of arms.
 * See docs/evals.md.
 */
import type { ToolReceipt } from "../../integration-eval/types";

/** One task the agent is given. A suite adds the fields its prompt and grader need. */
export type EvalCase = {
  /** Stable id. Results, reruns and `--cases` select by it. */
  id: string;
};

/** One way of running the agent. Every arm runs every case; the first arm is the baseline. */
export type Arm =
  /** An agent in the eval workspace, with its own instructions, Skills and tools. */
  | { name: string; kind: "agent"; agentId: string }
  /** Instructions read from an agent template or a text file in this checkout. */
  | { name: string; kind: "instructions"; source: string; instructions: string };

/** What a case's chat starts with. The framework adds the arm and the isolation settings. */
export type CaseSetup = {
  /** The first message: the task, as a person would give it. */
  message: string;
  /** Session-create `resources`, such as a repository pinned to a commit. */
  resources?: readonly Record<string, unknown>[];
};

/**
 * What one chat left behind, read from the session's events. It is stored
 * next to the results, so grading can run again without a new chat.
 */
export type Transcript = {
  /** The chat's last agent message. */
  finalAnswer: string;
  /** Every tool call, with arguments, output and whether it errored. */
  tools: ToolReceipt[];
  /** Turn endings seen, in order: `completed`, `failed`, `cancelled`, `interrupted`. */
  turnStatuses: string[];
  /** The agent was still working at the trial deadline; the harness cancelled the chat. */
  timedOut: boolean;
  /** False when the event history was cut short or trimmed. */
  complete: boolean;
  /** The chat's last turn stopped at its usage limit (`--max-usd`). */
  usageLimitReached?: true;
  /**
   * Read after the trial failed while being watched: kept as evidence (what
   * the agent did, such as a forbidden write) but never scored, not even by
   * a regrade.
   */
  evidenceOnly?: true;
};

/**
 * `valid` trials count in every metric. The others say why a trial has no
 * score. `harness_error` is not the agent's result: it is left out of counts
 * and retried when the run resumes.
 */
export type TrialStatus =
  | "valid"
  /** The agent answered, but not in a form the grader can score. */
  | "ungradable"
  | "turn_failed"
  | "timeout"
  /** Stopped at its `--max-usd` usage limit before a gradable answer. */
  | "usage_limit"
  | "harness_error";

export type Grade<Evidence = unknown> = {
  status: TrialStatus;
  /**
   * One value per metric key of the suite. `null` when the metric does not
   * apply to this case (a "bugs caught" metric on a case with no bug).
   */
  metrics: Record<string, number | null>;
  /** Short sentences a person reads to check the grade. */
  notes: string[];
  /** Suite-specific detail for the report, such as which finding matched. */
  evidence: Evidence | null;
};

/** What the suite's grader returns; the framework decides the other statuses. */
export type SuiteGrade<Evidence = unknown> = Omit<Grade<Evidence>, "status"> & {
  status: "valid" | "ungradable";
};

export type MetricSpec = {
  key: string;
  /** Column heading in the report. */
  label: string;
  /** `rate`: each trial scores 0 or 1, shown as a percentage. `mean`: any number. */
  kind: "rate" | "mean";
  /** Which way is better; null for context, such as a count nobody judged. */
  better: "higher" | "lower" | null;
  /** One sentence printed under the results table. */
  description: string;
};

/**
 * A suite: one use case under evaluation. Pure apart from `loadCases`;
 * starting chats, storing results and the statistics belong to the framework.
 */
export type Suite<C extends EvalCase = EvalCase, Evidence = unknown> = {
  id: string;
  title: string;
  /** `--arms` when the flag is not given. */
  defaultArms: string;
  /** Where the suite's cases live, unless `--cases-dir` says otherwise. */
  casesDir: string;
  loadCases(directory: string): C[];
  /** One line per case for `list`. */
  describeCase(testCase: C): string;
  setup(testCase: C): CaseSetup;
  grade(testCase: C, transcript: Transcript): SuiteGrade<Evidence>;
  /** The first metric is the primary one: flips and consistency are reported on it. */
  metrics: readonly MetricSpec[];
  /** Tool calls the task must not make, such as posting to a pull request. */
  forbiddenActions?(transcript: Transcript): string[];
  /** Report lines under a case's heading, such as the expected answer. */
  caseNotes?(testCase: C): string[];
  /** A valid trial's result in a few words, for the report's case list. */
  trialResult?(testCase: C | undefined, grade: Grade<Evidence>): string;
};

export type TrialUsage = {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** The known charges of the chat's turns; null when no turn reported one. */
  costMicros: number | null;
  /** Turns that ended without a recorded price: the chat's cost is unknown. */
  unpricedTurns: number;
};

/** One line of `results.jsonl`. */
export type TrialRecord = {
  suite: string;
  caseId: string;
  arm: string;
  trial: number;
  model: string | null;
  effort: string | null;
  workspaceId: string;
  /**
   * This attempt's key. Written to `attempts.jsonl` before its chat is
   * created, so a resume after a crash replays the same create and picks up
   * that chat instead of starting another. Names the attempt's transcript.
   */
  attempt: string;
  sessionId: string | null;
  chatUrl: string | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  grade: Grade;
  usage: TrialUsage;
  forbiddenActions: string[];
  error: string | null;
  /**
   * The attempt is over and its cost is known: its chat stopped and was read
   * afterwards, or no chat was created. False when the chat may still be
   * working, its last charge may be unread, or a create may have gone
   * through unseen; resume settles it before anything else.
   */
  settled: boolean;
};
