/**
 * A tool call the model's response stopped in the middle of: its arguments
 * are incomplete, so it never runs. The transport replaces them with a marker
 * and ends the response normally, the call is answered with a short notice
 * (see `failureGuardedTool`), and the model continues in the same turn.
 *
 * Recovery is asked for per request. Only a turn whose failure guard can stop
 * it asks (see `runAgentStream`), so a title, a compaction or a public model
 * call, which has no tool step to answer the call, still fails.
 */
import type { ModelRequest } from "@openai/agents";

const CUT_OFF_KEY = "_cut_off";

/** What a cut-off call's arguments are replaced with; the partial ones are never kept. */
export const CUT_OFF_ARGUMENTS = JSON.stringify({ [CUT_OFF_KEY]: true });

/** The model-facing result of a cut-off call. */
export const CUT_OFF_NOTICE =
  "Not run: this call was cut off before it was complete. Do the work in smaller parts.";

/** Whether a call's arguments, as text or already parsed, are the cut-off marker. */
export function isCutOffToolCall(args: unknown): boolean {
  if (typeof args === "string") return args === CUT_OFF_ARGUMENTS;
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
