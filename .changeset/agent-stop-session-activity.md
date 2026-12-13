---
"@opengeni/sdk": minor
"@opengeni/react": patch
---

Agents can now stop a sub-chat they control: `session_pause` with `stop: true` cancels its work and pauses its goal, and nothing is left waiting for Resume. A paused chat whose turn is held for Resume now reads as paused everywhere, including the archive check, so archiving no longer reports such a sub-chat as running. Session list entries carry a new optional `activity` field, and the SDK exports `sessionActivity()`, the one definition behind it.
