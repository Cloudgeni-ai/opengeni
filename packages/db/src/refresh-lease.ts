/** How long one claim stays exclusive unless it is settled earlier. */
export const REFRESH_LEASE_MS = 60_000;

/**
 * The provider is never asked later than this after the claim began, and its
 * answer is not awaited longer. Well under the lease, so a claim that expired
 * has no request of its own left in flight.
 */
export const REFRESH_EXCHANGE_DEADLINE_MS = 30_000;

/** Until when an answer that arrived but could not be stored is stored again. */
const RECORD_DEADLINE_MS = REFRESH_LEASE_MS - 5_000;

const FIRST_POLL_MS = 100;
const MAX_POLL_MS = 1_000;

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
  /** The provider call. Runs outside any transaction and must stop on `signal`. */
  exchange: (lease: Lease, signal: AbortSignal) => Promise<Exchanged>;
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
 * connection's row. The provider is called after that commits, and the answer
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
 * - the answer could not be stored: tried again while the lease lasts, since
 *   only this process holds the new token;
 * - the process died: the lease expires and the next use claims it. The dead
 *   claim can no longer store anything (owner and generation) or be waiting
 *   for the provider (REFRESH_EXCHANGE_DEADLINE_MS).
 *
 * `waitThroughPause: false` is for a caller whose access token still works: it
 * gets ConnectionRefreshNotAttemptedError during a pause instead of waiting.
 */
export async function runRefreshLease<Lease, Refusal, Exchanged>(
  steps: RefreshLeaseSteps<Lease, Refusal, Exchanged>,
  options: { waitThroughPause?: boolean } = {},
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
    if (claim.status === "held") failuresBefore ??= claim.failures;
    else if (options.waitThroughPause === false) throw new ConnectionRefreshNotAttemptedError();
    await sleep(pollMs * (0.5 + Math.random() / 2));
    pollMs = Math.min(pollMs * 2, MAX_POLL_MS);
  }
}

async function settle<Lease, Refusal, Exchanged>(
  steps: RefreshLeaseSteps<Lease, Refusal, Exchanged>,
  lease: Lease,
  startedAt: number,
): Promise<{ status: "completed"; recorded: boolean; exchanged: Exchanged }> {
  // Counted from before the claim, so never from later than the lease itself.
  const elapsed = () => performance.now() - startedAt;
  const release = (outcome: "failed" | "superseded") =>
    steps.release(lease, outcome).catch(() => undefined);
  const signal = AbortSignal.timeout(
    Math.max(0, Math.floor(REFRESH_EXCHANGE_DEADLINE_MS - elapsed())),
  );
  let exchanged: Exchanged;
  try {
    exchanged = await steps.exchange(lease, signal);
  } catch (error) {
    await release("failed");
    throw error;
  }
  for (let waitMs = FIRST_POLL_MS; ; waitMs = Math.min(waitMs * 2, MAX_POLL_MS)) {
    let recorded: boolean;
    try {
      recorded = await steps.record(lease, exchanged);
    } catch (error) {
      if (elapsed() + waitMs >= RECORD_DEADLINE_MS) throw error;
      await sleep(waitMs);
      continue;
    }
    // Refused because somebody signed in again: that credential needs no lease.
    if (!recorded) await release("superseded");
    return { status: "completed", recorded, exchanged };
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
