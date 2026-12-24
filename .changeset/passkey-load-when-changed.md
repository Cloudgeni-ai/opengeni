---
"@opengeni/db": minor
"@opengeni/contracts": minor
"@opengeni/runtime": patch
"@opengeni/api-router": patch
---

A browser action no longer loads a person's passkeys again when nothing changed. Which passkeys the turn may use is still worked out before every action, in one database call. The browser keeps the set it holds when that call finds the same one, and loads again when an item, a share, an approval rule or a setting changed, when a passkey was used, and when passkeys were read from a connected password manager a minute ago or longer. `@opengeni/db` exports `loadVaultPasskeys`; the passkey sync contracts gain an optional `credentialsTag`. The database call is created withheld and used once a later migration grants it.
