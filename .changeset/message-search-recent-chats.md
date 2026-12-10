---
"@opengeni/db": patch
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
"@opengeni/api-router": patch
---

Searching messages across a workspace (`searchSessionMessages` without `sessionId`) stays fast in large workspaces. Before, a short or common query read every matching message in the workspace before the first result, so it could take seconds or hit the statement timeout. A rare literal is now ranked from the trigram index in one statement; a common one walks chats in bounded chunks and stops when the page is full. Chats are found in key ranges sized from measured time, so a workspace where the searcher can see few chats still answers each page within the budget. Results stay exact and pagination still reaches all history; with `order: "newest"`, chats that become active while the search pages are visited at the end.

`groupBy: "session"` now accepts `order: "newest"` (it returned HTTP 400), which returns the most recently active matching chats first. "Search messages for …" in ⌘K uses it, and falls back to the previous order against a server that rejects it. Existing requests keep their order: the default `oldest` and ungrouped `newest` stay in session id order.

The optional `recentSessions` field (1–500, with `order: "newest"` and no `sessionId`) searches only that many of the searcher's most recently active chats. From three characters, ⌘K uses it to list a few matching messages from the 500 most recent chats as you type; choosing one opens the chat at that message. A server that doesn't accept the field lists none.

Workspace cursors from older servers still finish in their original order. A workspace cursor from a new server sent to an older one during a rolling deploy is rejected as an invalid cursor (HTTP 400), so that search starts again.

The agent tool `session_events` takes an optional `query`: it finds the chat's user and assistant messages containing that literal text, newest first, and returns each one's sequence and a snippet.
