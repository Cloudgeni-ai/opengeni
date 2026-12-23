---
"@opengeni/network": patch
"@opengeni/runtime": patch
---

A model request no longer stays in memory while its answer streams. Bun's fetch holds a text body until the response ends, which was one more copy of the chat for every running Claude turn. Large text bodies are now sent as a stream with their length set, so the request on the wire is unchanged.
