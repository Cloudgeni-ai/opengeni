---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/db": patch
---

Deleting a workspace now removes its data outside Postgres reliably. The deletion transaction records each Site SQL database, Site Data file and stored app package file in a new `workspace_deletion_cleanup_outbox` table (migration 1886, rolling), and the API removes them right after the commit and retries any that fail until they are gone, instead of trying once and only logging failures. Each stored-file removal is bounded, so an object store that does not answer delays only its own records. A Site SQL database counts as removed only when its earlier (pre-EU) copy is erased too: the Site gateway now says when that copy could not be erased yet (`SITE_DB_LEGACY_ERASE_HEADER`, `x-og-site-db-legacy-erase: pending`), and the record is retried. Each API replica runs the retry pump; no configuration is needed. See "Workspace deletion" in docs/site-data.md.

An environment or vault value that is the empty string now decrypts again: an encrypted empty value was refused as malformed, so saving an empty field or file and reading or resolving it failed.
