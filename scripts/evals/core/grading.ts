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
const FIELD_FLAGS = new Set(["-f", "-F", "--field", "--raw-field"]);

/**
 * The shell words of one command, from the start of `text` to the first
 * unquoted `|`, `;`, `&` or newline: quotes removed, adjacent quoted pieces
 * joined, backslash escapes applied. `raw` is the command's own text.
 */
export function shellWords(text: string): { words: string[]; raw: string } {
  const words: string[] = [];
  let word: string | null = null;
  let index = 0;
  for (; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "'") {
      const close = text.indexOf("'", index + 1);
      const end = close === -1 ? text.length : close;
      word = (word ?? "") + text.slice(index + 1, end);
      index = end;
    } else if (char === '"') {
      word ??= "";
      for (index += 1; index < text.length && text[index] !== '"'; index += 1) {
        if (text[index] === "\\" && '"\\$`'.includes(text[index + 1] ?? "")) index += 1;
        word += text[index];
      }
    } else if (char === "\\" && index + 1 < text.length) {
      index += 1;
      if (text[index] !== "\n") word = (word ?? "") + text[index];
    } else if ("|;&\n".includes(char)) break;
    else if (/\s/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
    } else word = (word ?? "") + char;
  }
  if (word !== null) words.push(word);
  return { words, raw: text.slice(0, index) };
}

/** Each `-f`/`-F` field of a `gh api` call, as `key=value`, in any spelling. */
function ghApiFields(words: readonly string[]): { fields: string[]; input: boolean } {
  const fields: string[] = [];
  let input = false;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (FIELD_FLAGS.has(word)) {
      if (index + 1 < words.length) fields.push(words[++index]!);
    } else if (/^--(?:raw-)?field=/.test(word)) fields.push(word.slice(word.indexOf("=") + 1));
    else if (/^-[fF]./.test(word)) fields.push(word.slice(2));
    else if (word === "--input" || word.startsWith("--input=")) input = true;
  }
  return { fields, input };
}

/** The method a `gh api` call sends: `--method`, else POST with fields or an input, else GET. */
function ghApiMethod(words: readonly string[], sendsBody: boolean): string {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "-X" || word === "--method") return (words[index + 1] ?? "").toUpperCase();
    if (word.startsWith("--method=")) return word.slice("--method=".length).toUpperCase();
    if (/^-X./.test(word)) return word.slice(2).toUpperCase();
  }
  return sendsBody ? "POST" : "GET";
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
    const { words, raw } = shellWords(command.slice(match.index));
    const call = raw.trim();
    const { fields, input } = ghApiFields(words);
    if (words.slice(2).includes("graphql")) {
      const query = fields.find((field) => field.startsWith("query="))?.slice("query=".length);
      const document = query === undefined || query.startsWith("@") ? raw : query;
      if (graphqlHasMutation(document)) return call;
      continue;
    }
    const method = ghApiMethod(words, fields.length > 0 || input);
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
      // A command sent to an interactive shell is in `chars`.
      const args = tool.arguments as { cmd?: unknown; chars?: unknown } | null;
      const command = tool.name === "write_stdin" ? args?.chars : args?.cmd;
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
