---
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
---

A meeting's decoded audio is kept in files while its transcript is made and while its speakers are scanned, instead of in the worker's memory, so a long meeting no longer raises the worker's memory with its length. Each piece sent to the model is read from the file on its own. A 77-minute two-track meeting's transcript took the worker to about 950 MB instead of 1.2 GB, and no audio stays held between pieces. `RecordingDiarizer.diarize` and `scan` may be given a `RecordingAudioFile` (`path`, `mimeType`, `fileName`) instead of the audio's bytes.
