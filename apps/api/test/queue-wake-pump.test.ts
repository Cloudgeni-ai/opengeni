import { describe, expect, test } from "bun:test";
import type { QueueWakeNotification } from "@opengeni/db";
import { queueWakeTriggersReady, startWakeablePump } from "../src/queue-wake-pump";

/** A manual clock: timers fire only when the test advances time. */
function manualTimers() {
  let now = 0;
  let nextId = 0;
  const pending = new Map<number, { at: number; run: () => void }>();
  return {
    timers: {
      setTimeout: (run: () => void, delayMs: number) => {
        nextId += 1;
        pending.set(nextId, { at: now + delayMs, run });
        return nextId;
      },
      clearTimeout: (handle: unknown) => void pending.delete(handle as number),
      now: () => now,
    },
    /** Moves time forward, firing each due timer and letting its pass settle. */
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        await settle();
        const due = [...pending.entries()]
          .filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].run();
      }
      now = end;
      await settle();
    },
  };
}

async function settle() {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
}

function hintSource() {
  let listener: ((event: QueueWakeNotification) => void) | undefined;
  return {
    source: {
      subscribeQueueWakes(next: (event: QueueWakeNotification) => void) {
        listener = next;
        next({ type: "disconnected" });
        return () => {
          listener = undefined;
        };
      },
    },
    emit: (event: QueueWakeNotification) => listener?.(event),
  };
}

