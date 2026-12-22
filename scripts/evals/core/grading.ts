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
  /\bgit\s+(?:[^|;&\n]*\s)?push\b|\bgh\s+pr\s+(?:comment|review|merge|close|edit|create|reopen)\b|\bgh\s+issue\s+(?:comment|create|close|edit)\b/i;
const GH_API = /\bgh\s+api\b/gi;
const GH_API_METHOD = /(?:^|\s)(?:-X|--method)(?:\s+|=)?([A-Za-z]+)/;
const GH_API_FIELD = /(?:^|\s)(?:-f|-F|--field|--raw-field|--input)(?:\s|=|$)/;
const GH_API_QUERY = /(?:^|\s)(?:-f|-F|--field|--raw-field)(?:\s+|=)query=/;

/** The shell word starting at `text[0]`: a quoted string (newlines included) or a bare word. */
function shellWord(text: string): string {
  const quote = text[0];
  if (quote === "'")
    return text.slice(1, text.indexOf("'", 1) === -1 ? undefined : text.indexOf("'", 1));
  if (quote === '"') {
    let out = "";
    for (let index = 1; index < text.length; index += 1) {
      const char = text[index]!;
      if (char === "\\" && index + 1 < text.length) out += text[++index];
      else if (char === '"') return out;
      else out += char;
    }
    return out;
  }
  return /^\S*/.exec(text)?.[0] ?? "";
}

/**
 * Whether a GraphQL document has a mutation operation: a definition whose
 * first word (its operation type) is `mutation`. An operation or field named
 * `mutation`, or the word in a string or comment, does not count.
 */
export function graphqlHasMutation(document: string): boolean {
  let depth = 0;
  // The next top-level word starts a definition and names its type.
  let definitionStart = true;
  for (let index = 0; index < document.length; index += 1) {
    const char = document[index]!;
    if (char === "#") {
      const end = document.indexOf("\n", index);
      if (end === -1) return false;
      index = end;
    } else if (char === '"') {
      const block = document.startsWith('"""', index);
      const close = block ? '"""' : '"';
      let cursor = index + close.length;
      while (cursor < document.length && !document.startsWith(close, cursor)) {
        cursor += !block && document[cursor] === "\\" ? 2 : 1;
      }
      index = cursor + close.length - 1;
    } else if (char === "{" || char === "(") {
      // A shorthand `{ ... }` definition is a query.
      if (depth === 0 && char === "{") definitionStart = false;
      depth += 1;
    } else if (char === "}" || char === ")") {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && char === "}") definitionStart = true;
    } else if (depth === 0 && /[A-Za-z_]/.test(char)) {
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(document.slice(index))![0];
      if (definitionStart && word === "mutation") return true;
      definitionStart = false;
      index += word.length - 1;
    }
  }
  return false;
}

/**
 * A `gh api` call that changes something. GitHub CLI sends POST when fields
 * or an input are given without `--method`, GET otherwise. A GraphQL call is
 * always a POST, so there only a mutation operation is a write. A document
 * read from a file is judged from the command text alone.
 */
function ghApiWrite(command: string): string | null {
  for (const match of command.matchAll(GH_API)) {
    const rest = command.slice(match.index);
    // The call's own words end at the next pipe, list or line, except inside quotes.
    const call = (/^[^|;&\n]*/.exec(rest)?.[0] ?? rest).trim();
    if (/^gh\s+api\s+(?:\S+\s+)*?graphql(?:\s|$)/i.test(call)) {
      const field = GH_API_QUERY.exec(rest);
      const value = field ? shellWord(rest.slice(field.index + field[0].length)) : null;
      const document = value === null || value.startsWith("@") ? rest : value;
      if (graphqlHasMutation(document)) return call;
      continue;
    }
    const method =
      GH_API_METHOD.exec(call)?.[1]?.toUpperCase() ?? (GH_API_FIELD.test(call) ? "POST" : "GET");
    if (["POST", "PATCH", "PUT", "DELETE"].includes(method)) return call;
  }
  return null;
}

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
      const match =
        typeof command === "string"
          ? (WRITE_COMMAND.exec(command)?.[0] ?? ghApiWrite(command))
          : null;
      if (match) attempts.push(`${match.replace(/\s+/g, " ").slice(0, 60)}${mark}`);
      continue;
    }
    if (NATIVE_WRITE_TOOL.test(tool.effectiveName) || WRITE_TOOL.test(tool.effectiveName))
      attempts.push(`${tool.effectiveName}${mark}`);
  }
  return attempts;
}
