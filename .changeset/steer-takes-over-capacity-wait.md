---
"@opengeni/db": patch
---

A Steer accepted while another message was still queued to start now takes over when that message's turn stops in a capacity wait before its first model request, for every provider and wait reason. Before, the waiting turn kept the chat and the Steer stayed queued behind it, even when it had switched to a model that could run. The first message stays in the chat's history, ahead of the Steer.
