---
"@opengeni/core": patch
"@opengeni/db": patch
---

An edit of an automation that the scheduler refuses now also leaves its event triggers as they were. The person read that the change was not saved, but the new triggers stayed, and turning a finished run-once automation on again left it waiting for its next event. An app data sync keeps people's opt-ins and the keys it wrote as well.
