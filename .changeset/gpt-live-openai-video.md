---
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
---

GPT-Live voice can now run on the OpenAI API directly, with the deployment's key or a workspace's own key on the default or EU data residency host, including `gpt-live-1.2`. On models that take video, the caller can turn on their camera (or, on the web, share a screen) during a call; it is off by default and minutes with video are billed at the video price. Each live voice model now declares its capabilities (video, standby, reply timing, delegation, residency and list prices), and the voice catalog reports `capabilities` per model. The SDK adds `createGptLiveTransportStarter`, `sessionRealtimeUsesWebrtc`, a `video` controller option with `setVideoSource`, and `videoActive` on renew and end requests. All additions are optional; existing calls behave as before.
