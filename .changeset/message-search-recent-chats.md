---
"@opengeni/db": patch
"@opengeni/contracts": patch
"@opengeni/sdk": patch
---

Searching messages across a workspace ("Search messages for …" in ⌘K, and `searchSessionMessages` without `sessionId`) now returns the most recently active matching chats first and stays fast in large workspaces. Before, a short or common query read every matching message in the workspace before the first result, so it could take seconds or hit the statement timeout, and the chats it returned came in session id order rather than recency. A rare literal is now ranked from the trigram index in one statement; a common one walks chats newest first in bounded chunks and stops when the page is full. Results stay exact and pagination still reaches all history. With `groupBy: "session"`, `order` now defaults to `newest` and `order: "newest"` is accepted (it returned HTTP 400). Without `groupBy`, workspace `order: "oldest"` visits chats in creation order. Workspace cursors from older servers still finish in their original order; a new cursor sent to an older server during a rolling deploy is rejected as an invalid cursor (HTTP 400), so that search starts again.
