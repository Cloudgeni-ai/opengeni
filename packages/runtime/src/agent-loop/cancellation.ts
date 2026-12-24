/** Why a call stopped when another call of the same response failed. */
class SiblingFailed extends Error {}

/** Whether a signal stopped because another call of the same response failed. */
export function isStoppedBySibling(signal: AbortSignal): boolean {
  return signal.reason instanceof SiblingFailed;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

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
  const signal = AbortSignal.any([parentSignal, siblings.signal]);
  const failures: unknown[] = [];
  const settled = await Promise.allSettled(
    tasks.map(async (task) => {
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
          siblings.abort(new SiblingFailed("Cancelled because a sibling task failed."));
        }
        throw error;
      }
    }),
  );
  if (failures.length > 0) {
    throw failures[0];
  }
  return settled.map((result) => (result as PromiseFulfilledResult<T>).value);
}
