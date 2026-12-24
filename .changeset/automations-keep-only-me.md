---
"@opengeni/core": patch
"@opengeni/db": patch
---

An automation whose chat became Only me stays Only me when it is moved to a new chat or a shared one, unless the same edit chooses the workspace. Before, colleagues could then see its name and prompt. The API now reports such an automation as `private` while its chat hides it. A notice that an automation paused or needs attention is no longer posted in a chat whose readers may not see that automation; its owner is told alone, in the inbox. One already there is withdrawn.
