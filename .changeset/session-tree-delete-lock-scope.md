---
"@opengeni/db": patch
---

Sending a message in one chat no longer waits for an unrelated chat's deletion to finish in the same workspace. Deletion still removes the whole tree atomically and prevents new descendants or shared-sandbox sessions from joining it.
