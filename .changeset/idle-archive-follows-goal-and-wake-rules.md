---
"@opengeni/db": patch
---

The idle archive no longer keeps a chat live forever when nothing could ever wake it. A failed chat's goal now counts as paused, as every other read already shows it, so it no longer blocks the archive or the Archive action on a parent. A pending child notice blocks only when the chat's wake rules would let it start a turn; deferred notices and notices a completed goal ignores no longer do. Chats a person archived still wait for every pending update, and paused chats, running commands, scheduled tasks and turns waiting for a person keep blocking as before. Existing chats in these states qualify on the archive's next pass.
