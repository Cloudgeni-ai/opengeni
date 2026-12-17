---
"@opengeni/db": patch
---

The session content collector reads one tool catalog per distinct entry list instead of every attempt's catalog (migrations 2050-2055 add a derived `entry_set_digest` and fill it for stored catalogs in batches).
