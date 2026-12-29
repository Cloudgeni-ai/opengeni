---
"@opengeni/db": patch
---

Three reads stop going through far more rows than they use: a slice of session events of named types follows the index of those types, a model call finds the session's previous call of the same model through a new index (migration 2115), and the idle-session gauge joins sessions by primary key.
