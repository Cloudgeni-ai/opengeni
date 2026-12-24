---
"@opengeni/worker-bundle": patch
"@opengeni/runtime": patch
---

When a sandbox that is restored as a whole machine is replaced in the middle of a turn, the turn's current Git, Codemode and run credentials are written there before anything runs, and their renewals continue on the new sandbox. If the files cannot be written, the operation fails and the next one tries again.
