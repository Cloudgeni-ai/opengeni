---
"@opengeni/worker-bundle": patch
---

A busy turn worker no longer walks its whole memory every 30 seconds to free almost nothing. The forced garbage collection after a model response now waits until memory has grown by a quarter since the last one, and no longer counts external memory twice. In a test with 26 running chats a worker used about 7% less CPU and collected 3 times in five minutes instead of 12, at the cost of about 35 MB more memory.
