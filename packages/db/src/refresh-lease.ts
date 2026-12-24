/**
 * How long a claim stays exclusive without being renewed: how soon a process
 * that died is replaced, and how long a holder that loses the database can
 * still store the only copy of the new token. Losing that token costs a new
 * sign-in; the wait costs only requests whose access token has run out.
 */
export const REFRESH_LEASE_MS = 60_000;

/** How often a living holder renews its claim. */
export const REFRESH_LEASE_RENEW_MS = 5_000;

/**
 * An answer that could not be stored is stored again until this long before
 * the last confirmed claim or renewal runs out, so nobody else can claim while
 * its holder still tries.
 */
const REFRESH_LEASE_MARGIN_MS = 5_000;

/** The provider call ends at most this long after the claim began, well inside the lease. */
export const REFRESH_EXCHANGE_DEADLINE_MS = 30_000;

const FIRST_POLL_MS = 100;
const MAX_POLL_MS = 1_000;
const KEEP_TICK_MS = 250;

/** The attempt this request would have shared failed; the next use tries again. */
export class ConnectionRefreshNotAttemptedError extends Error {
  constructor() {
    super("Another refresh of this connection just failed");
    this.name = "ConnectionRefreshNotAttemptedError";
  }
}

export type RefreshLeaseClaim<Lease, Refusal> =
  | { status: "claimed"; lease: Lease }
  /** Somebody is asking the provider now. */
  | { status: "held"; failures?: number }
  /** An attempt just failed; nobody asks again before the pause is over. */
  | { status: "paused" }
  /** The attempt this request waited for failed. */
  | { status: "failed" }
  /** This request may not or need not refresh. */
  | { status: "refused"; reason: Refusal };

/** Each step is one short transaction of its own, except the provider call. */
export type RefreshLeaseSteps<Lease, Refusal, Exchanged> = {
  /** `failuresBefore`: the failures counted when this request first had to wait. */
  claim: (failuresBefore: number | undefined) => Promise<RefreshLeaseClaim<Lease, Refusal>>;
  /**
   * The provider call. Runs outside any transaction and must stop on `signal`.
   * With more than one request, call `beforeSend` right before each: it throws
   * once the deadline has passed, also when this process was frozen and
   * `signal` had no chance to abort yet.
   */
  exchange: (lease: Lease, signal: AbortSignal, beforeSend: () => void) => Promise<Exchanged>;
  /** Extends the claim by REFRESH_LEASE_MS; false once the row no longer carries it. */
  renew: (lease: Lease) => Promise<boolean>;
  /** Stores the answer only while the row still carries `lease`; says whether it did. */
  record: (lease: Lease, exchanged: Exchanged) => Promise<boolean>;
  /** Gives the lease back unstored. If this fails too, the lease simply runs out. */
  release: (lease: Lease, outcome: "failed" | "superseded") => Promise<unknown>;
};

/**
 * Exchange a rotating refresh token in one process at a time, holding no
 * database connection while the provider answers.
 *
 * The claim writes an owner, a new generation and an expiry on the
 * connection's row, and the holder keeps moving that expiry until the
 * provider answers (keepLease). The provider is called after that commits, and the answer
 * is stored only while the row still carries this owner and generation. Others
 * poll in short transactions of their own, and fail along with the attempt
 * they waited for, so an outage never makes a queue of requests ask the
 * provider one after another.
 *
 * What happens to the lease afterwards:
 * - stored: cleared by the write itself;
 * - refused, no answer, or an unreadable one: released with a short pause
 *   (1, 2, 4, at most 8 seconds) before the token may be sent again. Without
 *   an answer nobody holds a successor of the token, so trying again can only
 *   save the sign-in;
 * - the answer could not be stored: tried again while the lease lasts (up to
 *   55 seconds), since only this process holds the new token;
 * - the process died: nobody renews the lease, so it runs out within
 *   REFRESH_LEASE_MS and the next use claims it. If the process was only
 *   frozen, its answer is still stored unless somebody else has claimed.
 *
 * `wait: false` is for a caller whose access token still works: it gets
 * ConnectionRefreshNotAttemptedError instead of waiting for another request's
 * attempt or for the pause after a failed one.
 */
