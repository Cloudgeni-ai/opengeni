---
"@opengeni/contracts": patch
"@opengeni/db": patch
---

An agent can delete a published file for the person it acts for, with the app action `deleteFile`, instead of sending them to Artifacts. The chat first asks, by the file's name, and says that it can't be restored, unless the person gave the chat full access. The agent reaches only files that person can delete, and a file still in use is kept.
