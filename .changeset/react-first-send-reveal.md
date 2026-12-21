---
"@opengeni/react": patch
---

A message the person just sent now shows in the timeline's first frame. A prompt shown while its chat is created or loaded, a send into an empty chat and an optimistic send were hidden for two to three frames while the timeline parked at its tip, which showed as a blank timeline for a frame on phones and for up to a few hundred milliseconds on a busy desktop. Loaded histories still park at their tip before they show. A short end-aligned message (a user message or an answered question) now also keeps its right edge on the row's edge when its copy and time footer is wider than the message, including when a tap reveals the footer on touch screens.
