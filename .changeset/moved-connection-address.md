---
"@opengeni/db": patch
---

Changing the address of a connected account no longer stops chats with saved messages. Before, such a chat showed "Permission needed" although no permission was missing. The message now runs, without the changed connector if it no longer matches, and says so.
