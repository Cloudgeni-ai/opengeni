---
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/db": patch
---

`secret_delete` with `erase: true` no longer erases an item that a schedule, app sync, event trigger or credential profile names when an earlier release saved that reference. Releases before migration 2060 store these references without marking the item archive-only, so during a rolling update, or on a self-hosted install running or rolled back to an earlier release, a chat could erase an item a schedule still needed. Just before erasing, the erase now reads the references to the item that this workspace stored since it was created, and archives the item when one names it. When that read fails, it archives the item and says it couldn't confirm that nothing saved for later still uses it.

Editing a schedule's event triggers now also marks the items their references name as archive-only, as creating them already did.

Migrations 2061 and 2062 add an index on the chat origins' account and one on schedules by workspace and last change, so saving a reference for later and the erase-time read stay fast as data grows.
