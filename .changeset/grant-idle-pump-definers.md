---
"@opengeni/db": patch
---

Grant the runtime two idle-pump checks that migrations 1714 and 1711 added withheld. A webhook, automation, event subscription or account deletion pump that starts or reconnects now claims work hinted while it was not listening (a webhook retry, an automation settle delay) when it is due, instead of at its idle cap; where the database's migration owner is subject to row security, the scheduled-task lifecycle pump still finds nothing this way and keeps its idle cap. The Slack answer pump now waits for a hint while no Slack thread is open instead of claiming every second.
