/** Calls `onUnauthorized` when the server answers 401: the sign-in may have ended. */
export function watchUnauthorized<
  F extends (input: RequestInfo | URL, init?: RequestInit) => Promise<{ status: number }>,
>(fetchImpl: F, onUnauthorized: () => void): F {
  const watching = async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetchImpl(input, init);
    if (response.status === 401) onUnauthorized();
    return response;
  };
  return watching as F;
}

const listeners = new Set<(baseUrl: string) => void>();

/** A signed-in request to `baseUrl` was answered 401. */
export function noteUnauthorized(baseUrl: string): void {
  for (const listener of listeners) listener(baseUrl);
}

/** Hear about 401 answers until the returned function is called. */
export function listenForUnauthorized(listener: (baseUrl: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** How often a 401 may start a new check of the account, at most. */
export const RECHECK_EVERY_MS = 10_000;

/**
 * Decides when a 401 from `baseUrl` re-checks the account: at most every
 * {@link RECHECK_EVERY_MS}. A 401 heard while one of the account's own checks
 * is still waiting starts nothing: that check decides, so a slow 401 from the
 * check itself can't start the next one (and so on, forever).
 */
export function unauthorizedRechecks(
  baseUrl: string,
  now: () => number = Date.now,
): {
  /** A 401 was heard: whether to re-check the account now. */
  heard(from: string): boolean;
  /** One of the account's own check requests, until it answers. */
  checking<T>(request: Promise<T>): Promise<T>;
} {
  let lastRecheck = Number.NEGATIVE_INFINITY;
  let waiting = 0;
  return {
    heard(from) {
      if (from !== baseUrl || waiting > 0 || now() - lastRecheck < RECHECK_EVERY_MS) return false;
      lastRecheck = now();
      return true;
    },
    checking(request) {
      waiting += 1;
      return request.finally(() => {
        waiting -= 1;
      });
    },
  };
}
