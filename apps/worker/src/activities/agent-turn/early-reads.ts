/** Older early answers are read again. Preparation normally needs a tenth of this. */
export const EARLY_READ_MAX_AGE_MS = 2_000;

type EarlyAnswer<T> = { startedAt: number; answer: Promise<{ value: T } | null> };

/**
 * One read that steps of turn preparation need, started as soon as its inputs
 * are known, so that steps in sequence do not each wait for their own round
 * trip.
 *
 * It never changes what a step sees go wrong, or how old an answer may be: an
 * early read that failed, or started more than {@link EARLY_READ_MAX_AGE_MS}
 * ago, is ignored and the step reads as if nothing had been started. So a
 * failure surfaces only at the step that needs the answer, from that step's
 * own read.
 *
 * Only for reads whose answer nothing in between changes for these steps.
 */
export class EarlyRead<T> {
  #early: EarlyAnswer<T> | null = null;

  constructor(
    private readonly read: () => Promise<T>,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** Starts the read, unless it already was. */
  start(): this {
    if (this.#early) return this;
    const early: EarlyAnswer<T> = {
      startedAt: this.now(),
      // Wrapped, so a read that throws at once is a failed read too.
      answer: (async () => ({ value: await this.read() }))().catch(() => null),
    };
    this.#early = early;
    // The turn holds its reads until it ends; no step uses an answer this old.
    setTimeout(() => (early.answer = Promise.resolve(null)), EARLY_READ_MAX_AGE_MS).unref();
    return this;
  }

  /** The early answer when there is a usable one, otherwise a read made now. */
  async take(): Promise<T> {
    const early = this.#early;
    if (early && this.now() - early.startedAt <= EARLY_READ_MAX_AGE_MS) {
      const answer = await early.answer;
      if (answer) return answer.value;
    }
    return await this.read();
  }
}

/**
 * Waits for every step of a group that runs together, then returns their
 * values, or throws the first failure in list order. So the failure reported
 * is the one the same steps in sequence would have reported, and none of them
 * is still running afterwards.
 */
export async function settledInOrder<T extends readonly unknown[]>(steps: {
  readonly [K in keyof T]: Promise<T[K]>;
}): Promise<T> {
  const settled = await Promise.allSettled(steps);
  for (const step of settled) if (step.status === "rejected") throw step.reason;
  return settled.map((step) => (step as PromiseFulfilledResult<unknown>).value) as unknown as T;
}
