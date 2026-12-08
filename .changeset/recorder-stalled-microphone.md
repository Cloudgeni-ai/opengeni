---
"@opengeni/sdk": patch
---

The browser recorder opens the microphone again when its recorder fails or stops handing over audio for six timeslices without saying so, and records on in the same track. A recorder that never reports stopped no longer holds up the reopen or Stop.
