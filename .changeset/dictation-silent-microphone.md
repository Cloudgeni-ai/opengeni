---
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/desktop": patch
"@opengeni/contracts": patch
"@opengeni/observability": patch
"@opengeni/worker-bundle": patch
---

Dictation and meetings say when the microphone sends no sound. The browser recorder now watches each microphone for digital silence (exact zeros, which a working microphone never sends, even in a quiet room): after 2.5 seconds with nothing heard it opens the microphone again from scratch, once per recording, which usually brings back a Bluetooth headset whose microphone link didn't come up; if it is still silent, the track is marked `silent` in the recorder snapshot. `useVoiceInput` exposes `microphoneSilent` and `microphoneLabel`, and a dictation that comes back with no words now ends in an error (`no_sound` when the microphone sent nothing, `no_speech` otherwise) instead of silently inserting nothing. The composer shows the warning while recording and the error after; the desktop dictation pill shows the warning in place of its label and names the microphone in the failure. The meeting recorder panel reads the snapshot's `silent`. `SILENT_MICROPHONE_LEVEL`, `SILENT_MICROPHONE_AFTER_MS`, `SILENT_MICROPHONE_REOPENS`, `MicrophoneSilence` and `microphoneSilenceWatch` move to `@opengeni/sdk/recordings` and are still exported from `@opengeni/react`. Client timings take an optional `microphoneSilent`, logged as `recordingMicrophone`; the worker logs each completed transcript's segment and character counts (never its words) and counts empty ones in `opengeni_recording_empty_transcripts_total`, and audio refused for running past its declared length logs both lengths.
