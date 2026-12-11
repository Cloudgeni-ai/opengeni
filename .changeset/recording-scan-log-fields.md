---
"@opengeni/observability": patch
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
---

A meeting's transcript after stop no longer competes with work nobody waits for. A live speaker scan stops when its meeting ends and keeps nothing it wrote after the end, and a meeting whose transcript fails drops its scans as a completed one already did, so voice features are not left beside the audio. Live scans and the encoding of a track's compact kept copy run at the lowest CPU priority (`nice` 19), below the transcript's own speaker models (`nice` 10).

The worker now logs where each meeting track's time went: decoding, finding its sound, transcribing and telling speakers apart, plus how much an earlier scan had already gone through and how long the speaker models waited for memory and ran. These fields (`decodeMilliseconds`, `prepareMilliseconds`, `soundMilliseconds`, `transcribeMilliseconds`, `diarizeMilliseconds`, `speakerReusedMilliseconds`, `speakerModelChunks`, `speakerWaitedMilliseconds`, `speakerRanMilliseconds`, and the scan's `audioMilliseconds`, `previouslyScannedMilliseconds`, `scannedMilliseconds`, `elapsedMilliseconds`) pass the public telemetry boundary as non-negative numbers. `RecordingDiarizer.diarize` and `scan` take an optional `onRun` callback with the run's figures (`RecordingDiarizerRun`).
