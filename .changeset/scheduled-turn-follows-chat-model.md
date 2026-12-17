---
"@opengeni/db": patch
"@opengeni/contracts": patch
---

A scheduled occurrence that continues a chat now runs on the chat's model settings as they are when its turn is created. An occurrence held behind a busy chat follows a model switch made while it waited instead of running on the model frozen when it fired; its accepted tools, sandbox and authority are unchanged. A schedule that starts its own chats still uses its own model.
