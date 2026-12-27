---
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A GPT-Live call whose network connection is lost for good now reconnects. Every try used to wait for the old session to confirm that it had closed, which it can't do over a lost connection, so the call stayed at "reconnecting".

Hanging up now ends any voice call at once, with or without a network: the microphone is released, the sound is off and the call shows as ended, and it can't come back. Before, a hang-up without a network failed and the call could reconnect by itself. The last words and the end reach the server in the background, so `stop()` no longer rejects and the status `stopping` is no longer reported. A new call can be started right away.
