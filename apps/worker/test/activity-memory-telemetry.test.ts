import { describe, expect, test } from "bun:test";
import { createObservability, type Observability } from "@opengeni/observability";
import {
  ACTIVITY_MEMORY_LOG_GROWTH_BYTES,
  ACTIVITY_MEMORY_METRIC,
  ACTIVITY_PHASE_METRIC,
  createActivityMemoryTelemetry,
  markActivityPhase,
} from "../src/activity-memory-telemetry";

const MIB = 1024 * 1024;

function harness(observability?: Pick<Observability, "observeHistogram" | "warn">) {
  let rss = 400 * MIB;
  let clock = 1_000;
  const intervals: Array<{ callback: () => void; stopped: boolean }> = [];
  const histogram: Array<{ name: string; labels?: Record<string, unknown>; value: number }> = [];
  const warnings: Array<{ message: string; attributes: Record<string, unknown> }> = [];
  const telemetry = createActivityMemoryTelemetry({
    observability: observability ?? {
      observeHistogram: (input) => {
        histogram.push(input);
      },
      warn: (message, attributes = {}) => {
        warnings.push({ message, attributes });
      },
    },
    readRss: () => rss,
    now: () => clock,
    scheduler: {
      interval(callback) {
        const entry = { callback, stopped: false };
        intervals.push(entry);
        return () => {
          entry.stopped = true;
        };
      },
      timeout: () => () => {},
      defer: (callback) => callback(),
    },
  });
  const tick = () => {
    for (const entry of intervals) if (!entry.stopped) entry.callback();
  };
  const run = <T>(activityType: string, body: () => Promise<T>) => {
    const ctx = {
      info: {
        activityType,
        workflowType: "sandboxLeaseWorkflow",
        workflowExecution: { workflowId: "wf-1", runId: "run-1" },
        attempt: 1,
      },
    } as never;
    const inbound = telemetry.interceptor(ctx).inbound!;
    return inbound.execute!({ args: [], headers: {} }, async () => await body()) as Promise<T>;
  };
  return {
    run,
    tick,
    intervals,
    histogram,
    warnings,
    setRss: (value: number) => {
      rss = value;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("per-activity memory telemetry", () => {
  test("each named step records how long it took, the last one also when the activity fails", async () => {
    const h = harness();
    await expect(
      h.run("maintainSandboxLeaseSweep", async () => {
        h.advance(1_000);
        markActivityPhase("warm_metering");
        h.advance(2_500);
        markActivityPhase("gauges");
        h.advance(40_000);
        throw new Error("timed out");
      }),
    ).rejects.toThrow("timed out");
    expect(
      h.histogram
        .filter((entry) => entry.name === ACTIVITY_PHASE_METRIC)
        .map(({ labels, value }) => ({ labels, value })),
    ).toEqual([
      { labels: { activity: "maintainSandboxLeaseSweep", phase: "warm_metering" }, value: 2.5 },
      { labels: { activity: "maintainSandboxLeaseSweep", phase: "gauges" }, value: 40 },
    ]);
  });

  test("a spike during an activity is recorded and logged with the activity's name", async () => {
    const h = harness();
    let release!: () => void;
    const done = h.run(
      "captureSandboxWorkspace",
      () => new Promise<string>((resolve) => (release = () => resolve("ok"))),
    );
    await Promise.resolve();
    h.setRss(3_300 * MIB);
    h.tick();
    h.setRss(650 * MIB);
    h.advance(42_000);
    release();
    expect(await done).toBe("ok");

    expect(h.histogram).toEqual([
      expect.objectContaining({
        name: ACTIVITY_MEMORY_METRIC,
        labels: { activity: "captureSandboxWorkspace" },
        value: 2_900 * MIB,
      }),
    ]);
    expect(h.warnings).toEqual([
      {
        message: "worker activity raised process memory",
        attributes: expect.objectContaining({
          activity: "captureSandboxWorkspace",
          workflowType: "sandboxLeaseWorkflow",
          outcome: "completed",
          durationMs: 42_000,
          startRssBytes: 400 * MIB,
          peakRssBytes: 3_300 * MIB,
          peakRssGrowthBytes: 2_900 * MIB,
          concurrentActivities: 0,
        }),
      },
    ]);
    expect(h.warnings[0]!.attributes).not.toHaveProperty("workflowId");
    // The sampler runs only while an activity does.
    expect(h.intervals.every((entry) => entry.stopped)).toBe(true);
  });

  test("the structured log line keeps the activity's name and memory figures", async () => {
    const lines: string[] = [];
    const original = console.warn;
    console.warn = (line: string) => lines.push(line);
    try {
      const observability = createObservability(
        {
          observabilityStructuredLogs: true,
          serviceName: "opengeni",
          environment: "test",
        } as never,
        { component: "worker-control" },
      );
      const h = harness(observability);
      await h.run("captureSandboxWorkspace", async () => {
        h.setRss(3_300 * MIB);
        h.tick();
      });
    } finally {
      console.warn = original;
    }
    const logged = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.message === "worker activity raised process memory");
    expect(logged).toMatchObject({
      level: "warn",
      activity: "captureSandboxWorkspace",
      workflowType: "sandboxLeaseWorkflow",
      attempt: 1,
      outcome: "completed",
      startRssBytes: 400 * MIB,
      peakRssBytes: 3_300 * MIB,
      peakRssGrowthBytes: 2_900 * MIB,
      concurrentActivities: 0,
    });
  });

  test("a flat activity is measured but not logged, and failures keep their error", async () => {
    const h = harness();
    await h.run("summarizeRecording", async () => {
      h.setRss(400 * MIB + ACTIVITY_MEMORY_LOG_GROWTH_BYTES - MIB);
      return null;
    });
    const failure = new Error("boom");
    await expect(
      h.run("storeArchivedSession", async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(h.histogram.map((entry) => entry.labels?.activity)).toEqual([
      "summarizeRecording",
      "storeArchivedSession",
    ]);
    expect(h.warnings).toEqual([]);
  });

  test("activities running together each see the spike and how many ran beside them", async () => {
    const h = harness();
    let releaseA!: () => void;
    let releaseB!: () => void;
    const a = h.run("a", () => new Promise<void>((resolve) => (releaseA = resolve)));
    const b = h.run("b", () => new Promise<void>((resolve) => (releaseB = resolve)));
    await Promise.resolve();
    expect(h.intervals).toHaveLength(1);
    h.setRss(1_400 * MIB);
    h.tick();
    releaseA();
    await a;
    releaseB();
    await b;
    expect(h.warnings.map((entry) => entry.attributes.concurrentActivities)).toEqual([1, 0]);
  });

  test("a multi-step activity's spike names the step that was running at the peak", async () => {
    const lines: string[] = [];
    const original = console.warn;
    console.warn = (line: string) => lines.push(line);
    let h!: ReturnType<typeof harness>;
    try {
      h = harness(
        createObservability(
          {
            observabilityStructuredLogs: true,
            serviceName: "opengeni",
            environment: "test",
          } as never,
          { component: "worker-control" },
        ),
      );
      await h.run("maintainSandboxLeaseSweep", async () => {
        markActivityPhase("warm_metering");
        h.setRss(700 * MIB);
        h.tick();
        await Promise.resolve();
        // The spike ends with this step: marking the next step samples it first.
        h.setRss(1_600 * MIB);
        markActivityPhase("gauges");
        h.setRss(500 * MIB);
        h.tick();
        markActivityPhase("Not A Step Name");
      });
      // Outside an activity, marking is a no-op.
      markActivityPhase("gauges");
    } finally {
      console.warn = original;
    }
    const logged = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.message === "worker activity raised process memory");
    expect(logged).toMatchObject({
      activity: "maintainSandboxLeaseSweep",
      activityPhase: "warm_metering",
      peakRssBytes: 1_600 * MIB,
    });
  });
});
