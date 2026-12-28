---
"@opengeni/db": patch
---

The backup image starts again. Images built from commits 43f408a3ac, de5f3ce075, b547b72658 and 6a6751197e (20 to 24 December 2026) cannot start, so an installation that uses one makes no backups: replace it with a newer image, then check that a backup and a verify succeed.

A restore no longer fails when `pg_restore` finishes reading before restic has sent the last bytes, and it is committed only after every part was read in full. When restic fails, the error now gives restic's own message, with passwords and storage keys removed.
