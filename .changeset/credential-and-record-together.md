---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Load a turn's subscription credential, keep a usage reading, settle a request and record a model call in fewer waits on the database. The credential's statement carries the access and lease checks itself
