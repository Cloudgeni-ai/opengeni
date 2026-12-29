/**
 * Names what blocked the event loop, and keeps bounded work from blocking it.
 *
 * A blocked loop runs no timer and answers no health check, so nothing can
 * report the block while it lasts. Instead, the code records which step it
 * is entering (`markEventLoopStep`) or runs a synchronous step inside
 * `trackEventLoopStep`, which costs one clock read and one array write, and a
 * timer that fires late (`installEventLoopBlockLog`) reads what was recorded
 * once the loop is free again.
 *
 * Step names are constants in the code. Never build one from user data, a
 * tool argument or a connector's tool name.
 */

/** How long one slice of `runInEventLoopSlices` holds the loop. */
export const EVENT_LOOP_SLICE_MS = 8;
const CHECK_INTERVAL_MS = 500;
const REPORT_BLOCK_MS = 2_000;
/** Recorded steps kept: enough to still hold the one before a block. */
const RECENT_STEPS = 64;

const recentNames: string[] = Array.from({ length: RECENT_STEPS }, () => "");
const recentTimes = new Float64Array(RECENT_STEPS);
let recentCount = 0;
let longestName = "";
let longestMs = 0;

function recordStep(step: string, at: number): void {
  const slot = recentCount % RECENT_STEPS;
  recentNames[slot] = step;
  recentTimes[slot] = at;
  recentCount += 1;
}

/** Record that `step` starts now; what it runs may be asynchronous. */
export function markEventLoopStep(step: string): void {
  recordStep(step, performance.now());
}

/** Run a synchronous step that can be long, and remember how long it took. */
export function trackEventLoopStep<T>(step: string, run: () => T): T {
  const startedAt = performance.now();
  recordStep(step, startedAt);
  try {
    return run();
  } finally {
    const durationMs = performance.now() - startedAt;
    // An inner step that took nearly all of an outer one names it better.
    if (durationMs > longestMs * 1.25) {
      longestName = step;
      longestMs = durationMs;
    }
  }
}

/** Sliced work waiting for its next slice, in order. */
const waiting: Array<() => void> = [];

function giveNextTurn(): void {
  const next = waiting.shift();
  if (waiting.length > 0) setImmediate(giveNextTurn);
  next?.();
}

/** Waits for a turn of the event loop that no other sliced work uses. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    if (waiting.push(resolve) === 1) setImmediate(giveNextTurn);
  });
}

/**
 * Run `work` to its end without holding the event loop: it yields often, and
 * whenever a slice is used up everything else gets a turn before it goes on.
 * Work that needs more than one slice takes turns, one slice per turn of the
 * loop, so many at once hold it about as long as one. Work that ends within
 * its first slice runs at once. Returns null when `signal` aborts first.
 */
export async function runInEventLoopSlices<T>(
  step: string,
  work: Generator<void, T, void>,
  options: { signal?: AbortSignal | undefined; sliceMs?: number } = {},
): Promise<T | null> {
  const sliceMs = options.sliceMs ?? EVENT_LOOP_SLICE_MS;
  const runSlice = (): IteratorResult<void, T> => {
    const until = performance.now() + sliceMs;
    for (;;) {
      const next = work.next();
      if (next.done || performance.now() >= until) return next;
    }
  };
  // The first slice runs at once, unless other work is already waiting.
  if (waiting.length > 0) await nextTurn();
  for (;;) {
    if (options.signal?.aborted) return null;
    const next = trackEventLoopStep(step, runSlice);
    if (next.done) return next.value;
    await nextTurn();
  }
}

export type EventLoopBlock = {
  blockedMs: number;
  /** CPU time of the process meanwhile: far below `blockedMs` means it was not running. */
  cpuMs: number;
  /** The tracked step that took most of the block, or null when none did. */
  step: string | null;
  stepMs: number;
  /** The step recorded last before the block began, and how long before it ended. */
  stepBefore: string | null;
  stepBeforeMs: number;
};

/** What was recorded for a block that ended at `now` and began after `since`. */
function describeBlock(now: number, since: number, blockedMs: number, cpuMs: number) {
  // Steps recorded after the block, before the timer ran, are newer than the
  // one that led to it: that one is followed by the longest silence.
  let stepBefore: string | null = null;
  let stepBeforeMs = 0;
  let silence = 0;
  let until = now;
  for (let back = 1; back <= Math.min(recentCount, RECENT_STEPS); back += 1) {
    const slot = (recentCount - back) % RECENT_STEPS;
    const at = recentTimes[slot]!;
    // Quiet time before `since` is an idle loop, not the block.
    const quiet = until - Math.max(at, since);
    if (quiet > silence) {
      silence = quiet;
      stepBefore = recentNames[slot]!;
      stepBeforeMs = now - at;
    }
    if (at < since) break;
    until = at;
  }
  const tracked = longestMs >= blockedMs / 2;
  return {
    blockedMs: Math.round(blockedMs),
    cpuMs: Math.round(cpuMs),
    step: tracked ? longestName : null,
    stepMs: tracked ? Math.round(longestMs) : 0,
    stepBefore,
    stepBeforeMs: Math.round(stepBeforeMs),
  } satisfies EventLoopBlock;
}

/** Watch the loop and report every block over `reportMs`. Returns a stop function. */
export function watchEventLoopBlocks(
  report: (block: EventLoopBlock) => void,
  options: { intervalMs?: number; reportMs?: number } = {},
): () => void {
  const intervalMs = options.intervalMs ?? CHECK_INTERVAL_MS;
  const reportMs = options.reportMs ?? REPORT_BLOCK_MS;
  let lastAt = performance.now();
  let lastCpu = process.cpuUsage();
  const timer = setInterval(() => {
    const now = performance.now();
    const cpu = process.cpuUsage();
    const blockedMs = now - lastAt - intervalMs;
    if (blockedMs >= reportMs) {
      const cpuMs = (cpu.user - lastCpu.user + cpu.system - lastCpu.system) / 1_000;
      try {
        report(describeBlock(now, lastAt, blockedMs, cpuMs));
      } catch {
        // A diagnostic never affects the process it watches.
      }
    }
    lastAt = now;
    lastCpu = cpu;
    longestName = "";
    longestMs = 0;
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Log every block over two seconds with the step that was running. */
export function installEventLoopBlockLog(options: {
  log: (message: string, attributes: Record<string, string | number>) => void;
}): () => void {
  return watchEventLoopBlocks((block) =>
    options.log("event loop was blocked", {
      eventLoopBlockedMs: block.blockedMs,
      eventLoopCpuMs: block.cpuMs,
      eventLoopStep: block.step ?? "unknown",
      eventLoopStepMs: block.stepMs,
      eventLoopStepBefore: block.stepBefore ?? "none",
      eventLoopStepBeforeMs: block.stepBeforeMs,
    }),
  );
}
