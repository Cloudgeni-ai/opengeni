---
"@opengeni/core": patch
"@opengeni/db": patch
---

An edit of an automation that the scheduler refuses no longer changes who can see it. The person read that the change was not saved, but an automation changed from Only me to Workspace stayed open to the whole workspace, and one changed the other way stayed Only me. Its vault choice is put back as well. What someone else changed while the edit was being saved stays too: an owner's Only me chosen just then is no longer undone.
