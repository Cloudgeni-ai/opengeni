---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

Opening the app and the Automations list needs less waiting on the database: reads that don't depend on each other now run together, and a workspace's subscription settings are no longer planned again on every read. Access is checked first, as before.
