---
"@opengeni/api-router": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

A provider-deadline or idle browser save whose controller no longer has the browser (404 "browser session not found" or "browser session is not active") now ends the browser as `lost` (`controller_resource_missing`), as a person's suspend already did, instead of returning it to `active`. The reaper then releases its interaction holder on its next sweep, so the box is no longer pinned until the provider deadline and the mandatory deadline save can run. The missing-controller check moved to `@opengeni/runtime` so both paths share it.
