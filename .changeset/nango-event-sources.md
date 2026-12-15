---
"@opengeni/core": patch
---

Event sources now resolve connectors the way chats do, so a Gmail account connected through Nango can be an event source, read through the Nango proxy. Existing Gmail sources keep reading with their own connection when Gmail moves to another backend, and move to the owner's connection of the same mailbox once they connect it the new way.
