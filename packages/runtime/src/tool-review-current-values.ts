import type { ToolReviewContext } from "@opengeni/contracts";
import {
  TOOL_REVIEW_READ_TIMEOUT_MS,
  toolResultJson,
  toolReviewCurrentValues,
  type ToolReviewReadPlan,
} from "@opengeni/contracts/tool-review-current-values";

/** What the approval step lets a review reader do beyond describing the call. */
export type ToolReviewReadOptions = {
  /**
   * Whether this turn may run `toolName` with `args` without asking: the
   * same permission check a call of it gets. Only then is a paired read
   * made; without this check none is.
   */
  readAllowed?: (toolName: string, args: Record<string, unknown>) => Promise<boolean>;
};

/**
 * Run an update's paired read and turn its answer into the current values
 * its approval shows. Never throws and never waits past `timeoutMs`: any
 * refusal, failure or slow answer gives nothing, and the approval asks
 * with the fields it sets, as without a read. One attempt, no retry.
 */
export async function readToolReviewCurrentValues(input: {
  updateTool: string;
  /**
   * Opengeni's own server reads with the update's tool, naming a GET
   * action (see appActionCurrentValueReadPlan); anywhere else a read with
   * the update's own tool is never made.
   */
  readsWithUpdateTool?: boolean;
  plan: ToolReviewReadPlan | undefined;
  options: ToolReviewReadOptions | undefined;
  execute: (
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<unknown>;
  timeoutMs?: number;
}): Promise<Pick<ToolReviewContext, "before" | "after"> & { subject?: string }> {
  const { plan, options } = input;
  // A read must be another tool: the update itself is never run to read.
  if (!plan || !options?.readAllowed) return {};
  if (plan.tool === input.updateTool && input.readsWithUpdateTool !== true) return {};
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(undefined);
    }, input.timeoutMs ?? TOOL_REVIEW_READ_TIMEOUT_MS);
  });
  const read = async () => {
    if (!(await options.readAllowed!(plan.tool, plan.arguments))) return undefined;
    if (controller.signal.aborted) return undefined;
    return await input.execute(plan.tool, plan.arguments, controller.signal);
  };
  try {
    const result = await Promise.race([read(), timedOut]);
    if (result === undefined) return {};
    const values = toolReviewCurrentValues(plan, toolResultJson(result));
    return values
      ? {
          before: values.before,
          ...(values.after ? { after: values.after } : {}),
          ...(values.subject ? { subject: values.subject } : {}),
        }
      : {};
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
