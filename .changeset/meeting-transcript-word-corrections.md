---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

Agents can correct misheard words in a meeting transcript. `meeting_update` takes `corrections`, each the stamp of a line as `meeting_read` shows it, the words exactly as they read now and their correction, with the transcript version that was read. Only those words in that one segment change, as with a correction on the meeting page, and correcting them back restores what was transcribed. Words that are not in the line once, run across two segments, or were changed by someone since, and a transcript that is no longer that version, are refused with the line as it reads now, and nothing is saved.
