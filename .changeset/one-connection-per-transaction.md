---
"@opengeni/db": patch
"@opengeni/core": patch
---

Some requests waited for a second database connection while their transaction already held one, so enough of them at the same moment could each hold a connection and wait for the others until they failed. This affected administering an organization's model accounts and instructions, changing a paid plan, moving chats to an agent's new version, and tools called from a published app's page. Each of them now uses one connection at a time.
