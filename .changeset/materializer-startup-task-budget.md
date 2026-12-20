---
"@opengeni/worker-bundle": patch
---

The materializer startup check now enforces the same ten-task budget on every CPU set. A child that uses fewer threads on two CPUs no longer causes a healthy four-CPU startup to fail the release check. Production limits are unchanged.
