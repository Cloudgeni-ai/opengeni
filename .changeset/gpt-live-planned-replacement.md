---
"@opengeni/sdk": patch
---

A long GPT-Live call no longer depends on getting a new voice session at the moment its planned replacement is due. The new session is now accepted before the old one is closed, and takes over at a quiet moment. If it is refused, late or fails, the call goes on unchanged and tries again later. A custom realtime transport gets the same by honoring `holdMicrophone` and offering `drain` and `setMicrophoneTrack`; without them, the old session is still closed first.
