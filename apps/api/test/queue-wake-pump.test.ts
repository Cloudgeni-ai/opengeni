import { describe, expect, test } from "bun:test";
import type { QueueWakeNotification } from "@opengeni/db";
import {
  queueWakeTriggersReady,
  startWakeablePump,
  UNHINTED_WORK_METRIC,
} from "../src/queue-wake-pump";
import { WAKE_GAP_MS, WAKE_JITTER_MS } from "../src/workspace-webhook-dispatch";
import {
  SCHEDULED_TASK_LIFECYCLE_WAKE_GAP_MS,
  SCHEDULED_TASK_LIFECYCLE_WAKE_JITTER_MS,
} from "../src/scheduled-task-lifecycle";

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

  test("under a steady stream of webhook hints each replica claims well under 5 times a second", async () => {
    /** Passes per second while a hint arrives every 20 ms for 10 s. */
    const passesPerSecond = async (gap: { minWakeGapMs?: number; wakeJitterMs?: number }) => {
      const clock = manualTimers();
      const hints = hintSource();
      const passAt: number[] = [];
      let seed = 1;
      const stop = startWakeablePump({
        queues: ["workspace_webhook"],
        source: hints.source,
        intervalMs: 2_000,
        idleMaxMs: 60_000,
        ...gap,
        // Deterministic jitter.
        random: () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647,
        timers: clock.timers,
        pass: async () => {
          passAt.push(clock.timers.now());
          return false;
        },
      });
      hints.emit({ type: "connected" });
      await clock.advance(120_000);
      const before = passAt.length;
      for (let i = 0; i < 500; i += 1) {
        hints.emit({ type: "wake", queue: "workspace_webhook" });
        await clock.advance(20);
      }
      const during = passAt.slice(before);
      await stop();
      // The first delivery after a quiet spell is claimed at once (here an
      // idle pass had just ended, so after the 200 ms or longer gap).
      expect(during[0]! - 120_000).toBeLessThanOrEqual(
        (gap.minWakeGapMs ?? 200) + (gap.wakeJitterMs ?? 0),
      );
      return {
        rate: during.length / 10,
        longestGap: Math.max(...during.slice(1).map((at, i) => at - during[i]!)),
      };
    };
    const before = await passesPerSecond({});
    const after = await passesPerSecond({
      minWakeGapMs: WAKE_GAP_MS,
      wakeJitterMs: WAKE_JITTER_MS,
    });
    console.info("Webhook pump passes/s under a hint every 20 ms:", { before, after });
    expect(before.rate).toBeGreaterThanOrEqual(4.5);
    expect(after.rate).toBeLessThanOrEqual(2);
    // Still sooner than the old fixed 2 s poll.
    expect(after.longestGap).toBeLessThanOrEqual(WAKE_GAP_MS + WAKE_JITTER_MS + 20);
  });

  test("on connecting and reconnecting it remembers work that comes due later", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    const passAt: number[] = [];
    // Absolute due times on the test's clock; the reader reports the delay.
    let earliest: number | null = 30_000;
    let reads = 0;
    const stop = startWakeablePump({
      queues: ["workspace_webhook"],
      source: hints.source,
      intervalMs: 2_000,
      idleMaxMs: 60_000,
      dueGapMs: 2_000,
      earliestDueInMs: async () => {
        reads += 1;
        return earliest === null ? null : earliest - clock.timers.now();
      },
      timers: clock.timers,
      pass: async () => {
        passAt.push(clock.timers.now());
        return false;
      },
    });
    // A retry due at 30 s was hinted before this replica listened.
    hints.emit({ type: "connected" });
    await clock.advance(40_000);
    expect(reads).toBe(1);
    expect(passAt.filter((at) => at >= 29_000 && at <= 31_000)).toEqual([30_250]);
    // While disconnected, another retry was hinted for 100 s; it is read on reconnecting.
    await clock.advance(5_000);
    hints.emit({ type: "disconnected" });
    await clock.advance(5_000);
    earliest = 100_000;
    hints.emit({ type: "connected" });
    await clock.advance(70_000);
    expect(reads).toBe(2);
    expect(passAt).toContain(100_250);
    // A time already past is claimed by the pass on connecting, not again.
    earliest = 10_000;
    const count = passAt.length;
    hints.emit({ type: "connected" });
    await clock.advance(1_000);
    expect(passAt.length).toBe(count + 1);
    await stop();
  });

  test("a seeded due time follows the database's delay, whatever the replica's clock reads", async () => {
    const clock = manualTimers();
    // The replica's clock is far from the database's: only the delay is used.
    await clock.advance(1_700_000_000_000);
    const startedAt = clock.timers.now();
    const hints = hintSource();
    const passAt: number[] = [];
    const stop = startWakeablePump({
      queues: ["workspace_webhook"],
      source: hints.source,
      intervalMs: 2_000,
      idleMaxMs: 60_000,
      dueGapMs: 2_000,
      earliestDueInMs: async () => 30_000,
      timers: clock.timers,
      pass: async () => {
        passAt.push(clock.timers.now() - startedAt);
        return false;
      },
    });
    hints.emit({ type: "connected" });
    await clock.advance(40_000);
    expect(passAt.filter((at) => at >= 29_000 && at <= 31_000)).toEqual([30_250]);
    await stop();
  });

  test("finished runs in a steady stream never make the lifecycle pump review more often than its old 30 s poll", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    const passAt: number[] = [];
    let seed = 7;
    const stop = startWakeablePump({
      queues: ["scheduled_task_lifecycle"],
      source: hints.source,
      intervalMs: 30_000,
      idleMaxMs: 5 * 60_000,
      minWakeGapMs: SCHEDULED_TASK_LIFECYCLE_WAKE_GAP_MS,
      wakeJitterMs: SCHEDULED_TASK_LIFECYCLE_WAKE_JITTER_MS,
      random: () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647,
      timers: clock.timers,
      pass: async () => {
        passAt.push(clock.timers.now());
        return false;
      },
    });
    hints.emit({ type: "connected" });
    await clock.advance(10 * 60_000);
    const before = passAt.length;
    // A run finishes every second for ten minutes.
    for (let i = 0; i < 600; i += 1) {
      hints.emit({ type: "wake", queue: "scheduled_task_lifecycle" });
      await clock.advance(1_000);
    }
    const during = passAt.slice(before);
    await stop();
    // The first finished run after a quiet spell is reviewed at once.
    expect(during[0]).toBe(10 * 60_000);
    expect(during.length).toBeLessThanOrEqual(20);
    for (let i = 1; i < during.length; i += 1) {
      expect(during[i]! - during[i - 1]!).toBeGreaterThanOrEqual(30_000);
    }
  });

  test("counts idle passes that find work no hint announced", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    const counted: Array<Record<string, string> | undefined> = [];
    let work = false;
    const stop = startWakeablePump({
      name: "workspace_webhook",
      queues: ["workspace_webhook"],
      source: hints.source,
      intervalMs: 2_000,
      idleMaxMs: 60_000,
      observability: {
        incrementCounter: ({ name, labels }) => {
          if (name === UNHINTED_WORK_METRIC) counted.push(labels);
        },
      },
      timers: clock.timers,
      pass: async () => {
        const found = work;
        work = false;
        return found;
      },
    });
    hints.emit({ type: "connected" });
    await clock.advance(120_000);
    // Hinted work, and work found at once after connecting, aren't counted.
    work = true;
    hints.emit({ type: "wake", queue: "workspace_webhook" });
    await clock.advance(1_000);
    expect(counted).toEqual([]);
    // Work that appeared without a hint, found by the idle back-off.
    await clock.advance(120_000);
    work = true;
    await clock.advance(70_000);
    expect(counted).toEqual([{ pump: "workspace_webhook" }]);
    await stop();
  });

  test("a failed pass is retried at the interval and isn't counted as unhinted work", async () => {
    const clock = manualTimers();
    const hints = hintSource();
    const counted: string[] = [];
    const passAt: number[] = [];
    let fail = false;
    const stop = startWakeablePump({
      queues: ["app_sync"],
      source: hints.source,
      intervalMs: 5_000,
      idleMaxMs: 60_000,
      observability: { incrementCounter: ({ name }) => void counted.push(name) },
      timers: clock.timers,
      pass: async () => {
        passAt.push(clock.timers.now());
        if (!fail) return false;
        fail = false;
        return "failed";
      },
    });
    hints.emit({ type: "connected" });
    await clock.advance(200_000);
    fail = true;
    const before = passAt.length;
    await clock.advance(70_000);
    const after = passAt.slice(before);
    expect(after[1]! - after[0]!).toBe(5_000);
    expect(counted).toEqual([]);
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

  test("asks again every ten minutes, whether triggers are missing or installed", async () => {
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
    now += 5 * 60_000;
    expect(await ready()).toBe(true);
    expect(probe.probes()).toBe(2);
    // A rollback dropped a trigger: noticed at the next look.
    count = 1;
    now += 5 * 60_000;
    expect(await ready()).toBe(false);
    expect(probe.probes()).toBe(3);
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
