---
"@opengeni/db": patch
---

Concurrent saves of the same Slack shared-task origin now return the same record instead of sometimes failing with a database error.
