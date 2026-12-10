---
"@opengeni/db": patch
---

Turn writes cost less disk work on a busy database. Session events, session history items, usage events and model call facts now get time-ordered (UUID version 7) ids, so each insert lands on the right edge of the id indexes instead of a random page: the indexes no longer need to stay fully cached, and a checkpoint no longer makes every insert write full-page images of random index pages to the WAL. Ids stay ordinary UUIDs, and rows already stored keep theirs.

Recording that a connection was used is now kept to one write per connection per minute and never waits for the row. Parallel tool calls on one connection no longer queue a write each, so credential resolves, and the event appends of the session they lock, no longer wait behind them.

- `timeOrderedUuid()` returns a version 7 UUID.
- `CONNECTION_LAST_USE_RESOLUTION_MS` is how stale a connection's `lastUsedAt` may get (one minute).
