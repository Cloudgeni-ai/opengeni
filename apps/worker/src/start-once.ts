/**
 * Starts something shared at most once and gives every caller the same result.
 * A failed start is not kept: the calls already waiting for it fail, and the
 * next call starts again.
 */
export function startOnce<T>(start: () => Promise<T>): () => Promise<T> {
  let started: Promise<T> | null = null;
  return async () => {
    if (started) return await started;
    const attempt = start();
    started = attempt;
    try {
      return await attempt;
    } catch (error) {
      if (started === attempt) started = null;
      throw error;
    }
  };
}
