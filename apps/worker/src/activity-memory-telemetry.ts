import { markEventLoopStep } from "@opengeni/observability";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Context as ActivityContext } from "@temporalio/activity";
import type { Observability } from "@opengeni/observability";
import type { ActivityInterceptorsFactory } from "@temporalio/worker";
import {
  telemetryInterval,
  telemetryScheduler,
  type TelemetryScheduler,
} from "./telemetry-scheduler";

export const ACTIVITY_MEMORY_METRIC = "opengeni_worker_activity_peak_rss_growth_bytes";
export const ACTIVITY_PHASE_METRIC = "opengeni_worker_activity_phase_duration_seconds";
/** An activity whose run saw the process grow at least this much is logged by
 * name, so a memory spike on a worker names the work behind it. */
export const ACTIVITY_MEMORY_LOG_GROWTH_BYTES = 256 * 1024 * 1024;
const MIB = 1024 * 1024;
const GROWTH_BUCKETS = [16, 64, 128, 256, 512, 1024, 2048, 4096, 8192].map((mib) => mib * MIB);
const PHASE_BUCKETS = [0.1, 0.5, 1, 5, 15, 30, 60, 120, 300, 600];

type Running = {
  activityType: string;
  workflowType: string;
  attempt: number;
  startedAt: number;
  startRss: number;
  peakRss: number;
  /** The step the activity last named with markActivityPhase. */
  phase?: string;
  phaseStartedAt: number;
  /** The step that was running when the peak was sampled. */
  peakPhase?: string | undefined;
  sample: () => void;
  /** Records how long the current step took, if one is named. */
  endPhase: () => void;
};

const ACTIVITY_PHASE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const runningActivity = new AsyncLocalStorage<Running>();

/**
 * Names the step the calling activity is in, so a memory spike logged for a
 * long multi-step activity (such as the sandbox lease sweep) also says which
 * step was running when the peak was sampled. The current level is sampled
 * first, so a spike that ends with the previous step stays attributed to it.
 * Naming the next step, or the activity's end, records how long the step took.
 * A code-registered snake_case name; anything else is ignored. A no-op outside
 * an instrumented activity.
 */
export function markActivityPhase(phase: string): void {
  const entry = runningActivity.getStore();
  if (!entry || !ACTIVITY_PHASE_PATTERN.test(phase)) return;
  markEventLoopStep(phase);
  entry.sample();
  entry.endPhase();
  entry.phase = phase;
}

/**
 * Per-activity process memory: how far the worker's resident memory rose
 * above its level at each activity's start while that activity ran. One
 * sampler serves every running activity (sampling only while one runs), so
 * the cost does not grow with concurrency. Activities running at the same
 * time share the same samples; the log lists how many ran beside each one.
 */
export function createActivityMemoryTelemetry(input: {
  observability: Pick<Observability, "observeHistogram" | "warn">;
  readRss?: () => number;
  now?: () => number;
  sampleIntervalMs?: number;
  logGrowthBytes?: number;
  scheduler?: TelemetryScheduler;
}): { interceptor: ActivityInterceptorsFactory; sample(): void } {
  const readRss = input.readRss ?? (() => process.memoryUsage.rss());
  const now = input.now ?? Date.now;
  const scheduler = input.scheduler ?? telemetryScheduler;
  const intervalMs = telemetryInterval(
    input.sampleIntervalMs ?? 1_000,
    "activity memory sampleIntervalMs",
  );
  const logGrowthBytes = input.logGrowthBytes ?? ACTIVITY_MEMORY_LOG_GROWTH_BYTES;
  const running = new Set<Running>();
  let stopSampler: (() => void) | undefined;

  const rss = (): number | null => {
    try {
      const value = readRss();
      return Number.isFinite(value) && value >= 0 ? value : null;
    } catch {
      return null;
    }
  };
  const sample = () => {
    const value = rss();
    if (value === null) return;
    for (const entry of running) {
      if (value > entry.peakRss) {
        entry.peakRss = value;
        entry.peakPhase = entry.phase;
      }
    }
  };
  const finish = (entry: Running, outcome: "completed" | "failed") => {
    sample();
    entry.endPhase();
    running.delete(entry);
    if (running.size === 0) {
      stopSampler?.();
      stopSampler = undefined;
    }
    const growth = Math.max(0, entry.peakRss - entry.startRss);
    try {
      input.observability.observeHistogram({
        name: ACTIVITY_MEMORY_METRIC,
        help: "How far the worker's resident memory rose above its level at an activity's start while the activity ran.",
        labels: { activity: entry.activityType },
        buckets: GROWTH_BUCKETS,
        value: growth,
      });
      if (growth >= logGrowthBytes) {
        // Only fields the public log projection admits: `activity` and
        // `workflowType` are code-registered names; the workflow id is an
        // identifier and stays out of logs.
        input.observability.warn("worker activity raised process memory", {
          activity: entry.activityType,
          workflowType: entry.workflowType,
          attempt: entry.attempt,
          outcome,
          durationMs: Math.max(0, now() - entry.startedAt),
          startRssBytes: entry.startRss,
          peakRssBytes: entry.peakRss,
          peakRssGrowthBytes: growth,
          concurrentActivities: running.size,
          ...(entry.peakPhase ? { activityPhase: entry.peakPhase } : {}),
        });
      }
    } catch {
      // Telemetry never changes an activity's outcome.
    }
  };

  const interceptor: ActivityInterceptorsFactory = (ctx: ActivityContext) => ({
    inbound: {
      async execute(activityInput, next) {
        // Activity types are code-registered names.
        markEventLoopStep(ctx.info.activityType);
        const start = rss();
        if (start === null) return await next(activityInput);
        const info = ctx.info;
        const entry: Running = {
          activityType: info.activityType,
          workflowType: info.workflowType ?? "",
          attempt: info.attempt,
          startedAt: now(),
          phaseStartedAt: 0,
          startRss: start,
          peakRss: start,
          sample,
          endPhase: () => {
            const at = now();
            const seconds = Math.max(0, at - entry.phaseStartedAt) / 1_000;
            entry.phaseStartedAt = at;
            if (!entry.phase) return;
            try {
              input.observability.observeHistogram({
                name: ACTIVITY_PHASE_METRIC,
                help: "How long each named step of a multi-step worker activity took.",
                labels: { activity: entry.activityType, phase: entry.phase },
                buckets: PHASE_BUCKETS,
                value: seconds,
              });
            } catch {
              // Telemetry never changes an activity's outcome.
            }
          },
        };
        running.add(entry);
        stopSampler ??= scheduler.interval(sample, intervalMs);
        let outcome: "completed" | "failed" = "failed";
        try {
          const result = await runningActivity.run(entry, () => next(activityInput));
          outcome = "completed";
          return result;
        } finally {
          finish(entry, outcome);
        }
      },
    },
  });
  return { interceptor, sample };
}
