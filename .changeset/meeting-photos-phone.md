---
"@opengeni/react-native": minor
"@opengeni/react": patch
"@opengeni/sdk": minor
---

Take photos for a meeting on the phone. While a meeting records, the recorder card has a camera button: the photo is pinned to the moment the button was pressed, recording goes on while the camera is open, and the photo is kept on the phone until the meeting has it (sent again after no network or a restart, never twice). The meeting screen now shows the live recorder (time, level, Pause and Stop) while it records, and shows the meeting's images and photos at their moments in the transcript, opening full screen. The SDK's `addRecordingImage` also takes raw bytes with their type and an optional `sha256` function.
