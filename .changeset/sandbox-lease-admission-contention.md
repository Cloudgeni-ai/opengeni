---
"@opengeni/db": patch
---

Attaching to an existing sandbox no longer takes the advisory lock used to create the first lease. Attach and recovery still serialize on the same lease row, and holder counts and the lease deadline refresh in one database statement. Session append alerts now direct operators to check blocking transactions as well as database load.
