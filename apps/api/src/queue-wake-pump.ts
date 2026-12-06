import {
  queueWakeTriggersInstalled,
  type Database,
  type QueueWakeQueue,
  type SessionListChangeSource,
} from "@opengeni/db";

/** The longest an idle pump waits between claims while database hints arrive. */
export const IDLE_QUEUE_CLAIM_MAX_MS = 10_000;
/**
 * The shortest gap between the end of one pass and a hint-driven next one, so
 * a steady stream of inserts doesn't make every replica claim back-to-back.
 */
export const QUEUE_WAKE_MIN_GAP_MS = 200;
/** A retry is claimed this long after it is due, for clock skew with the database. */
const RETRY_DUE_SLACK_MS = 250;
/** The most due times a pump remembers; the earliest are kept. */
const MAX_RETRY_DUE_TIMES = 1_024;
/**
 * How long a pump trusts its hint triggers' state before it looks again: a
 * missing trigger keeps the fixed interval until then, and a dropped one
 * (a rollback) is noticed within it.
 */
const HINT_TRIGGER_RECHECK_MS = 10 * 60_000;
/** Counts idle passes that found work no hint or due time announced: a writer without a hint. */
export const UNHINTED_WORK_METRIC = "opengeni_queue_pump_unhinted_work_total";

