---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A new chat turn no longer loses the provider's prompt cache because older screenshots were omitted. Older tool-result images are still replaced by a note in batches of 5, but the omission now only grows at a turn that starts at least 5 minutes after the previous one (when the cache may have expired anyway), or once more than 20 older images would stay inline. Before, a turn that crossed a batch boundary made the next turn's first request rewrite the history from the first newly omitted image, so everything after it was billed again uncached; on Claude chats with screenshots 3 of 4 quick turn starts lost the cached history. The count is decided from the stored history rows, so every request of a turn and every later turn computes the same history. `ActiveSessionHistoryRow` carries the row's `createdAt`.
