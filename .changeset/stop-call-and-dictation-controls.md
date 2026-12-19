---
"@opengeni/react": minor
"@opengeni/react-native": minor
"@opengeni/sdk": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/api-router": patch
---

Stop, end call and finish dictation no longer look alike in the chat composer.

- Ending a voice call is a red "End call" button with a hang-up icon, grouped with the call's mute and speaker controls. Hanging up only ends the call: the last words of the call are now added without resuming a chat that was paused during the call.
- While a voice call is live or reconnecting, the composer shows no Stop button: the call's own controls are the only ones in that row, and the person stops work by saying so. Stop comes back as soon as the call ends or fails while work still runs. `ChatComposer` takes `callActive` for this, and the realtime voice control reports it through `onCallLiveChange`. On React Native, `ComposerCall` takes `live` (the chat's call button stands in for Stop meanwhile) and `useNativeAgentCall()` reports `live`.
- While dictation records, and while it transcribes after Done, it takes the whole composer toolbar row at every width: × to discard at the start, a live waveform and the clock across the middle, and a "Done" button with a check at the end (its accessible name reads "Done, add to message"). The model picker, the voice-call button, Queue, Stop and Send come back when it finishes.
- Hosts can opt in to a Stop confirmation with `confirmStopBeyondReply` on `useComposer` (and `useOpenGeniNativeSession`). Stop then stays one click when only the chat's own reply runs; when it would also end working sub-chats or running background commands, the composer asks "Stop this chat, 6 agents and 2 commands?" with Cancel and Stop. Without the option Stop stops everything at once, as before.
- The control route takes an optional `expectOnlyReply` with `stop`: when the stop would end more than the reply, nothing stops and the route answers 409 `stop_needs_confirmation` with the counts. `stopSession` in the SDK takes the option, and `stopNeedsConfirmation(error)` reads the counts. Servers without it ignore the flag and stop everything.
