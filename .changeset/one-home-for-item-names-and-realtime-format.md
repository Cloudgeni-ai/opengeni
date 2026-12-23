---
"@opengeni/codex": patch
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/vaults": patch
"@opengeni/vaults-keeper": patch
"@opengeni/vaults-onepassword": patch
"@opengeni/vaults-protonpass": patch
---

The rules that turn a password manager's item and field names into valid secret names are now shared by the Keeper, 1Password and Proton Pass adapters. For 1Password this changes one thing: the control characters U+0080 to U+009F in a name become `-`, as they already did for Keeper and Proton Pass. If a 1Password item has two fields whose names differ only in such a character, for example `pin<U+0085>` and `pin-`, the first is now called `pin-` and the second `pin- (2)`, so check saved references to such a field.

The Codex realtime V3 format now lives in `@opengeni/contracts/codex-realtime-v3`. `@opengeni/codex/realtime-v3` and the names exported from `@opengeni/codex` stay as they were.
