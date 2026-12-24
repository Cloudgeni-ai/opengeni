---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A model response's tool calls and a tool's result are stored in two waits on the database instead of three to five: the writes leave together with COMMIT, and PostgreSQL refuses the rare case where something is stored already, which then runs again as before.
