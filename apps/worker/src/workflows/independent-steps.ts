import { isCancellation } from "@temporalio/workflow";

/**
 * Runs independent maintenance steps in one workflow: a step that fails must
 * not keep the later ones from running, or one broken sweep stops them all on
 * every scheduled run. `finish` then fails the workflow with the first error,
 * so the failure stays visible. Cancellation still ends the run at once.
 *
 * Needs no patch marker: before this, a failed step closed its run, so no open
 * history holds a failed step followed by another command.
 */
export function independentSteps(): {
  run: (step: () => Promise<unknown>) => Promise<void>;
  finish: () => void;
} {
  let first: { error: unknown } | undefined;
  return {
    run: async (step) => {
      try {
        await step();
      } catch (error) {
        if (isCancellation(error)) throw error;
        first ??= { error };
      }
    },
    finish: () => {
      if (first) throw first.error;
    },
  };
}
