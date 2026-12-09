---
"@opengeni/sdk": patch
"@opengeni/react-native": patch
---

Ending a voice call while it is still starting no longer reports the call as failed.

- The realtime controller's `start()` now resolves, instead of rejecting with the stop's own abort, when `stop()` or `close()` ended the call before it connected. The stop ends the server's call and releases the microphone and connection itself, so there is nothing to report. Real start failures still reject as before.
- A microphone wait that a stop cuts short is no longer recorded as a microphone failure, also where the runtime's abort carries no reason (React Native).
- A stop while the server is still admitting the call now also abandons the microphone that startup warms up, so a permission grant that arrives after the stop is released instead of leaving the microphone open.
- In React Native, ending a call in the app or on the system call screen while it connects ends it quietly, with no "Couldn't start the call" alert, and a call the system was still reporting when it was ended is hung up once the system shows it.
