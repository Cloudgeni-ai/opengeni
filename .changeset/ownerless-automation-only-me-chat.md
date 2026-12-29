---
"@opengeni/core": patch
"@opengeni/db": patch
---

An automation without an owner is no longer stuck when its chat becomes Only me. It can be renamed and paused there, and moved to a new chat or a shared one when the same edit chooses the workspace. Before, every edit was refused, and that move failed with a server error. Other edits now say what to do instead.
