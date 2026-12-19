---
"@opengeni/db": patch
"@opengeni/core": patch
---

MCP event triggers on one source with overlapping but different arguments now each get every matching event. A server that sends the same webhook id to several subscriptions no longer has the later deliveries folded into the first as duplicates; deliveries are deduplicated per subscription stream, so a retry on the same stream is still recorded once.
