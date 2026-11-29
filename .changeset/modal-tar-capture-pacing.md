---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

A Modal workspace capture no longer moves most of a large archive into worker memory. Under Bun, the HTTP/2 client keeps granting Modal flow-control credit while the exec stdout stream is paused, so the box's `tar` streamed the whole archive into worker memory whenever the worker's disk spool was slower than the network (a 1.2 GB capture grew a worker by about 3 GB). The box's `tar` now stops every 8 MB at a checkpoint until the worker grants that window over stdin, and the worker grants at most two windows ahead of what it has received. This bounds the capture's in-flight bytes however the transport buffers them. Workers also record each activity's peak process memory growth (`opengeni_worker_activity_peak_rss_growth_bytes`) and log the activity by name when it passes 256 MiB.
