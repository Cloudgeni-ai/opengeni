---
"@opengeni/contracts": minor
"@opengeni/api-router": minor
"@opengeni/config": minor
"@opengeni/core": patch
"@opengeni/sdk": minor
"@opengeni/react": minor
---

A live GPT-Live voice can be muted the moment the caller asks it to be quiet, instead of relying on the voice to obey. Off by default: a deployment offers it with `OPENGENI_VOICE_SPOKEN_STOP_MODE` and a decision model of its own, and `voiceSpokenStopEnabled` turns it on or off for one workspace. The call shows that the voice is muted, with a button that opens it at once. Hosts that draw their own call controls are never muted this way until they show `snapshot().voiceQuiet` with a button that calls `hearVoiceAgain()` (`onHearVoiceAgain` with `RealtimeVoiceControl`) and pass `canShowVoiceQuiet`.
