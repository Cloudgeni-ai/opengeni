---
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A voice call that a busy voice service refuses now says so while it keeps trying, and its button cancels it at once and releases the microphone. When the service says how long to wait (`Retry-After`), the call shows about how long is left and tries once when the time is up, for up to three minutes. Otherwise it waits 10 to 30 seconds between tries, for up to 90 seconds. After that it ends with the message to try again. This also holds for a call that lost its connection, and for the planned replacement of a GPT-Live session, which ends the old session first. A host that draws its own call button reads `busyRetry` on the realtime snapshot, or `busy` on the native call.
