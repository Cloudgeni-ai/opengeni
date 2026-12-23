---
"@opengeni/codex": patch
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/vaults": patch
"@opengeni/vaults-keeper": patch
"@opengeni/vaults-onepassword": patch
"@opengeni/vaults-protonpass": patch
---

The rules that turn a password manager's item and field names into valid secret names are now shared by the Keeper and Proton Pass adapters.

The Codex realtime V3 format now lives in `@opengeni/contracts/codex-realtime-v3`. `@opengeni/codex/realtime-v3` and the names exported from `@opengeni/codex` stay as they were.
