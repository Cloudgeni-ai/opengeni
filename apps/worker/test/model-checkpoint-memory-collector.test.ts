import { describe, expect, test } from "bun:test";
import type { Observability } from "@opengeni/observability";
import {
  MODEL_CHECKPOINT_GC_COOLDOWN_MS,
  MODEL_CHECKPOINT_GC_PRESSURE_BYTES,
  MODEL_CHECKPOINT_GC_GROWTH,
  createModelCheckpointMemoryCollector,
} from "../src/model-checkpoint-memory-collector";

function observabilityRecorder() {
  const counters: string[] = [];
  const histograms: string[] = [];
  return {
    counters,
    histograms,
    observability: {
      incrementCounter: ({ name }: { name: string }) => counters.push(name),
      observeHistogram: ({ name }: { name: string }) => histograms.push(name),
    } as Observability,
  };
}

function controlledTimer() {
  const callbacks: Array<() => void> = [];
  return {
    callbacks,
    setTimeout: ((callback: () => void) => {
      callbacks.push(callback);
      return { unref() {} };
    }) as unknown as typeof setTimeout,
  };
}

describe("model checkpoint memory collector", () => {
  test("Bun counts external memory in the heap it reports, so it is not added", () => {
    Bun.gc(true);
    const before = process.memoryUsage();
    const buffer = new Uint8Array(64 * 1024 * 1024).fill(1);
    // Bun brings both figures up to date when it collects.
    Bun.gc(true);
    const after = process.memoryUsage();
    expect(buffer.byteLength).toBe(64 * 1024 * 1024);
    expect(after.external - before.external).toBeGreaterThan(60 * 1024 * 1024);
    expect(after.heapUsed - before.heapUsed).toBeGreaterThan(60 * 1024 * 1024);
  });

  test("does nothing below the heap pressure floor", () => {
    const timer = controlledTimer();
    const metrics = observabilityRecorder();
    let collections = 0;
    const collector = createModelCheckpointMemoryCollector({
      setTimeout: timer.setTimeout,
      memoryUsage: () => ({
        heapUsed: MODEL_CHECKPOINT_GC_PRESSURE_BYTES - 1,
      }),
      gc: () => {
        collections += 1;
      },
    });

    collector.schedule(metrics.observability);
    timer.callbacks.shift()?.();

    expect(collections).toBe(0);
    expect(metrics.counters).toEqual([]);
  });

  test("coalesces checkpoints and forces one collection at the pressure boundary", () => {
    const timer = controlledTimer();
    const metrics = observabilityRecorder();
    let collections = 0;
    const collector = createModelCheckpointMemoryCollector({
      setTimeout: timer.setTimeout,
      memoryUsage: () => ({
        heapUsed: MODEL_CHECKPOINT_GC_PRESSURE_BYTES,
      }),
      gc: () => {
        collections += 1;
      },
    });

    collector.schedule(metrics.observability);
    collector.schedule(metrics.observability);
    expect(timer.callbacks).toHaveLength(1);
    timer.callbacks.shift()?.();

    expect(collections).toBe(1);
    expect(metrics.counters).toEqual(["opengeni_turn_worker_model_checkpoint_gc_total"]);
    expect(metrics.histograms).toEqual([
      "opengeni_turn_worker_model_checkpoint_gc_duration_seconds",
    ]);
  });

  test("rate limits repeated collections while pressure remains high", () => {
    const timer = controlledTimer();
    const metrics = observabilityRecorder();
    let now = 1_000;
    let heapUsed = 0;
    let collections = 0;
    const collector = createModelCheckpointMemoryCollector({
      now: () => now,
      setTimeout: timer.setTimeout,
      memoryUsage: () => ({ heapUsed }),
      gc: () => {
        collections += 1;
        heapUsed = MODEL_CHECKPOINT_GC_PRESSURE_BYTES / 2;
      },
    });
    heapUsed = MODEL_CHECKPOINT_GC_PRESSURE_BYTES;

    collector.schedule(metrics.observability);
    timer.callbacks.shift()?.();
    heapUsed = MODEL_CHECKPOINT_GC_PRESSURE_BYTES;
    now += MODEL_CHECKPOINT_GC_COOLDOWN_MS - 1;
    collector.schedule(metrics.observability);
    timer.callbacks.shift()?.();
    expect(collections).toBe(1);

    now += 1;
    collector.schedule(metrics.observability);
    timer.callbacks.shift()?.();
    expect(collections).toBe(2);
  });

  test("collects live memory again only after it grew, whichever collector ran last", () => {
    const timer = controlledTimer();
    const metrics = observabilityRecorder();
    const live = 2 * MODEL_CHECKPOINT_GC_PRESSURE_BYTES;
    const heapAfterCollection = { bytes: 0 };
    let now = 0;
    let heapUsed = live;
    let collections = 0;
    const collector = () =>
      createModelCheckpointMemoryCollector({
        heapAfterCollection,
        now: () => now,
        setTimeout: timer.setTimeout,
        memoryUsage: () => ({ heapUsed }),
        gc: () => {
          collections += 1;
          heapUsed = live;
        },
      });
    const [atCheckpoint, atTurnEnd] = [collector(), collector()];
    const run = (which: typeof atCheckpoint) => {
      now += MODEL_CHECKPOINT_GC_COOLDOWN_MS;
      which.schedule(metrics.observability);
      timer.callbacks.shift()?.();
    };

    run(atCheckpoint);
    expect(collections).toBe(1);
    heapUsed = live * MODEL_CHECKPOINT_GC_GROWTH - 1;
    run(atCheckpoint);
    run(atTurnEnd);
    expect(collections).toBe(1);
    heapUsed = live * MODEL_CHECKPOINT_GC_GROWTH;
    run(atTurnEnd);
    expect(collections).toBe(2);
    // Once chats ended and their memory went, growth counts from there.
    heapUsed = live / 2;
    run(atCheckpoint);
    expect(collections).toBe(2);
    heapUsed = (live / 2) * MODEL_CHECKPOINT_GC_GROWTH;
    run(atCheckpoint);
    expect(collections).toBe(3);
  });

  test("collection and sampling failures never escape the checkpoint callback", () => {
    const samplingTimer = controlledTimer();
    const samplingMetrics = observabilityRecorder();
    createModelCheckpointMemoryCollector({
      setTimeout: samplingTimer.setTimeout,
      memoryUsage: () => {
        throw new Error("sample failed");
      },
    }).schedule(samplingMetrics.observability);
    expect(() => samplingTimer.callbacks.shift()?.()).not.toThrow();
    expect(samplingMetrics.counters).toEqual([
      "opengeni_turn_worker_model_checkpoint_gc_failures_total",
    ]);

    const gcTimer = controlledTimer();
    const gcMetrics = observabilityRecorder();
    createModelCheckpointMemoryCollector({
      setTimeout: gcTimer.setTimeout,
      memoryUsage: () => ({
        heapUsed: MODEL_CHECKPOINT_GC_PRESSURE_BYTES,
      }),
      gc: () => {
        throw new Error("gc failed");
      },
    }).schedule(gcMetrics.observability);
    expect(() => gcTimer.callbacks.shift()?.()).not.toThrow();
    expect(gcMetrics.counters).toEqual(["opengeni_turn_worker_model_checkpoint_gc_failures_total"]);
  });

  test("timer failures never escape the durable response path", () => {
    const metrics = observabilityRecorder();
    const collector = createModelCheckpointMemoryCollector({
      setTimeout: (() => {
        throw new Error("timer failed");
      }) as unknown as typeof setTimeout,
    });

    expect(() => collector.schedule(metrics.observability)).not.toThrow();
    expect(() => collector.schedule(metrics.observability)).not.toThrow();
  });
});
