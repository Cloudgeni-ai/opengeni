---
"@opengeni/db": patch
"@opengeni/observability": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

A chat on Claude that opens many pictures goes on instead of ending with `anthropic_request_size_recovery_exhausted`. When a request grows past the size limit, older pictures are first replaced by the note that tells the model how to open them again; the pictures of the newest step stay, and no text is given up. If one step alone opens more than fits, the first pictures are shown and the rest become a note asking for fewer at a time. A checkpoint is made only when that isn't enough, and a turn can make room as often as the model keeps answering. The choice is stored with the history (new nullable column `session_history_items.image_note`), so a restart sends the same request.
