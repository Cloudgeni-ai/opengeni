---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
"@opengeni/react": patch
---

When a chat that another chat started can't go on with a message, for example because the person it works for lost access or a personal machine needs approval, the chat that started it is now told at once why and what fixes it. Before, it kept waiting for a result that never came. The chat and the Slack card say that the worker can't start, not that it needs input.
