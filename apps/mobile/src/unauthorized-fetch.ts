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

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<{ status: number }>;

/**
 * The fetch for an account's client on `baseUrl`. A screen's requests report
 * a 401, which re-checks the account; the account's own checks don't, so a
 * check answered 401 decides by itself and never starts another check.
 */
export function accountFetch<F extends Fetch>(
  fetchImpl: F,
  baseUrl: string,
  token: string | null | undefined,
  purpose: "screens" | "check",
): F {
  return token && purpose === "screens"
    ? watchUnauthorized(fetchImpl, () => noteUnauthorized(baseUrl))
    : fetchImpl;
}

/** How often a 401 may start a new check of the account, at most. */
export const RECHECK_EVERY_MS = 10_000;

/**
 * What a failed check of the account does. A 401 is the server refusing the
 * very token checked, so it signs the account out even when a newer check has
 * begun since (else, on a slow network, re-checks that keep superseding each
 * other would never sign it out), as long as that token is still the one in
 * use and no check of it begun later has passed. Any other failure is
 * retried, by the latest check only.
 */
export function afterFailedCheck(failure: {
  unauthorized: boolean;
  latest: boolean;
  tokenInUse: boolean;
  newerCheckPassed: boolean;
}): "signOut" | "retry" | "ignore" {
  if (failure.unauthorized) {
    return failure.tokenInUse && !failure.newerCheckPassed ? "signOut" : "ignore";
  }
  return failure.latest ? "retry" : "ignore";
}

export interface RecheckTimers {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

const realTimers: RecheckTimers = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/**
 * Re-check the account when a request to `baseUrl` is answered 401, at most
 * every {@link RECHECK_EVERY_MS}. A 401 heard sooner isn't dropped: it
 * re-checks once when the interval ends, so one heard while a check was
 * passing on a sign-in that ended meanwhile still signs it out.
 */
export function unauthorizedRechecks(
  baseUrl: string,
  recheck: () => void,
  timers: RecheckTimers = realTimers,
): { heard(from: string): void; stop(): void } {
  let lastRecheck = Number.NEGATIVE_INFINITY;
  let waiting: unknown = null;
  const run = () => {
    waiting = null;
    lastRecheck = timers.now();
    recheck();
  };
  return {
    heard(from) {
      if (from !== baseUrl || waiting !== null) return;
      const wait = lastRecheck + RECHECK_EVERY_MS - timers.now();
      if (wait <= 0) run();
      else waiting = timers.setTimeout(run, wait);
    },
    stop() {
      if (waiting !== null) timers.clearTimeout(waiting);
      waiting = null;
    },
  };
}
