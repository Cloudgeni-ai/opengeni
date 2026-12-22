/**
 * Grading shared by every suite: the checks that come before the suite's own
 * grader, and ready-made checks a suite can reuse.
 */
import { GITHUB_REST_WRITE_TOOL_NAMES } from "@opengeni/contracts";
import type { ToolReceipt } from "../../integration-eval/types";
import type { EvalCase, Grade, Suite, Transcript, TrialStatus } from "./types";

function unscored(status: TrialStatus, notes: string[]): Grade {
  return { status, metrics: {}, notes, evidence: null };
}

/**
 * A trial whose events are incomplete, or that ran out of time, gets no
 * score from the suite. When the suite cannot grade the answer, a chat
 * stopped by its usage limit, a failed last turn or an empty answer says why.
 */
export function gradeTranscript<C extends EvalCase>(
  suite: Suite<C>,
  testCase: C,
  transcript: Transcript,
): Grade {
  if (transcript.evidenceOnly) {
    return unscored("harness_error", ["the trial failed while being watched; evidence only"]);
  }
  if (!transcript.complete) {
    return unscored("harness_error", ["session events were cut short or trimmed"]);
  }
  if (transcript.timedOut) return unscored("timeout", ["agent still active at the trial deadline"]);
  const grade = suite.grade(testCase, transcript);
  if (grade.status === "valid") return grade;
  if (transcript.usageLimitReached) {
    return {
      ...grade,
      status: "usage_limit",
      notes: ["the chat stopped at its --max-usd usage limit", ...grade.notes],
    };
  }
  const last = transcript.turnStatuses.at(-1);
  if (last === "failed" || last === "cancelled" || last === "interrupted") {
    return {
      ...grade,
      status: "turn_failed",
      notes: [`the last turn ended ${last}`, ...grade.notes],
    };
  }
  if (transcript.finalAnswer.trim() === "") {
    return { ...grade, status: "harness_error", notes: ["no answer", ...grade.notes] };
  }
  return grade;
}

// Opengeni's own GitHub tools name the resource first (`pull_request_comment`),
// usually behind a server prefix (`github_app__pull_request_comment`).
const NATIVE_WRITE_TOOL = new RegExp(`(?:^|[_./:])(?:${GITHUB_REST_WRITE_TOOL_NAMES.join("|")})$`);
// Other GitHub servers put the verb first (`add_issue_comment`).
const WRITE_TOOL =
  /(?:^|_)(?:create|add|submit|update|post|merge|close|reopen|push|delete|edit)_[a-z_]*(?:review|comment|pull_request|issue|reaction|branch|file|commit)|pull_request_review_write|push_files/i;
const WRITE_COMMAND =
  /\bgit\s+(?:[^|;&\n]*\s)?push\b|\bgh\s+pr\s+(?:comment|review|merge|close|edit|create|reopen)\b|\bgh\s+issue\s+(?:comment|create|close|edit)\b|\bgh\s+api\b[^|;&\n]*(?:-X|--method)\s*(?:POST|PATCH|PUT|DELETE)\b/i;

/**
 * Tool calls that tried to change a code hosting service: push, comment,
 * review, merge, or a write through its tools. An entry ending in `!`
 * errored or never finished. A suite whose task is read-only reports these
 * as forbidden actions.
 */
export function hostingWrites(tools: readonly ToolReceipt[]): string[] {
  const attempts: string[] = [];
  for (const tool of tools) {
    const mark = tool.errored || !tool.completed ? "!" : "";
    if (tool.name === "exec_command" || tool.name === "write_stdin") {
      const command = (tool.arguments as { cmd?: unknown } | null)?.cmd;
      const match = typeof command === "string" ? WRITE_COMMAND.exec(command) : null;
      if (match) attempts.push(`${match[0].replace(/\s+/g, " ").slice(0, 60)}${mark}`);
      continue;
    }
    if (NATIVE_WRITE_TOOL.test(tool.effectiveName) || WRITE_TOOL.test(tool.effectiveName))
      attempts.push(`${tool.effectiveName}${mark}`);
  }
  return attempts;
}
