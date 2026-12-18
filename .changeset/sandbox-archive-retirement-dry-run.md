---
"@opengeni/db": patch
---

Workspace archive retirement has a dry run. `bun run operator:sandbox-archive-retirement-dry-run` lists `sandbox-archives/v1/` once and reports what retirement would keep (referenced, busy, too young, unknown account) and what it would quarantine and later delete, in objects and bytes, split into older revisions of live groups and archives of groups with no lease row. It classifies with the same definer as the sandbox reaper in a transaction that is always rolled back, so it records and deletes nothing and works before the routines are granted to the runtime. It needs the database owner connection (`OPENGENI_MIGRATIONS_DATABASE_URL`). `@opengeni/db` exports `dryRunSandboxArchiveObjects` and `sandboxArchiveRetirementDryRunAvailable`.
