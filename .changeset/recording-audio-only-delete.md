---
"@opengeni/sdk": minor
"@opengeni/api-router": minor
"@opengeni/db": patch
"@opengeni/contracts": patch
"@opengeni/react": patch
---

Delete one meeting's audio and keep its transcript: `DELETE /v1/workspaces/:workspaceId/recordings/:recordingId/audio` deletes the stored audio of every track and keeps the transcripts, speakers, notes and images, as the workspace's `retention.audioDays` does, for one meeting. Only the person who recorded it can, as for deleting the meeting. It returns the `Recording` with `audioDeletedAt` set, and calling it again returns it unchanged. The SDK adds `deleteRecordingAudio(workspaceId, recordingId)` in `@opengeni/sdk/recordings`. Asking for a track's audio after its deletion now answers `409` `audio_deleted` instead of `audio_not_ready`, and the meeting page no longer says the audio went because of the retention setting.
