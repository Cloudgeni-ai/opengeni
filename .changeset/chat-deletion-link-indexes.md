---
"@opengeni/db": patch
---

Deleting a chat no longer gets slower as the rest of the installation grows. For every turn and attempt it removes, PostgreSQL checks whether something else still refers to it, and eleven of those checks had no index and read a whole table. Migrations 2191 to 2201 add the indexes, each built without blocking reads or writes. They need extra disk space: on an installation with a long history, expect the first upgrade to spend some minutes building them after the rollout.
