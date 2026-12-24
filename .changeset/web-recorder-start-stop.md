---
"@opengeni/sdk": patch
---

The web recorder no longer gets stuck when starting or stopping a recording fails: the microphone is released, the audio already captured is kept, and the recorder shows that it failed.
