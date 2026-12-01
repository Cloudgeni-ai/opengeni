---
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

The meeting recorder no longer says Offline when the device is online but the upload is refused. `RecordingUploadStatus` gains an optional `retryingWhileOnline`: true when the last retried failure came with an answer (an HTTP error from the API or storage, or storage unreachable right after the API answered, as with a cross-origin refusal), false when nothing answered. `uploadWait` in `@opengeni/react/recordings` combines it with the browser's online state, and the web recorder, the meeting page and the phone recorder now say "Can't upload right now. The audio is kept on this device and keeps retrying." for a refused upload, keeping "Offline" for a device that is offline. Audio is kept and retried in both cases, as before.
