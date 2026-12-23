import {
  combineAbortSignals,
  createSiblingCancellationError,
  isAbortError,
} from "@openai/agents-core/internal";

/**
 * Runs tasks side by side. The first failure cancels the others, and is thrown
 * once every task has stopped, so none keeps working after the run has failed.
 */
export async function runWithSiblingCancellation<T>(
  tasks: ((signal: AbortSignal) => Promise<T>)[],
  parentSignal: AbortSignal,
): Promise<T[]> {
  if (tasks.length <= 1) {
    return Promise.all(tasks.map((task) => task(parentSignal)));
  }

  const siblings = new AbortController();
  const { signal = parentSignal, cleanup } = combineAbortSignals(parentSignal, siblings.signal);
  const failures: unknown[] = [];
  const running = tasks.map(async (task) => {
    try {
      return await task(signal);
    } catch (error) {
      const parentReason: unknown = parentSignal.reason;
      failures.push(
        parentSignal.aborted && (error === parentReason || isAbortError(error))
          ? parentReason
          : error,
      );
      if (!siblings.signal.aborted) {
        siblings.abort(createSiblingCancellationError());
      }
      throw error;
    }
  });

  try {
    const settled = await Promise.allSettled(running);
    if (failures.length > 0) {
      throw failures[0];
    }
    return settled.map((result) => (result as PromiseFulfilledResult<T>).value);
  } finally {
    cleanup();
  }
}