export async function runRefreshLease<Lease, Refusal, Exchanged>(
  steps: RefreshLeaseSteps<Lease, Refusal, Exchanged>,
  options: { wait?: boolean } = {},
): Promise<
  | { status: "completed"; recorded: boolean; exchanged: Exchanged }
  | { status: "refused"; reason: Refusal }
> {
  let pollMs = FIRST_POLL_MS;
  let failuresBefore: number | undefined;
  for (;;) {
    const startedAt = performance.now();
    const claim = await steps.claim(failuresBefore);
    if (claim.status === "refused") return claim;
    if (claim.status === "failed") throw new ConnectionRefreshNotAttemptedError();
    if (claim.status === "claimed") return await settle(steps, claim.lease, startedAt);
    if (options.wait === false) throw new ConnectionRefreshNotAttemptedError();
    if (claim.status === "held") failuresBefore ??= claim.failures;
    await sleep(pollMs * (0.5 + Math.random() / 2));
    pollMs = Math.min(pollMs * 2, MAX_POLL_MS);
  }
}

async function settle<Lease, Refusal, Exchanged>(
  steps: RefreshLeaseSteps<Lease, Refusal, Exchanged>,
  lease: Lease,
  startedAt: number,
): Promise<{ status: "completed"; recorded: boolean; exchanged: Exchanged }> {
  const release = (outcome: "failed" | "superseded") =>
    steps.release(lease, outcome).catch(() => undefined);
  const keeper = keepLease(() => steps.renew(lease), startedAt);
  let exchanged: Exchanged;
  try {
    exchanged = await steps.exchange(lease, keeper.signal, keeper.beforeSend);
  } catch (error) {
    await release("failed");
    throw error;
  } finally {
    keeper.stop();
  }
  for (let waitMs = FIRST_POLL_MS; ; waitMs = Math.min(waitMs * 2, MAX_POLL_MS)) {
    let recorded: boolean;
    try {
      recorded = await steps.record(lease, exchanged);
    } catch (error) {
      if (performance.now() + waitMs >= keeper.runsOutAt() - REFRESH_LEASE_MARGIN_MS) throw error;
      await sleep(waitMs);
      continue;
    }
    // Refused because somebody signed in again: that credential needs no lease.
    if (!recorded) await release("superseded");
    return { status: "completed", recorded, exchanged };
  }
}

/**
 * Renews the claim until the provider has answered. `signal` ends the provider
 * call at its deadline: once the lease has run out, somebody else may send the
 * same refresh token.
 */
function keepLease(renew: () => Promise<boolean>, claimedAt: number) {
  const abort = new AbortController();
  // Counted from before each write was sent, so never past the stored expiry.
  let confirmedAt = claimedAt;
  let askedAt = claimedAt;
  let waiting = false;
  let carried = true;
  const tick = () => {
    const now = performance.now();
    if (now - claimedAt >= REFRESH_EXCHANGE_DEADLINE_MS)
      abort.abort(new DOMException("The provider didn't answer in time", "TimeoutError"));
    if (!carried || waiting || now - askedAt < REFRESH_LEASE_RENEW_MS) return;
    waiting = true;
    askedAt = now;
    void renew()
      .then((held) => {
        if (held) confirmedAt = now;
        // A newer sign-in or another holder: nothing of this one to keep.
        else carried = false;
      })
      // Asked again a renewal interval later.
      .catch(() => undefined)
      .finally(() => (waiting = false));
  };
  const timer = setInterval(tick, KEEP_TICK_MS);
  return {
    signal: abort.signal,
    beforeSend: () => {
      tick();
      abort.signal.throwIfAborted();
    },
    stop: () => clearInterval(timer),
    runsOutAt: () => confirmedAt + REFRESH_LEASE_MS,
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
