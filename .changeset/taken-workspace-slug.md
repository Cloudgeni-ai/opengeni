---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Calling `ensureWorkspace` several times at once with the same external ID and slug now always returns the one workspace; before, some of the calls could fail with a 500. Creating or updating a workspace with a slug another workspace in the organization uses now answers 409 "workspace slug is already in use", and creating one with an external ID already in use answers 409 too, instead of a 500 that asked to retry.
