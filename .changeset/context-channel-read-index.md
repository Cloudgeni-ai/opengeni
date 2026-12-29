---
"@opengeni/db": patch
---

Reading a chat's stored context (Skill catalog, instructions, governance) at the start or resume of a turn no longer reads the chat's whole history. Adds a small partial index on `session_history_items`, built online after the release.
