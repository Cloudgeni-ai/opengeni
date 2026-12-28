---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/db": patch
---

A browser or Desktop opened on a Connected Machine stays usable after its chat moves to another machine. Every request except opening one now goes to the machine it runs on, with the caller's own access, instead of following the chat's current machine. Before, such a request was refused until the chat moved back. A personal machine still needs the chat's own permission. An idle browser left behind keeps being held for its chat, and ending it there also removes its profile folder. A chat with a cloud home no longer starts its cloud box to reach a browser on a machine.
