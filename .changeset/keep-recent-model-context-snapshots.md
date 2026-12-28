---
"@opengeni/db": patch
---

A chat now keeps the model-request snapshots of its latest 16 to 31 runs, not of every run (migration 2146). Chat details only ever showed the latest one, chosen from the 16 most recent. The older ones, and the stored content only they referred to, are deleted by the regular storage maintenance, also in existing chats. This can't be undone, and archives made from now on don't contain them. On an installation with long-running chats this frees most of the space the stored content takes. The freed space is reused for new content; `docs/session-storage-lifecycle.md` says how to give it back to the operating system.
