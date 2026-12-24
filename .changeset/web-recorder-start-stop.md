---
"@opengeni/sdk": patch
---

The web recorder no longer gets stuck when starting or stopping a recording fails, or when the browser can't save the audio: the microphone is released, the audio already saved is kept and uploaded, and the recorder shows that it failed. A recorder that is used again no longer lets an earlier stop or discard affect another recording.
