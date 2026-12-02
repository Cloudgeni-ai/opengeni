import type { QueueWakeQueue, SessionListChangeSource } from "@opengeni/db";

/** The longest an idle pump waits between claims while database hints arrive. */
export const IDLE_QUEUE_CLAIM_MAX_MS = 10_000;

type Timers = {
  setTimeout: (run: () => void, delayMs: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  now: () => number;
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
  /**
   * One pass. True when it found work or failed (the next pass then comes
   * after `intervalMs`); false when the queue was empty.
   */
  pass: () => Promise<boolean>;
  timers?: Timers;
};

/**
 * A delivery pump that claims at its usual interval while it finds work and,
 * when idle, backs off (doubling up to `idleMaxMs`) as long as the database's
 * queue hints reach it. A hint, or the listener (re)connecting, runs a pass at
 * once, so new work starts no later than it did with a fixed interval. When
 * the listener is down the pump claims every `intervalMs`, as before. The
 * idle cap bounds how late a retry that comes due without a hint can start.
 */
export function startWakeablePump(options: WakeablePumpOptions): () => Promise<void> {
  const timers: Timers = options.timers ?? {
    setTimeout: (run, delayMs) => setTimeout(run, delayMs),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
  };
  const intervalMs = options.intervalMs;
  const idleMaxMs = Math.max(intervalMs, options.idleMaxMs ?? IDLE_QUEUE_CLAIM_MAX_MS);
  let stopped = false;
  let heard = false;
  let running: Promise<void> | undefined;
  let again = false;
  let nextDelayMs = intervalMs;
  let timer: unknown;
  let dueAt = Number.POSITIVE_INFINITY;

  const schedule = (delayMs: number) => {
    if (stopped || running) return;
    const at = timers.now() + delayMs;
    // A pending earlier pass stands.
    if (timer !== undefined && dueAt <= at) return;
    if (timer !== undefined) timers.clearTimeout(timer);
    dueAt = at;
    timer = timers.setTimeout(run, delayMs);
  };

  const run = () => {
    if (timer !== undefined) timers.clearTimeout(timer);
    timer = undefined;
    dueAt = Number.POSITIVE_INFINITY;
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = options
      .pass()
      .catch(() => true)
      .then((busy) => {
        nextDelayMs = busy || !heard ? intervalMs : Math.min(nextDelayMs * 2, idleMaxMs);
      })
      .finally(() => {
        running = undefined;
        if (again) {
          again = false;
          schedule(0);
        } else {
          schedule(nextDelayMs);
        }
      });
  };

  const wake = () => {
    nextDelayMs = intervalMs;
    if (running) again = true;
    else schedule(0);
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
      nextDelayMs = intervalMs;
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
