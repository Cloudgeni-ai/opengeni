---
"@opengeni/db": patch
---

Starting an automation's event runs no longer deadlocks with someone editing or resuming that automation, or with an event arriving while a run is being refused. The database could end one of them, so an edit failed or an event delivery had to be sent again.
