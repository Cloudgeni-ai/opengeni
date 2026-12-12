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

/** One check of the account's sign-in, from {@link AccountChecks.begin}. */
export interface AccountCheck {
  id: number;
  token: string;
  /** When it began (ms since epoch). */
  at: number;
}

export interface AccountChecks {
  begin(token: string): AccountCheck;
  /** It passed: whether it is still the latest, so its answers apply. */
  passed(check: AccountCheck): boolean;
  /**
   * It failed: a 401 signs the account out, any other failure is retried, or
   * nothing. `tokenInUse` says whether the token it checked is still the one
   * in use.
   */
  failed(
    check: AccountCheck,
    failure: { unauthorized: boolean; tokenInUse: boolean },
  ): "signOut" | "retry" | "ignore";
  isLatest(check: AccountCheck): boolean;
}

/**
 * The checks of an account's sign-in, which overlap (foreground, pull to
 * refresh, re-checks after a 401). Only the latest one's answers apply, so a
 * slow older one never brings back stale lists. A 401 is the server refusing
 * the very token checked: it signs the account out even when a newer check has
 * begun since (else, on a slow network, re-checks that keep superseding each
 * other would never sign it out), unless that token is no longer in use or a
 * check of it begun later has passed. A sign-out also ends the checks still
 * waiting, so none of them can undo it or vouch for the token.
 */
export function accountChecks(now: () => number = Date.now): AccountChecks {
  let latest = 0;
  // The newest passed check of each token (a late pass for one account never
  // hides another's).
  const lastPassed = new Map<string, number>();
  return {
    begin(token) {
      latest += 1;
      return { id: latest, token, at: now() };
    },
    passed(check) {
      if ((lastPassed.get(check.token) ?? 0) < check.id) lastPassed.set(check.token, check.id);
      return check.id === latest;
    },
    failed(check, failure) {
      if (!failure.unauthorized) return check.id === latest ? "retry" : "ignore";
      const newerPassed = (lastPassed.get(check.token) ?? 0) > check.id;
      if (!failure.tokenInUse || newerPassed) return "ignore";
      latest += 1;
      return "signOut";
    },
    isLatest(check) {
      return check.id === latest;
    },
  };
}
