---
"@opengeni/worker-bundle": patch
"@opengeni/config": patch
---

A sandbox that reaches its provider deadline no longer loses a save that finished. The mandatory pre-deadline save now starts early enough for a whole drain snapshot, which may run up to `sandboxDrainProviderSnapshotTimeoutMs` (10 minutes by default). It used to start about 4 minutes before the deadline, sized only to one attempt's 60-second wait, so a multi-gigabyte tar copy could not finish before the box ended. A capture that fails because its box is already gone now keeps its claim. Before, that failure released the claim, and a complete capture of the same box arriving moments later from another worker was refused as fenced and deleted. With the claim kept, that capture publishes, or repairs the cold lease after the loss is committed.
