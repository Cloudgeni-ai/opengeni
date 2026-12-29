---
"@opengeni/codex": patch
"@opengeni/network": patch
---

A Codex turn keeps its sticky-routing token also when the backend sends it after the first event of a WebSocket response. The token was read only from metadata that arrived before the first event and silently lost otherwise, so a request that leaves the turn's socket, such as remote compaction, went to any backend and could miss the prompt cache although its bytes matched. No request text changes.
