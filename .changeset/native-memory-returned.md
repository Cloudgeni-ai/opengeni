---
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
---

Turn workers give back the memory that native libraries free, such as image buffers, instead of keeping each thread's peak until the process ends. The Helm chart sets `MALLOC_MMAP_THRESHOLD_` and `MALLOC_TRIM_THRESHOLD_` for this in `config`; set both to `null` for the C library's defaults.
