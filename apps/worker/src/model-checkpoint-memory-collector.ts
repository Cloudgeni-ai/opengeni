import { trackEventLoopStep } from "@opengeni/observability";
import type { Observability } from "@opengeni/observability";

export const MODEL_CHECKPOINT_GC_PRESSURE_BYTES = 512 * 1024 * 1024;
export const MODEL_CHECKPOINT_GC_COOLDOWN_MS = 30_000;
/** How much the heap must grow over what the last collection left. Most of a
 * busy worker's heap is live chats: collecting it again before it grew walks
 * all of it, for hundreds of milliseconds, and frees almost nothing. */
export const MODEL_CHECKPOINT_GC_GROWTH = 1.25;

type ProcessMemory = Pick<NodeJS.MemoryUsage, "heapUsed">;

/** What this process's last collection left, shared by its collectors. */
export type HeapAfterCollection = { bytes: number };

type ModelCheckpointMemoryCollectorDependencies = {
  heapAfterCollection?: HeapAfterCollection;
  now?: () => number;
  memoryUsage?: () => ProcessMemory;
  gc?: () => void;
  setTimeout?: typeof setTimeout;
};

export type ModelCheckpointMemoryCollector = {
  schedule(observability: Observability): void;
};

/**
 * Reclaim request serialization and stream buffers only after one model
 * response has crossed the durable conversation checkpoint. The callback runs
 * on a later task so the completed response's stack can unwind first. Active
 * turns and their exact model context remain strongly reachable and are never
 * shortened, restarted, or rewritten by this process-local collection.
 *
 * It runs once the heap reaches the pressure floor and has grown by a quarter
 * since the last one. Bun counts external memory in `heapUsed`; adding
 * `external` would count it twice.
 */
export function createModelCheckpointMemoryCollector(
  dependencies: ModelCheckpointMemoryCollectorDependencies = {},
): ModelCheckpointMemoryCollector {
  const now = dependencies.now ?? Date.now;
  const memoryUsage = dependencies.memoryUsage ?? process.memoryUsage;
  const collectGarbage = dependencies.gc ?? (() => Bun.gc(true));
  const scheduleTask = dependencies.setTimeout ?? setTimeout;
  const after = dependencies.heapAfterCollection ?? { bytes: 0 };
  let scheduled = false;
  let lastCollectionAt = Number.NEGATIVE_INFINITY;

  return {
    schedule(observability) {
      if (scheduled) return;
      scheduled = true;
      try {
        const timer = scheduleTask(() => {
          scheduled = false;
          let heapBytes: number;
          try {
            heapBytes = memoryUsage().heapUsed;
          } catch {
            safeIncrementCounter(observability, {
              name: "opengeni_turn_worker_model_checkpoint_gc_failures_total",
              help: "Model-checkpoint garbage collections that could not sample or collect memory.",
            });
            return;
          }

          // Chats that ended may have been freed since, by the engine itself.
          if (heapBytes < after.bytes) after.bytes = heapBytes;
          const observedAt = now();
          if (
            !Number.isFinite(heapBytes) ||
            heapBytes < MODEL_CHECKPOINT_GC_PRESSURE_BYTES ||
            heapBytes < after.bytes * MODEL_CHECKPOINT_GC_GROWTH ||
            observedAt - lastCollectionAt < MODEL_CHECKPOINT_GC_COOLDOWN_MS
          ) {
            return;
          }

          lastCollectionAt = observedAt;
          const startedAt = performance.now();
          try {
            trackEventLoopStep("garbage collection", collectGarbage);
            after.bytes = memoryUsage().heapUsed;
            safeIncrementCounter(observability, {
              name: "opengeni_turn_worker_model_checkpoint_gc_total",
              help: "Forced garbage collections after durable model-response checkpoints.",
            });
            safeObserveHistogram(observability, {
              name: "opengeni_turn_worker_model_checkpoint_gc_duration_seconds",
              help: "Forced garbage-collection duration after durable model-response checkpoints.",
              value: Math.max(0, performance.now() - startedAt) / 1_000,
            });
          } catch {
            safeIncrementCounter(observability, {
              name: "opengeni_turn_worker_model_checkpoint_gc_failures_total",
              help: "Model-checkpoint garbage collections that could not sample or collect memory.",
            });
          }
        }, 0);
        try {
          timer.unref?.();
        } catch {
          // A timer implementation without a usable unref is still safe.
        }
      } catch {
        scheduled = false;
      }
    },
  };
}

function safeIncrementCounter(
  observability: Observability,
  input: Parameters<Observability["incrementCounter"]>[0],
): void {
  try {
    observability.incrementCounter(input);
  } catch {
    // Telemetry cannot disable collection at a durable model checkpoint.
  }
}

function safeObserveHistogram(
  observability: Observability,
  input: Parameters<Observability["observeHistogram"]>[0],
): void {
  try {
    observability.observeHistogram(input);
  } catch {
    // Telemetry cannot disable collection at a durable model checkpoint.
  }
}
