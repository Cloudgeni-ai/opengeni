---
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/api-router": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/desktop": minor
---

Meetings can hold images pinned to moments of the recording. Add them on the meeting page (the image button while recording, Add image or paste afterwards), or with the desktop app-shot shortcut while a meeting records, which leaves the window in place and offers to send the screenshot to a chat instead. Images show in the transcript, on the player and in an Images list. New API routes under `…/recordings/:recordingId/images`, the SDK's `addRecordingImage`, React's `useRecordingImages`, and a `recording.images.updated` event.
