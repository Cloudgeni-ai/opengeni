---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A meeting whose transcript has no speech no longer starts a meeting summary, so it keeps its default title and gets no notes or notes chat; its "No speech was found" state now offers Delete meeting to the person who recorded it, on the web and on phones. The web recorder now says when no sound reaches the microphone (muted or the wrong one selected) and what to check, like the phone recorder, and both now say it after 2.5 seconds of digital silence instead of 10, through `microphoneSilenceWatch` in `@opengeni/react/recordings`.
