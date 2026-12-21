---
"@opengeni/db": patch
---

Preference snapshots store each descriptor list once per account, workspace, initiating human and descriptor hash (migration 2082, expand step). The snapshot definer writes the shared set and still writes each row's own copy, so readers of the previous release keep working; readers hydrate a row without a copy from its set. The set's insert uses a conflict clause without a named target, so it works under forced row-level security with a migration owner that does not bypass it. The worker's snapshot, the governance text rendered from it, full-content retrieval and the archive export are byte-identical with and without a row's copy.
