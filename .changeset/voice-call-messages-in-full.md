---
"@opengeni/react": patch
---

Everything a voice call says in the composer's row can be read in full at every width; the row grows instead of cutting the text after one, two or three lines. The microphone's mute stays in reach for as long as the call is open, also while it reconnects. A refusal or an unavailable voice model with a code that this version doesn't know now reads in the host's own general words, when the host supplies `realtime.startFailure.generic` or `realtime.sessionRealtime.thisVoiceModelIsUnavailable`, instead of the server's English. Hosts without them still show the server's text. While a call reconnects without a code, it reads in the host's `realtime.realtimeControl.keepingThisVoiceConversationConnected`, also in a phone app that uses `realtimeErrorText`.
