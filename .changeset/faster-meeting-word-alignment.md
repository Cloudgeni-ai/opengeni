---
"@opengeni/worker-bundle": patch
"@opengeni/db": patch
"@opengeni/react": patch
---

Meeting transcripts from text-only models, such as a ChatGPT subscription, are placed on their words about three times faster: the chart now lets the control worker, which runs the word aligner, use up to 4 CPUs instead of 1 (`worker.control.resources.limits.cpu`; the 250m request is unchanged). On one CPU, 16 minutes of speech took 632 s to align; on four, about 200 s. A dictation still being transcribed can no longer be replaced by a new version, because it is charged piece by piece as it is made; it answers `transcript_pending` as before.
