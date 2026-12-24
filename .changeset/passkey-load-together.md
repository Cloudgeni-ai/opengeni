---
"@opengeni/db": minor
"@opengeni/api-router": patch
---

Loading a person's passkeys before a browser action reads all their vault items together instead of one at a time, so an action with many passkeys starts sooner and costs the database less. `@opengeni/db` exports `getVaultItems`, `readVaultFieldCiphertexts` and `getProviderVaultItemRefs`.
