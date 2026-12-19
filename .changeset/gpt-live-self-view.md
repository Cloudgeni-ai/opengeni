---
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
---

Video calls now show the caller what they share in a live self-view tile that floats in a corner over the call, as in phone voice apps. Drag it to another corner; a tap does nothing. Its X stops sharing like the call bar's button, and a switch-camera button flips between the front and back camera (phones start on the back camera). On the web, a shared screen shows in the same tile. If camera permission is denied, the call stays on voice with a short notice. The controller snapshot's `video` now includes the shared `track`; React Native adapters can provide an optional `VideoView` (the bundled `react-native-webrtc` adapter does).
