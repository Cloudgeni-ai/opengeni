---
"@opengeni/db": patch
---

Upgrading a busy database past migration 1941 no longer fails on a deadlock. The migration runner now takes the strongest lock on `session_turns` before 1941 runs, as it already does for 1890. The migration file is unchanged, and databases that already applied it are not affected.
