---
"@opengeni/network": patch
---

The stream progress scanner judges each SSE event when the blank line ends it, with its fields in any order, the way an SSE client dispatches it: an `event:` name after the data still marks a keepalive, multi-line data is read as one value, and a CRLF split across chunks no longer ends an event early.
