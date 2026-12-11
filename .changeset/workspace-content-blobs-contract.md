---
"@opengeni/db": patch
---

Tool catalog entries are now stored once per workspace. Every attempt used to write its whole tool catalog (often over a thousand entries of several kilobytes each) into the session's own content blobs, so each new session copied the catalog again and archiving it deleted the copy. The writer now keeps each entry in `workspace_content_blobs` and gives the session a reference to it: a second session with the same catalog writes references only. Writers hold the workspace's content lock shared and insert in digest order, so concurrent sessions never wait for each other in a cycle. Migration 1996 grants the runtime the workspace content collector created in 1991, so the session storage pass deletes shared values no session names any more. Existing inline values stay as they are and leave with their sessions; nothing is backfilled.
