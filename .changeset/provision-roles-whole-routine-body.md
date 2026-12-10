---
"@opengeni/db": patch
---

Role provisioning matches the owner trigger guard against the whole routine body. It used `starts_with`, which reads only a slice of a compressed body; PostgreSQL 18.2, 17.8, 16.12, 15.16 and 14.21 reject such a slice with "invalid byte sequence for encoding" when it ends inside a multibyte character, so `db:provision-roles` failed after migration 1968 on those versions.
