---
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/api-router": patch
---

`secret_delete` takes an optional `erase: true`. Without it, nothing changes: the item is archived with the same result. With it, an item the same chat created through a secret question or `secret_save` is erased for good, unless it was since archived, moved or copied, saved by reference in a credential profile, schedule or app sync, or edited, used or revealed outside that chat; anything else is archived and the hint says it was not erased (or that it is already archived). The result is `{ erased: true, note }` or `{ archived: true, restoreHint }`, so `SecretDeleteOutput` is now a union of the two. Migration 2060 records each item's creating chat in a new `vault_item_chat_origins` table; items saved before it stay archive-only. A use of an item erased while it was being looked up is refused as not found, and an edit, move, copy or archive that waited for an erase now fails as `vault_item_not_found` instead of writing into the deleted item. Connected vaults keep their provider's archive or Trash and are never erased.
