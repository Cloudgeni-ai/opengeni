---
"@opengeni/config": minor
"@opengeni/db": minor
"@opengeni/runtime": patch
---

A deployment can now have agents' unused browsers on Connected Machines removed (`OPENGENI_BROWSER_CLEANUP_ENABLED`, off by default, and `OPENGENI_BROWSER_CLEANUP_IDLE_DAYS`, 30). A browser goes only when nobody used it for that long, no person ever used or watched it, every chat it belongs to is archived or gone, and no saved identity, sign-in run or schedule needs it. Browsers from before migration 2174 are never removed. An agent that asks for a removed browser is told when it was last used and removed, and to open a new one. The database grant the clean-up needs follows in a later release; until then it removes nothing.
