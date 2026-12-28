---
"@opengeni/api-router": patch
---

Once their machine agent updates, Connected Machines no longer lose a request that arrives, or is still running, while the agent replaces its server connection before a credential expires. The replaced connection answers what it was given before it closes, for at most three quarters of the time its credential has left.
