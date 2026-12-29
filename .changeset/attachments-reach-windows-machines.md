---
"@opengeni/runtime": patch
---

When a file attached to a message cannot be copied to where the agent's commands run, the agent is told why and how to download it, and the file is no longer also listed as available. On a Connected Machine that runs Windows, every attached file is now reported this way, with the right path, instead of failing in a command written for another system.
