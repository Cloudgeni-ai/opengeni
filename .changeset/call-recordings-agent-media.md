---
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/runtime": minor
"@opengeni/config": patch
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
---

Let a chat's agent hear and see what happened in a voice call or a dictated message, when it decides it matters.

Recording calls is opt-in: off by default in `@opengeni/react` and `@opengeni/react-native`, so upgrading does not start recording anyone's calls. Turn it on with `callRecording: true` (React call controller, `SessionRealtimeControl`) or `recordCalls` on `NativeAgentCallProvider` (or `callRecording: true` on `useNativeSessionRealtime`); on Android also set the config plugin's `call.recordCalls: true`, which writes the manifest flag that lets the module install its recording tap on WebRTC's audio device. Without it the Android audio device is unchanged.

A recorded call (`purpose: "call"`) holds the caller's microphone for the whole call, including while muted, at about 32 kbit/s, and up to one frame a second of a shared camera or screen (a frame nearly identical to the last one is skipped, with at least one every ten seconds). It is stored in the workspace's object storage, private to the caller, and deleted a day after the server created it, never later than the workspace's `recordings.retention.audioDays` (with `0`, nothing is recorded). Upload is best-effort through `createCallRecorder`; only durations cross the wire (the client sends `startedMillisecondsAgo`, the server answers `{ recording, elapsedMilliseconds, created }`), so a device clock that is off moves nothing. A reload or second tab adopts the server's recording, call clock and chunk numbering. `chunks/complete` answers `refused` for a call's chunks it will never take, which the recorder drops at once; unconfirmed chunks are retried with backoff a few times, and uploads end at the flush deadline after the call. The recorder reports `interrupted` after repeated failed uploads or when an upload request has had no answer for 20 seconds (a request with no answer after a minute counts as a failed attempt), and the call controls in both libraries show a small recording mark, and "Recording interrupted" in words (`snapshot.recording`). The web recorder rotates `MediaRecorder` every two minutes with a one-second overlap and marks each run's first chunk `startsRun`. A call recording's duration and track counts follow its uploaded chunks.

Hand-off transcript lines carry times on the call's clock. Two unlisted tools, `recording_audio` and `recording_frames`, fetch exact stretches with stated costs and hard limits, offered only when the chat's model takes that input (audio only on routes with evidence, today the OpenAI API). An excerpt is cut once into an immutable file kept with the chat and replayed byte-identically; anyone who can read the chat can see or hear an excerpt the agent fetched, and it is served only through the chat, never as a workspace file, download link, search result or listing. With `audioDays` N it stores an expiry N days after it was fetched; shortening N or setting 0 expires older excerpts at the next reaper pass, while lengthening never extends one already kept, so an excerpt that is gone shows a short "no longer kept" note from then on.

Rollout window (accepted): an API pod still on the previous release does not know that an excerpt is read only through its chat, so for the few minutes of a rollout it could list or serve an excerpt cut meanwhile to another member of that workspace. It closes when the rollout finishes.

A dictation taken into a chat (`POST …/recordings/:recordingId/take`, `useVoiceInput`'s `sessionId`) is bound to the message that carries its id (`dictationRecordingIds`), which gets a reference to its audio. With `audioDays` 0 the take deletes the dictation and answers `taken: false`.

Possibly breaking for exhaustive switches: the SDK's `RetainedOutputKind` union gains `recording_audio` and `recording_frame`. Everything else is additive: new purpose, track source, chunk field `startsRun`, track field `nextChunkNumber`, routes, options and exports.
