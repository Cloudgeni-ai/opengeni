---
"@opengeni/db": patch
---

Grant the runtime the idle pumps' read of when their work next comes due, which migration 1714 added withheld. A pump that starts or reconnects now claims work hinted while it was not listening (a webhook retry, an automation settle delay) when it is due, instead of at its idle cap.
