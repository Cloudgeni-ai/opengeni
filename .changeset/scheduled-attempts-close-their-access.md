---
"@opengeni/db": patch
---

A scheduled run without a personal environment no longer leaves a row behind in `opengeni_private.scheduled_personal_resource_capabilities` each time an attempt starts. The rows stood for an access that ended with their transaction, so nobody could use them. Migration 2165 fixes the routine and removes the rows already there, without touching an attempt that is starting at that moment.
