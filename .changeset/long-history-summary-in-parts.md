---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Switching a long chat to a model with a smaller context window no longer fails on a Cursor, ChatGPT, SuperGrok or Antigravity subscription. Such a history is summarized in several requests, and the second one was refused as if the first had no answer.
