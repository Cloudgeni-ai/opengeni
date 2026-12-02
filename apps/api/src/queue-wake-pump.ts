import type { QueueWakeQueue, SessionListChangeSource } from "@opengeni/db";

/** The longest an idle pump waits between claims while database hints arrive. */
export const IDLE_QUEUE_CLAIM_MAX_MS = 10_000;
/**
 * The shortest gap between the end of one pass and a hint-driven next one, so
 * a steady stream of inserts doesn't make every replica claim back-to-back.
 */
export const QUEUE_WAKE_MIN_GAP_MS = 200;
/** A retry is claimed this long after it is due, for clock skew with the database. */
const RETRY_DUE_SLACK_MS = 250;
/** The most retry times a pump remembers; the earliest are kept. */
const MAX_RETRY_DUE_TIMES = 64;

type Timers = {
  setTimeout: (run: () => void, delayMs: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  now: () => number;
};

export type WakeablePumpPassContext = {
  /**
   * A retry this pass scheduled (an epoch-millisecond time or a Date): the
   * pump claims again by then, however long its idle wait has grown.
   */
  retryAt(at: number | Date): void;
};

export type WakeablePumpOptions = {
  /** The queues this pump drains; a hint for any of them wakes it. */
  queues: readonly QueueWakeQueue[];
  /** The database's LISTEN connection. Without one the pump claims every `intervalMs`. */
  source: Pick<SessionListChangeSource, "subscribeQueueWakes"> | undefined;
  /** The delay after a pass that found work, and while hints can't be heard. */
  intervalMs: number;
  /** The longest delay after empty passes while hints can be heard. */
  idleMaxMs?: number;
  /** The shortest gap before a hint-driven pass (default `QUEUE_WAKE_MIN_GAP_MS`). */
  minWakeGapMs?: number;
  /**
   * One pass. True when it found work or failed (the next pass then comes
   * after `intervalMs`); false when the queue was empty. Retries it schedules
   * are reported through `context.retryAt`.
   */
  pass: (context: WakeablePumpPassContext) => Promise<boolean>;
  timers?: Timers;
};

/**
 * A delivery pump that claims at its usual interval while it finds work and,
 * when idle, backs off (doubling up to `idleMaxMs`) as long as the database's
 * queue hints reach it. A hint, or the listener (re)connecting, runs a pass at
 * once (at least `minWakeGapMs` after the previous one), so new work starts no
 * later than it did with a fixed interval. A retry a pass scheduled is claimed
 * when it comes due. When the listener is down the pump claims every
 * `intervalMs`, as before. The idle cap bounds how late work that comes due
 * without a hint or a known retry time (another replica's retry, an expired
 * claim) can start.
 */
export function startWakeablePump(options: WakeablePumpOptions): () => Promise<void> {
  const timers: Timers = options.timers ?? {
    setTimeout: (run, delayMs) => setTimeout(run, delayMs),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
  };
  const intervalMs = options.intervalMs;
  const idleMaxMs = Math.max(intervalMs, options.idleMaxMs ?? IDLE_QUEUE_CLAIM_MAX_MS);
  const minWakeGapMs = Math.max(0, options.minWakeGapMs ?? QUEUE_WAKE_MIN_GAP_MS);
  let stopped = false;
  let heard = false;
  let running: Promise<void> | undefined;
  let again = false;
  let idleDelayMs = intervalMs;
  let nextDelayMs = intervalMs;
  let timer: unknown;
  let dueAt = Number.POSITIVE_INFINITY;
  let lastPassEndedAt = Number.NEGATIVE_INFINITY;
  /** Retry times passes reported, ascending. */
  let retryDue: number[] = [];

  const context: WakeablePumpPassContext = {
    retryAt(at) {
      const time = typeof at === "number" ? at : at.getTime();
      if (!Number.isFinite(time)) return;
      retryDue.push(time);
      retryDue.sort((a, b) => a - b);
      if (retryDue.length > MAX_RETRY_DUE_TIMES) retryDue.length = MAX_RETRY_DUE_TIMES;
    },
  };

  const schedule = (delayMs: number) => {
    if (stopped || running) return;
    delayMs = Math.max(0, delayMs);
    const at = timers.now() + delayMs;
    // A pending earlier pass stands.
    if (timer !== undefined && dueAt <= at) return;
    if (timer !== undefined) timers.clearTimeout(timer);
    dueAt = at;
    timer = timers.setTimeout(run, delayMs);
  };

  /** The delay before a hint-driven pass: at once, but not back-to-back. */
  const wakeDelay = () => Math.max(0, lastPassEndedAt + minWakeGapMs - timers.now());

  const run = () => {
    if (timer !== undefined) timers.clearTimeout(timer);
    timer = undefined;
    dueAt = Number.POSITIVE_INFINITY;
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    // This pass claims every retry already due.
    const startedAt = timers.now();
    retryDue = retryDue.filter((time) => time > startedAt);
    running = options
      .pass(context)
      .catch(() => true)
      .then((busy) => {
        idleDelayMs = busy || !heard ? intervalMs : Math.min(idleDelayMs * 2, idleMaxMs);
        nextDelayMs = busy || !heard ? intervalMs : idleDelayMs;
        const nextRetry = retryDue[0];
        if (nextRetry !== undefined) {
          nextDelayMs = Math.min(
            nextDelayMs,
            Math.max(minWakeGapMs, nextRetry + RETRY_DUE_SLACK_MS - timers.now()),
          );
        }
      })
      .finally(() => {
        running = undefined;
        lastPassEndedAt = timers.now();
        if (again) {
          again = false;
          schedule(wakeDelay());
        } else {
          schedule(nextDelayMs);
        }
      });
  };

  const wake = () => {
    idleDelayMs = intervalMs;
    if (running) again = true;
    else schedule(wakeDelay());
  };

  const release = options.source?.subscribeQueueWakes?.((event) => {
    if (event.type === "wake") {
      if (options.queues.includes(event.queue)) wake();
      return;
    }
    heard = event.type === "connected";
    // Connected: claim at once, for work queued while hints couldn't be heard.
    // Disconnected: back to the fixed interval.
    if (heard) wake();
    else {
      idleDelayMs = intervalMs;
      schedule(intervalMs);
    }
  });
  queueMicrotask(run);

  return async () => {
    stopped = true;
    release?.();
    if (timer !== undefined) timers.clearTimeout(timer);
    timer = undefined;
    await running;
  };
}
