---
"@opengeni/db": patch
---

Remembering an end user's display name and email no longer locks their row when nothing changed. Products send the profile with every request, and the old upsert locked the existing row even when it updated nothing, so one end user's requests queued behind each other. Now an unchanged profile is a plain read, only a real change writes, identical concurrent calls in one process share one database visit, and the latest value sent still wins.