/** What started a pass. Only an `idle` pass that finds work points at a missing hint. */
type PassReason = "start" | "hint" | "due" | "busy" | "idle" | "deaf";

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
  /** The pump's name in metrics (default: its queues). */
  name?: string;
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
   * The shortest gap before a pass driven by a due time (a retry, or a hint
   * that work comes due later), default `minWakeGapMs`. Set to `intervalMs`
   * so many due times never claim more often than the fixed interval did.
   */
  dueGapMs?: number;
  /**
   * Up to this much more than `minWakeGapMs`, at random, before a hint-driven
   * pass that follows another closely, so replicas woken by the same hints
   * don't all claim at once. A hint after a quiet spell still claims at once.
   */
  wakeJitterMs?: number;
  /**
   * How long until work next comes due later (a retry, a settle delay), in
   * milliseconds by the database's clock, read when the listener connects or
   * reconnects. Due times arrive only as hints, so without this a pump that
   * (re)starts misses hints sent before and waits for its idle cap. Relative,
   * like a hint's `in`, so a replica clock that differs from the database's
   * can't drop or advance it. Zero or less is ignored: the pass on connecting
   * claims work already due.
   */
  earliestDueInMs?: () => Promise<number | null | undefined>;
  /** Counts passes that found work without a hint (`UNHINTED_WORK_METRIC`). */
  observability?:
    | {
        incrementCounter?(input: {
          name: string;
          help?: string;
          labels?: Record<string, string>;
        }): void;
      }
    | undefined;
  random?: () => number;
  /**
   * Whether this pump's hints are installed. While false (or failing) the
   * pump claims every `intervalMs`, as if it couldn't hear hints.
   */
  hintsReady?: () => Promise<boolean>;
  /**
   * One pass. True when it found work, "failed" when it failed (either way the
   * next pass comes after `intervalMs`); false when the queue was empty.
   * Retries it schedules are reported through `context.retryAt`.
   */
  pass: (context: WakeablePumpPassContext) => Promise<boolean | "failed">;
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
  const dueGapMs = Math.max(0, options.dueGapMs ?? minWakeGapMs);
  const wakeJitterMs = Math.max(0, options.wakeJitterMs ?? 0);
  const random = options.random ?? Math.random;
  const pumpName = options.name ?? options.queues.join(",");
  let stopped = false;
  let heard = false;
  let running: Promise<void> | undefined;
  let again = false;
  let idleDelayMs = intervalMs;
  let nextDelayMs = intervalMs;
  let timer: unknown;
  let dueAt = Number.POSITIVE_INFINITY;
  let lastPassEndedAt = Number.NEGATIVE_INFINITY;
  let wakeGapMs = minWakeGapMs;
  let timerReason: PassReason = "start";
  let seeding = 0;
  /** Retry times passes reported, ascending. */
  let retryDue: number[] = [];

  const context: WakeablePumpPassContext = {
    retryAt(at) {
      remember(typeof at === "number" ? at : at.getTime());
    },
  };

  function remember(time: number) {
    if (!Number.isFinite(time)) return;
    retryDue.push(time);
    retryDue.sort((a, b) => a - b);
    if (retryDue.length > MAX_RETRY_DUE_TIMES) retryDue.length = MAX_RETRY_DUE_TIMES;
  }

  const schedule = (delayMs: number, reason: PassReason) => {
    if (stopped || running) return;
    // Never longer than the idle cap: a due time far away is met by the
    // regular cadence, and timers can't wait past 2^31 ms.
    delayMs = Math.min(Math.max(0, delayMs), idleMaxMs);
    const at = timers.now() + delayMs;
    // A pending earlier pass stands.
    if (timer !== undefined && dueAt <= at) return;
    if (timer !== undefined) timers.clearTimeout(timer);
    dueAt = at;
    timerReason = reason;
    timer = timers.setTimeout(() => run(timerReason), delayMs);
  };

  /** The delay before a hint-driven pass: at once, but not back-to-back. */
  const wakeDelay = () => Math.max(0, lastPassEndedAt + wakeGapMs - timers.now());
  /** The delay before a pass for work due at `at`. */
  const dueDelay = (at: number) =>
    Math.max(lastPassEndedAt + dueGapMs - timers.now(), at + RETRY_DUE_SLACK_MS - timers.now());

  const run = (reason: PassReason) => {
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
    let nextReason: PassReason = "busy";
    running = options
      .pass(context)
      .catch(() => "failed" as const)
      .then(async (outcome) => {
        const busy = outcome !== false;
        if (outcome === true && reason === "idle") {
          options.observability?.incrementCounter?.({
            name: UNHINTED_WORK_METRIC,
            help: "Idle queue pump passes that found work no database hint announced.",
            labels: { pump: pumpName },
          });
        }
        const listening =
          heard && (options.hintsReady ? await options.hintsReady().catch(() => false) : true);
        idleDelayMs = busy || !listening ? intervalMs : Math.min(idleDelayMs * 2, idleMaxMs);
        nextDelayMs = busy || !listening ? intervalMs : idleDelayMs;
        nextReason = busy ? "busy" : listening ? "idle" : "deaf";
      })
      .finally(() => {
        running = undefined;
        lastPassEndedAt = timers.now();
        wakeGapMs = minWakeGapMs + (wakeJitterMs > 0 ? random() * wakeJitterMs : 0);
        if (again) {
          again = false;
          schedule(wakeDelay(), "hint");
        } else {
          schedule(nextDelayMs, nextReason);
        }
        const nextDue = retryDue[0];
        if (nextDue !== undefined) schedule(dueDelay(nextDue), "due");
      });
  };

  const wake = () => {
    idleDelayMs = intervalMs;
    if (running) again = true;
    else schedule(wakeDelay(), "hint");
  };

  /** Work comes due in `inMs`: claim then, without resetting the idle back-off. */
  const wakeLater = (inMs: number) => {
    const at = timers.now() + inMs;
    remember(at);
    // A running pass schedules from the remembered times when it ends.
    if (!running) schedule(dueDelay(at), "due");
  };

  /** Remembers when work next comes due, which hints sent while not listening announced. */
  const seed = () => {
    if (!options.earliestDueInMs) return;
    const attempt = (seeding += 1);
    void options
      .earliestDueInMs()
      .then((inMs) => {
        if (stopped || attempt !== seeding || inMs === null || inMs === undefined) return;
        if (!Number.isFinite(inMs) || inMs <= 0) return;
        wakeLater(inMs);
      })
      .catch(() => undefined);
  };

  const release = options.source?.subscribeQueueWakes?.((event) => {
    if (event.type === "wake") {
      if (!options.queues.includes(event.queue)) return;
      if (event.inMs !== undefined && event.inMs > 0) wakeLater(event.inMs);
      else wake();
      return;
    }
    heard = event.type === "connected";
    // Connected: claim at once, for work queued while hints couldn't be heard,
    // and remember when later work comes due. Disconnected: back to the fixed interval.
    if (heard) {
      wake();
      seed();
    } else {
      idleDelayMs = intervalMs;
      schedule(intervalMs, "deaf");
    }
  });
  queueMicrotask(() => run("start"));

  return async () => {
    stopped = true;
    release?.();
    if (timer !== undefined) timers.clearTimeout(timer);
    timer = undefined;
    await running;
  };
}

const hintTriggerChecks = new WeakMap<
  object,
  Map<string, { installed: boolean; checkedAt: number }>
>();

/**
 * A pump's `hintsReady`: true while all its hint triggers are installed,
 * false while any is missing or the probe fails, asked again every ten
 * minutes. A binary can start before its migration has run, and a rollback
 * can drop the triggers under a running one.
 */
export function queueWakeTriggersReady(
  db: Database,
  triggers: readonly string[],
  now: () => number = Date.now,
): () => Promise<boolean> {
  // Without a database there is nothing to hear.
  if (typeof db !== "object" || db === null) return async () => false;
  const key = [...triggers].sort().join(",");
  let checks = hintTriggerChecks.get(db as object);
  if (!checks) hintTriggerChecks.set(db as object, (checks = new Map()));
  const known = checks;
  return async () => {
    const last = known.get(key);
    if (last && now() - last.checkedAt < HINT_TRIGGER_RECHECK_MS) return last.installed;
    const installed = (await queueWakeTriggersInstalled(db, triggers)) === true;
    known.set(key, { installed, checkedAt: now() });
    return installed;
  };
}
