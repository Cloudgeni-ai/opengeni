---
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/api-router": patch
---

`secret_delete` now erases for good an item the same chat created through a secret question or `secret_save`, as long as nothing since moved it, edited it or used it outside that chat. Every other item is archived as before, and people still archive before deleting permanently. The tool result says which happened: `{ erased: true, note }` or the unchanged `{ archived: true, restoreHint }`, so `SecretDeleteOutput` is now a union of the two. Migration 2048 records each item's creating chat in a new `vault_item_chat_origins` table; items saved before it stay archive-only. Connected vaults keep their provider's archive or Trash.
