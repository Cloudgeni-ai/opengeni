/**
 * The tool calls of a response that was cut off. One of them may be
 * incomplete, so none runs, a finished one included. The transport replaces
 * their arguments with a marker and ends the response normally, each call is
 * answered with a short notice (see `failureGuardedTool`), and the model
 * continues in the same turn and makes them again.
 *
 * Recovery is asked for per request. Only a turn whose failure guard can stop
 * it asks (see `runAgentStream`), so a title, a compaction or a public model
 * call, which has no tool step to answer the call, still fails.
 */
import type { ModelRequest } from "@openai/agents";

const CUT_OFF_KEY = "_cut_off";

/** What the arguments of a cut-off response's calls are replaced with; the originals are not kept. */
export const CUT_OFF_ARGUMENTS = JSON.stringify({ [CUT_OFF_KEY]: true });

/** The model-facing result of each call of a cut-off response. */
export const CUT_OFF_NOTICE =
  "Not run: your reply was cut off, so none of its calls ran. Make them again, with less in each reply.";

/**
 * Whether a call's arguments are the cut-off marker. The SDK checks approval
 * on parsed arguments and runs the tool on their text, so any text that parses
 * to the marker is the marker: both always get the same answer.
 */
export function isCutOffToolCall(args: unknown): boolean {
  if (typeof args === "string") {
    try {
      return isCutOffToolCall(JSON.parse(args));
    } catch {
      return false;
    }
  }
  if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
  const keys = Object.keys(args);
  return (
    keys.length === 1 &&
    keys[0] === CUT_OFF_KEY &&
    (args as Record<string, unknown>)[CUT_OFF_KEY] === true
  );
}

/** What the response held when it was cut off (never its content), for diagnostics. */
export type CutOffToolCallReport = { detail: string; requestId?: string };

export type CutOffToolCallReporter = (report: CutOffToolCallReport) => void;

// A symbol key: copies of the request keep it, and it is never serialized.
const RECOVERY = Symbol("opengeni cut-off tool call recovery");

/** The same request, whose cut-off tool calls the caller can answer. */
export function withCutOffToolCallRecovery(
  request: ModelRequest,
  report: CutOffToolCallReporter,
): ModelRequest {
  return { ...request, [RECOVERY]: report } as ModelRequest;
}

/** The caller's reporter when it can answer cut-off tool calls. Never throws. */
export function cutOffToolCallRecovery(request: ModelRequest): CutOffToolCallReporter | undefined {
  const report = (request as { [RECOVERY]?: CutOffToolCallReporter })[RECOVERY];
  if (!report) return undefined;
  return (details) => {
    try {
      report(details);
    } catch {
      // Diagnostics never change the request's own outcome.
    }
  };
}
