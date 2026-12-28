---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Deletion after an organization's retention period now takes everything the member owned and no longer reports success while something is left (migrations 2124 and 2125). Before, a database owner without BYPASSRLS skipped private files, connections, vaults, sandbox environments, machines and stored objects without an error, and under any owner app assets, app server files, feedback screenshots and some recording files stayed in storage. The preview now counts what the deletion takes. A file in a shared workspace stays while a colleague's chat, schedule, unsent message, avatar or Knowledge still names it, and when no uploader is recorded. Both this and account deletion now keep an editable document's stored object while another workspace still uses it. A member's subscription is emptied and its row kept, so usage and limits still add up. See "Deletion after the retention period" in `docs/deployment.md` for a read-only check of earlier deletions. "People suspended or offboarded before 2121" has another, for private chats an earlier release left active when it suspended or offboarded their owner.
