import { Gauge, type Registry } from "prom-client";

/**
 * Default metrics whose collection walks the whole JavaScript heap on Bun.
 * Bun answers `v8.getHeapSpaceStatistics()` from a full heap census, which
 * blocks the event loop for hundreds of milliseconds on a busy process at
 * every scrape, stalling every request in flight. The per-space split is
 * V8-specific anyway; heap totals stay available from the cheap
 * `nodejs_heap_size_*` and `process_heap_bytes` series.
 */
export const FULL_HEAP_WALK_DEFAULT_METRICS = [
  "nodejs_heap_space_size_total_bytes",
  "nodejs_heap_space_size_used_bytes",
  "nodejs_heap_space_size_available_bytes",
] as const;

/**
 * Default metrics Bun cannot measure. Bun implements
 * `process._getActiveHandles()`, `process._getActiveRequests()` and
 * `process.getActiveResourcesInfo()` as empty lists, so the handle, request
 * and resource gauges read a constant 0 however many sockets, timers and
 * requests are live, and `process.memoryUsage().heapTotal`, which the heap
 * total gauge reads, is about a megabyte while the heap holds hundreds. A
 * constant that looks like a measurement is worse than no series. The real
 * heap stays available from `nodejs_heap_size_used_bytes`.
 */
export const BUN_UNMEASURED_DEFAULT_METRICS = [
  "nodejs_active_handles",
  "nodejs_active_handles_total",
  "nodejs_active_requests",
  "nodejs_active_requests_total",
  "nodejs_active_resources",
  "nodejs_active_resources_total",
  "nodejs_heap_size_total_bytes",
] as const;

/**
 * The default heap series kept on Bun. prom-client sets them only from the
 * `collect` of `nodejs_heap_size_total_bytes`, so once that gauge is dropped
 * they would read their initial 0 forever; each is replaced by a gauge of the
 * same name and help that reads its own value.
 */
const KEPT_DEFAULT_HEAP_SERIES = [
  {
    name: "nodejs_heap_size_used_bytes",
    help: "Process heap size used from Node.js in bytes.",
    read: (usage: NodeJS.MemoryUsage) => usage.heapUsed,
  },
  {
    name: "nodejs_external_memory_bytes",
    help: "Node.js external memory size in bytes.",
    read: (usage: NodeJS.MemoryUsage) => usage.external,
  },
] as const;

/** Remove the default metrics that are costly or meaningless on Bun. */
export function dropBunUnsuitableDefaultMetrics(
  registry: Registry,
  prefix: string,
  runtime: { bun?: string | undefined } = process.versions,
): void {
  if (!runtime.bun) return;
  for (const name of [...FULL_HEAP_WALK_DEFAULT_METRICS, ...BUN_UNMEASURED_DEFAULT_METRICS]) {
    registry.removeSingleMetric(`${prefix}${name}`);
  }
  for (const { name, help, read } of KEPT_DEFAULT_HEAP_SERIES) {
    const fullName = `${prefix}${name}`;
    if (!registry.getSingleMetric(fullName)) continue;
    registry.removeSingleMetric(fullName);
    registry.registerMetric(
      new Gauge({
        name: fullName,
        help,
        registers: [],
        collect() {
          const value = read(process.memoryUsage());
          if (Number.isFinite(value)) this.set(value);
        },
      }),
    );
  }
}
