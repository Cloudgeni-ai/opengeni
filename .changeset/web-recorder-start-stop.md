---
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

The web recorder no longer gets stuck when starting, stopping or discarding a recording fails, or when the browser can't save the audio: the microphone is released, the audio already saved is kept and uploaded, and the recorder shows that it failed. Voice input then inserts what was heard and says that some of it may be missing, and the meeting recorder says that audio saved earlier is kept. Discarding a phone recording while it starts cancels it. A web or phone recorder that is used again no longer lets an earlier stop or discard affect another recording.
