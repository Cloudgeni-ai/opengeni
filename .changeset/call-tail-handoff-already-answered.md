---
"@opengeni/db": patch
---

When a voice call ends, the hand-off of its last words no longer makes the agent answer again in text what the voice already answered. The hand-off now tells the agent that the transcript's assistant lines were already said aloud, to handle only what the voice left undone, and, when nothing was underway and nothing is left, to end with `NO_REPLY` so the chat shows only the hand-off notice. Work that was underway still continues.
