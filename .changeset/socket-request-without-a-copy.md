---
"@opengeni/network": patch
"@opengeni/runtime": patch
---

A model request over a WebSocket is sent from the model client's own object. While the answer streams, the worker no longer holds the request as text and as a second parsed copy, which for a long chat were several megabytes per running turn. The bytes sent are unchanged.
