---
"@opengeni/observability": patch
---

A meeting's live speaker scan log line keeps its timing and reach (`audioMilliseconds`, `previouslyScannedMilliseconds`, `scannedMilliseconds`, `elapsedMilliseconds`) as non-negative numbers, instead of dropping them at the public telemetry boundary, so slow or oversized scans can be seen in production logs.
