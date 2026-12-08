---
"@opengeni/observability": patch
---

On Bun, services no longer publish default Node metrics that Bun cannot measure. `nodejs_active_handles`, `nodejs_active_requests` and `nodejs_active_resources` (and their `_total` gauges) always read 0, because Bun implements the Node APIs behind them as empty lists. `nodejs_heap_size_total_bytes` read about a megabyte whatever the heap held. These series are now absent on Bun rather than a constant that looks like a measurement; `nodejs_heap_size_used_bytes` still reports the real heap.
