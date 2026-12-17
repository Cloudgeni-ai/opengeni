---
"@opengeni/worker-bundle": minor
"@opengeni/config": minor
"@opengeni/db": minor
"@opengeni/storage": minor
---

Workspace archive tars that nothing references any more can now be retired. Until now a published archive was never deleted, so superseded revisions and every archive of a sandbox whose chats were deleted or archived stayed in object storage forever. The sandbox reaper can now list the archive prefix, keep unreferenced archives in a quarantine and, once they have stayed unreferenced for the whole quarantine, delete them one exact key at a time. It is off by default: set `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT=preview` to only record what would go, and `enforce` to delete. `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_MS` (default 7 days) and `OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_MS` (default 24 hours) tune it, and `bun run operator:sandbox-archive-retirement-summary` shows what enforce would delete. The database routines it needs are granted in a later release; until then the sweep reports itself unavailable. Object storage adapters gain an optional `listObjects`.
