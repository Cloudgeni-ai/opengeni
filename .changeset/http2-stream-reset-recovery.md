---
"@opengeni/network": minor
"@opengeni/runtime": patch
---

A model call whose HTTP/2 stream or connection the provider ended (`HTTP2StreamReset`, `HTTP2RefusedStream`, `HTTP2GoAway`) is now classified as a lost connection, like `ECONNRESET` over HTTP/1.1. The turn, or its context compaction, recovers from its last checkpoint within the normal provider recovery budget instead of failing. `@opengeni/network` exports the codes as `HTTP2_CONNECTION_LOST_CODES`.
