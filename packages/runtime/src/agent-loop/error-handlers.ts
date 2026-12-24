import { MaxTurnsExceededError, RunMessageOutputItem, assistant } from "@openai/agents-core";
import type { StreamedRunResult } from "./result";
import type { RunState } from "./run-state";
import { streamRunItems } from "./streaming";

export type RunErrorHandler = (input: {
  error: MaxTurnsExceededError;
  runData: { state: RunState };
}) =>
  | { finalOutput: string }
  | undefined
  | void
  | Promise<{ finalOutput: string } | undefined | void>;

/** Hosts can end a run normally at a limit instead of failing it. */
export type RunErrorHandlers = {
  /** The run reached its limit of model calls, or the host ended it at a model step. */
  maxTurns?: RunErrorHandler;
};

/**
 * Lets the host turn a reached limit into a final output. The output is streamed
 * like any other, but it doesn't become part of the history: the model never said it.
 */
export async function finishWithErrorHandler(
  error: unknown,
  result: StreamedRunResult,
  errorHandlers: RunErrorHandlers | undefined,
): Promise<boolean> {
  if (!(error instanceof MaxTurnsExceededError)) {
    return false;
  }
  const { state } = result;
  const handled = await errorHandlers?.maxTurns?.({ error, runData: { state } });
  if (!handled) {
    return false;
  }
  state._lastTurnResponse = undefined;
  streamRunItems(result, [
    new RunMessageOutputItem(assistant(handled.finalOutput), state._currentAgent),
  ]);
  state._currentStep = { type: "next_step_final_output", output: handled.finalOutput };
  return true;
}
