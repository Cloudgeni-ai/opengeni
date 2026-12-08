---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/db": patch
---

Deleting a workspace now removes its data outside Postgres reliably. The deletion transaction records each Site SQL database, Site Data file and stored app package file in a new `workspace_deletion_cleanup_outbox` table (migration 1908, rolling), and the API removes them right after the commit and retries any that fail until they are gone, instead of trying once and only logging failures. Stored files are recorded even while object storage is not configured, and removed once it is. Each stored-file removal is bounded, a retry pass shares one time limit across workspaces, and stopping the API abandons removals in flight and releases their records, so an object store that does not answer delays only its own records and never shutdown. A Site SQL database counts as removed only when the Site gateway confirms that every copy is erased, including its earlier (pre-EU) copy: the gateway now answers a reset or rebuild with `SITE_DB_LEGACY_ERASE_HEADER` (`x-og-site-db-legacy-erase: erased` or `pending`), and anything else is retried, so deploy the Site gateway with or before the API. Each API replica runs the retry pump; no configuration is needed. See "Workspace deletion" in docs/site-data.md.

An environment or vault value that is the empty string now decrypts again: an encrypted empty value was refused as malformed, so saving an empty field or file and reading or resolving it failed.
