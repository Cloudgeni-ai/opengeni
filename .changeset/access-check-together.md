---
"@opengeni/db": patch
---

Every signed-in request finds out who the person is with fewer waits on the database: the reads of the access check leave together with the transaction that holds them. Who has access to what, and how soon a change takes effect, is unchanged.
