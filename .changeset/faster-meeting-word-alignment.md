---
"@opengeni/worker-bundle": patch
"@opengeni/db": patch
"@opengeni/react": patch
---

Meeting transcripts from text-only models, such as a ChatGPT subscription, are placed on their words about three times faster: the chart now lets the control worker, which runs the word aligner, use up to 4 CPUs instead of 1 (`worker.control.resources.limits.cpu`; the 250m request is unchanged). On one CPU, 16 minutes of speech took 632 s to align; on four, about 200 s. Speaker detection, on the same worker, now also gets its default 4 threads instead of 1, so it finishes sooner for a few more CPU-seconds. Upgrading: a rollout of the control worker now needs up to 12 CPUs of `limits.cpu` (2 replicas and 1 surge) instead of 3, so raise a namespace `ResourceQuota` or `LimitRange` that caps it, or set the old limit back. If you turn on the control worker's CPU autoscaler, a long alignment reads as high utilization against the 250m request and scales it out. A dictation still being transcribed can no longer be replaced by a new version, because it is charged piece by piece as it is made; it answers `transcript_pending` as before.
