---
---

`OpenGeniEventAppendLatencyCritical` now pages only on a sustained breach: append p99 above 2 seconds over a 15-minute window for 10 minutes, with the volume guard over the same 15 minutes. It keeps firing for 10 minutes after p99 drops back, so a p99 hovering at 2 seconds no longer fires and resolves again and again. A burst of a few minutes shows only as `OpenGeniEventAppendLatencyHigh`, which is unchanged.
