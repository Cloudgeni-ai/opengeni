---
"@opengeni/db": patch
---

Scoped transactions wait less for the database. The statement that sets a transaction's tenant scope travels with its BEGIN, the event write locks are requested in one flight in their unchanged order, and the checks and writes that reserve a subscription request are sent together. Request custody keeps its plans on a pooled connection instead of planning again. The patched `postgres` driver's `begin` takes `{ affinity, opening }` as its third argument, where it took the affinity alone.
