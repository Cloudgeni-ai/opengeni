---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

Agents can change part of a meeting's notes without rewriting them. `meeting_notes_save` takes `edits`, exact `{ oldText, newText }` changes, as well as the complete `notes`, so adding one decision to long notes keeps everything else, including the part the agent never read. `meeting_read` cuts long notes and notepads with a mark saying where to read on, and `notesFrom` and `notepadFrom` read the rest.
