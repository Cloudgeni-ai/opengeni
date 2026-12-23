---
"@opengeni/db": patch
"@opengeni/core": patch
"@opengeni/documents": patch
---

Refreshing a connection's OAuth token no longer holds a database connection, a transaction or a lock while the provider answers. The refresh claims a short lease on the connection's row (migration 2147), calls the provider, and stores the answer only while the lease is still its own; other processes wait without a connection. When the provider doesn't answer, or the process that asked died, the next use tries again after a short pause (within 20 seconds for a dead process), and the connection is only marked as needing a new sign-in when the provider itself refuses. A token that hasn't run out yet is used at once while another process refreshes it, and stays in use while a refresh fails. If a new token can't be stored at first, storing it is tried again.

Preparing a document, indexing Knowledge and a paid Knowledge search now call their provider (and download and parse) outside any database transaction too. Funding, allowances and limits are checked in a short transaction before the call, and the result, usage and charge are stored in another one after it. A preparation run that a newer run of the same document has overtaken no longer changes its status, also when the older one fails.
