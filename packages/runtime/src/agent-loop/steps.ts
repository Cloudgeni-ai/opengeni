import type { RunItem, RunToolApprovalItem } from "@openai/agents-core";

/** What the loop does after a model response and its tool calls. */
export type NextStep =
  | { type: "next_step_run_again" }
  | { type: "next_step_final_output"; output: string }
  | { type: "next_step_interruption"; data: { interruptions: RunToolApprovalItem[] } };

export type SingleStepResult = {
  /** The response's own items, then the results of its calls. */
  newStepItems: RunItem[];
  nextStep: NextStep;
};
