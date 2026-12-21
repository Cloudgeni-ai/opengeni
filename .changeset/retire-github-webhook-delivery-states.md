---
"@opengeni/db": patch
---

Startup and readiness checks no longer require the unused `github_webhook_delivery_states` table (migration 2011, replaced by 2023), so a later release can drop it. The schema is unchanged.
