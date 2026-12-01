---
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A voice call whose microphone can't start now says why in the host's language.

- **SDK:** a denied microphone permission on React Native is now `permission_denied`. React Native WebRTC rejects with a plain `MediaStreamError` object (`SecurityError`), which was read as `acquisition_failed`.
- **SDK:** the controller snapshot keeps the failed capture's code in `microphone` after the call ends, beside its English `error`.
- **Clients:** `@opengeni/react` and `@opengeni/react-native` word `permission_denied`, `device_not_found`, `device_unavailable`, `track_ended` and `acquisition_failed` from `realtime.microphoneFailure.*` message keys. The native call's start failure and its call screen use the app wording; the web voice control uses the browser wording.
- **Helpers:** `realtimeErrorText`, `realtimeStartFailureText`, `realtimeMicrophoneFailureText` and `realtimeMicrophoneFailureCode` are exported from `@opengeni/react/session-realtime`.
- **Fallback:** other failures keep the SDK text.
