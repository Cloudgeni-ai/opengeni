---
"@opengeni/core": patch
"@opengeni/db": patch
---

`secret_delete` with `erase: true` no longer erases an item that a schedule, app sync, event trigger or credential profile names when an earlier release saved that reference. Releases before migration 2060 store these references without marking the item archive-only, so during a rolling update, or on a self-hosted install running or rolled back to an earlier release, a chat could erase an item a schedule still needed. Just before erasing, the erase now reads the references this workspace stored since the item was created and archives the item instead when one names it.

Migration 2061 adds an index on the chat origins' account, so saving a reference for later no longer scans every account's chat origins.