describe("wakeable delivery pumps", () => {
  test("an idle pump that hears hints claims far less than once a second", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    let passes = 0;
    const stop = startWakeablePump({
      queues: ["native_push"],
      source: hints.source,
      intervalMs: 1_000,
      idleMaxMs: 10_000,
      timers: clock.timers,
      pass: async () => {
        passes += 1;
        return false;
      },
    });
    hints.emit({ type: "connected" });
    await clock.advance(60_000);
    // 1 s, 2 s, 4 s, 8 s, then every 10 s: about 9 claims a minute, not 60.
    expect(passes).toBeLessThanOrEqual(10);
    expect(passes).toBeGreaterThanOrEqual(6);
    await stop();
  });

  test("a hint claims at once, however long the idle wait has grown", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    const passAt: number[] = [];
    const stop = startWakeablePump({
      queues: ["slack_interaction", "slack_app_home"],
      source: hints.source,
      intervalMs: 1_000,
      timers: clock.timers,
      pass: async () => {
        passAt.push(clock.timers.now());
        return false;
      },
    });
    hints.emit({ type: "connected" });
    await clock.advance(30_000);
    const before = passAt.length;
    await clock.advance(3_000);
    hints.emit({ type: "wake", queue: "slack_app_home" });
    await clock.advance(0);
    expect(passAt.length).toBe(before + 1);
    expect(passAt.at(-1)).toBe(33_000);
    // Another queue's hint doesn't wake it.
    hints.emit({ type: "wake", queue: "native_push" });
    await clock.advance(0);
    expect(passAt.length).toBe(before + 1);
    await stop();
  });

  test("while work keeps coming, or hints can't be heard, it claims every interval", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    let busy = true;
    let passes = 0;
    const stop = startWakeablePump({
      queues: ["memory_slack"],
      source: hints.source,
      intervalMs: 1_000,
      timers: clock.timers,
      pass: async () => {
        passes += 1;
        return busy;
      },
    });
    hints.emit({ type: "connected" });
    await clock.advance(10_000);
    expect(passes).toBeGreaterThanOrEqual(10);
    busy = false;
    hints.emit({ type: "disconnected" });
    passes = 0;
    await clock.advance(10_000);
    expect(passes).toBe(10);
    await stop();
  });

  test("without a listener it claims every interval, as before", async () => {
    const clock = manualTimers();
    let passes = 0;
    const stop = startWakeablePump({
      queues: ["temporal_schedule_cleanup"],
      source: undefined,
      intervalMs: 1_000,
      timers: clock.timers,
      pass: async () => {
        passes += 1;
        return false;
      },
    });
    await clock.advance(10_000);
    expect(passes).toBe(11);
    await stop();
    await clock.advance(10_000);
    expect(passes).toBe(11);
  });

  test("a failed pass retries at the interval", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    let passes = 0;
    const stop = startWakeablePump({
      queues: ["native_push"],
      source: hints.source,
      intervalMs: 1_000,
      timers: clock.timers,
      pass: async () => {
        passes += 1;
        throw new Error("connection lost");
      },
    });
    hints.emit({ type: "connected" });
    await clock.advance(5_000);
    expect(passes).toBeGreaterThanOrEqual(5);
    await stop();
  });

  test("a retry a pass scheduled is claimed when it comes due, not at the idle wait", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    const passAt: number[] = [];
    let scheduled = false;
    const stop = startWakeablePump({
      queues: ["native_push"],
      source: hints.source,
      intervalMs: 1_000,
      idleMaxMs: 10_000,
      timers: clock.timers,
      pass: async (context) => {
        passAt.push(clock.timers.now());
        // At 40 s a send fails and is retried 8 s later.
        if (!scheduled && clock.timers.now() >= 40_000) {
          scheduled = true;
          context.retryAt(clock.timers.now() + 8_000);
          return true;
        }
        return false;
      },
    });
    hints.emit({ type: "connected" });
    await clock.advance(40_000);
    hints.emit({ type: "wake", queue: "native_push" });
    await clock.advance(0);
    expect(passAt.at(-1)).toBe(40_000);
    await clock.advance(20_000);
    // Backing off (41 s, 43 s, 47 s, ...), it still claims the retry at 48 s.
    expect(passAt.some((at) => at >= 48_000 && at <= 48_500)).toBe(true);
    await stop();
  });

  test("hints in a steady stream are spaced, not claimed back-to-back", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    const passAt: number[] = [];
    const stop = startWakeablePump({
      queues: ["memory_slack"],
      source: hints.source,
      intervalMs: 1_000,
      minWakeGapMs: 200,
      timers: clock.timers,
      pass: async () => {
        passAt.push(clock.timers.now());
        return false;
      },
    });
    hints.emit({ type: "connected" });
    await clock.advance(20_000);
    const before = passAt.length;
    // A hint every 10 ms for one second.
    for (let i = 0; i < 100; i += 1) {
      hints.emit({ type: "wake", queue: "memory_slack" });
      await clock.advance(10);
    }
    const during = passAt.slice(before);
    // The first hint claims at once; the rest at most every 200 ms.
    expect(during[0]).toBe(20_000);
    expect(during.length).toBeLessThanOrEqual(6);
    for (let i = 1; i < during.length; i += 1) {
      expect(during[i]! - during[i - 1]!).toBeGreaterThanOrEqual(200);
    }
    await stop();
  });

  test("a hint that work comes due later claims when it is due, keeping the idle back-off", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    const passAt: number[] = [];
    const stop = startWakeablePump({
      queues: ["event_trigger"],
      source: hints.source,
      intervalMs: 2_000,
      idleMaxMs: 60_000,
      dueGapMs: 2_000,
      timers: clock.timers,
      pass: async () => {
        passAt.push(clock.timers.now());
        return false;
      },
    });
    hints.emit({ type: "connected" });
    await clock.advance(200_000);
    const before = passAt.length;
    // An event matched: its automation is due after a 3 s settle delay.
    hints.emit({ type: "wake", queue: "event_trigger", inMs: 3_000 });
    await clock.advance(10_000);
    const after = passAt.slice(before);
    // Not at once: when due (plus the clock-skew slack).
    expect(after[0]).toBe(203_250);
    expect(after.length).toBe(1);
    // It stays backed off: the next pass is the idle cap, not 2 s later.
    await clock.advance(60_000);
    expect(passAt.slice(before).length).toBeLessThanOrEqual(2);
    await stop();
  });

  test("many due times claim no more often than the due gap", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    const passAt: number[] = [];
    const stop = startWakeablePump({
      queues: ["event_subscription"],
      source: hints.source,
      intervalMs: 5_000,
      idleMaxMs: 60_000,
      dueGapMs: 5_000,
      timers: clock.timers,
      pass: async () => {
        passAt.push(clock.timers.now());
        return false;
      },
    });
    hints.emit({ type: "connected" });
    await clock.advance(200_000);
    const before = passAt.length;
    // 300 subscriptions each due at a different time over the next 30 s.
    for (let i = 0; i < 300; i += 1)
      hints.emit({ type: "wake", queue: "event_subscription", inMs: 100 * (i + 1) });
    await clock.advance(40_000);
    const during = passAt.slice(before);
    for (let i = 1; i < during.length; i += 1) {
      expect(during[i]! - during[i - 1]!).toBeGreaterThanOrEqual(5_000);
    }
    // Each is claimed no later than the old 5 s timer would have.
    expect(during[0]).toBeLessThanOrEqual(200_000 + 100 + 5_000);
    expect(during.at(-1)).toBeGreaterThanOrEqual(230_000);
    expect(during.at(-1)).toBeLessThanOrEqual(230_000 + 5_250);
    await stop();
  });

  test("a due time beyond the idle cap waits for the regular cadence", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    const delays: number[] = [];
    const passAt: number[] = [];
    const timers = {
      ...clock.timers,
      setTimeout: (run: () => void, delayMs: number) => {
        delays.push(delayMs);
        return clock.timers.setTimeout(run, delayMs);
      },
    };
    const stop = startWakeablePump({
      queues: ["usage_maintenance"],
      source: hints.source,
      intervalMs: 2_000,
      idleMaxMs: 60_000,
      timers,
      pass: async () => {
        passAt.push(clock.timers.now());
        return false;
      },
    });
    hints.emit({ type: "connected" });
    // An allowance period ends in 40 days: no timer may overflow.
    hints.emit({ type: "wake", queue: "usage_maintenance", inMs: 40 * 86_400_000 });
    await clock.advance(600_000);
    expect(Math.max(...delays)).toBeLessThanOrEqual(60_000);
    expect(passAt.length).toBeLessThanOrEqual(20);
    await stop();
  });

  test("until its hint triggers are installed it claims every interval", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    let ready = false;
    let passes = 0;
    const stop = startWakeablePump({
      queues: ["workspace_webhook"],
      source: hints.source,
      intervalMs: 2_000,
      idleMaxMs: 60_000,
      hintsReady: async () => ready,
      timers: clock.timers,
      pass: async () => {
        passes += 1;
        return false;
      },
    });
    // Listening, but the migration hasn't run: nothing would hint.
    hints.emit({ type: "connected" });
    await clock.advance(60_000);
    expect(passes).toBeGreaterThanOrEqual(30);
    // Once the triggers exist it backs off.
    ready = true;
    passes = 0;
    await clock.advance(300_000);
    expect(passes).toBeLessThanOrEqual(10);
    await stop();
  });

  test("a failing readiness probe keeps the fixed interval", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    let passes = 0;
    const stop = startWakeablePump({
      queues: ["app_sync"],
      source: hints.source,
      intervalMs: 5_000,
      hintsReady: async () => {
        throw new Error("catalog unavailable");
      },
      timers: clock.timers,
      pass: async () => {
        passes += 1;
        return false;
      },
    });
    hints.emit({ type: "connected" });
    await clock.advance(60_000);
    expect(passes).toBeGreaterThanOrEqual(12);
    await stop();
  });
});

describe("hint trigger readiness", () => {
  /** A database whose catalog probe answers from `installed`. */
  function catalog(installed: () => number) {
    let probes = 0;
    return {
      db: {
        execute: async () => {
          probes += 1;
          return [{ installed: installed() }];
        },
      } as never,
      probes: () => probes,
    };
  }

  test("asks again every ten minutes while a trigger is missing, and never once all exist", async () => {
    let now = 0;
    let count = 1;
    const probe = catalog(() => count);
    const ready = queueWakeTriggersReady(probe.db, ["a_v1", "b_v1"], () => now);
    expect(await ready()).toBe(false);
    now += 60_000;
    expect(await ready()).toBe(false);
    expect(probe.probes()).toBe(1);
    count = 2;
    now += 10 * 60_000;
    expect(await ready()).toBe(true);
    expect(probe.probes()).toBe(2);
    now += 24 * 60 * 60_000;
    expect(await ready()).toBe(true);
    expect(probe.probes()).toBe(2);
  });

  test("a probe that fails counts as missing", async () => {
    const db = {
      execute: async () => {
        throw new Error("connection lost");
      },
    } as never;
    expect(await queueWakeTriggersReady(db, ["a_v1"], () => 0)()).toBe(false);
  });
});
