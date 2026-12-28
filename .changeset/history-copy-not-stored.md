---
"@opengeni/db": patch
---

The jsonb copy of the model history in `session_history_items.item` is no longer stored (migration 2290). New rows hold only `item_ordered`, which every reader uses since 2207. Older rows keep their copy. A release from before 2207 can't run against the database after this, so a deployment must have run a release with 2207 first, or be stopped during the upgrade: the migration refuses to run otherwise, before it changes anything (`-- requires-earlier-release`, `OPENGENI_MIGRATION_SERVICES_STOPPED`). Second of three steps (docs/session-storage-lifecycle.md, "Model history stored once").
