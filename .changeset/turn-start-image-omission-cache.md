---
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

A new chat turn no longer loses the provider's prompt cache because older screenshots were omitted. Older tool-result images are still replaced by a note in batches of 5, but the omission now only grows at a turn that starts at least 5 minutes after the previous one (when the cache may have expired anyway), or once more than 20 older images would stay inline. Before, a turn that crossed a batch boundary made the next turn's first request rewrite the history from the first newly omitted image, so everything after it was billed again uncached; on Claude chats with screenshots 3 of 4 quick turn starts lost the cached history. The count is decided from the stored history rows, so every request of a turn and every later turn computes the same history. `ActiveSessionHistoryRow` carries the row's `createdAt`.

Claude models on a workspace's or organization's OpenAI-compatible Chat endpoint (for example Claude on Bedrock behind a gateway) now get prompt-cache breakpoints: the request marks the system prompt, the end of the previous request and the newest message with `cache_control`, which such gateways pass on to Claude. Before, no breakpoint was sent, so Claude there never cached. A request that already carries its own `cache_control` is left alone. If an endpoint rejects the markers (a 400 or 422 about the field), the request is sent again once without them and that endpoint gets none from then on, so a strict server never fails a turn. Chat usage also reads cache reads and writes that a server reports only in `cache_read_input_tokens`, `cache_creation_input_tokens` or `prompt_cache_hit_tokens`.

The history-rewrite prompt-cache alert now needs 1M cached tokens in 6h instead of 10M, so a provider with few chats still alerts.
