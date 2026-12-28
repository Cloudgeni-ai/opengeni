---
"@opengeni/config": patch
---

`OPENGENI_GOOGLE_DRIVE_WORKSPACE_EVENTS_ENABLED`, which never changed anything, is retired: it is accepted and ignored, and startup names it once so you can delete it. The two switches retired in October no longer print that notice; an installation that still sets them starts as before.
