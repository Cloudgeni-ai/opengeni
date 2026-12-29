---
"@opengeni/sdk": patch
"@opengeni/react-native": minor
---

A live GPT-Live voice in the phone app can be muted the moment the caller asks it to be quiet, as on the web. Off by default, with the same deployment and workspace settings. The call screen and the minimized call say that the voice is muted, with a button that turns it on at once. Hosts with their own call screen show `voiceQuiet` with a button that calls `hearVoiceAgain()` and pass `canShowVoiceQuiet`; until then their calls are never muted this way.

At the largest text sizes the call screen keeps its buttons in view at the bottom, so hanging up never needs a scroll, and says first that the voice is muted or why the call failed.
