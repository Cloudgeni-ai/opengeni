---
"@opengeni/db": patch
---

Remembering an end user's display name and email no longer locks their row when nothing changed. Products send the profile with every request, and the old upsert locked the existing row even when it updated nothing, so one end user's requests queued behind each other. Now an unchanged profile is a plain read that only checks, without waiting, that no change for that end user is in flight. Real changes take turns on a per-end-user advisory lock, so the latest value sent still wins across replicas, including a value sent back while another change is still being written. Within one process an end user's calls run in order, and a burst of identical calls shares one database visit.
