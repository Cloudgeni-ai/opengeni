---
"@opengeni/db": patch
---

The first webhook deliveries that make an automation API-billed no longer fail with a database deadlock when several arrive at once. Marking the automation no longer waits for the other deliveries that are queuing events for it. What gets marked and queued is unchanged.
